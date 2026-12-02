import { NextResponse } from "next/server";
import { deleteAutomation, getStates, saveAutomation, toLamps, toScenes, type HaState } from "@/lib/ha";
import { loadRoomOverrides } from "@/lib/db";
import {
  aliasFor, automationId, BindingInputError, BUTTONS, buildAutomation, describeAction, findRemote,
  normaliseAction, parseAutomation, PRESSES, REMOTES, roomLamps, sameBinding,
  type ParsedBinding, type Press, type Remote, type RoomLamps,
} from "@/lib/remotes";
import { internalSecretOk, unauthorized, badRequest } from "../_lib/guard";
import { internalError } from "../_lib/errors";
import { getAutomationConfig } from "../_lib/ha-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The wall remotes' button bindings — read every slot, set one, clear one.
 *
 * The one place the app writes an automation with a non-clock trigger. It is
 * allowed because it cannot write anything else: the remote, button and press
 * pick a FIXED automation id and a fixed MQTT trigger, and the action is built
 * by `lib/remotes.ts` from a closed set of four shapes. Nothing in the body
 * reaches Home Assistant verbatim. See docs/DECISIONS.md (remote buttons).
 */

type Slot = {
  button: number;
  press: Press;
  automation_id: string;
  bound: boolean;
  entity_id: string | null;
  enabled: boolean | null;
  last_triggered: string | null;
  alias: string | null;
  summary: string;
  action: ParsedBinding["action"];
  lamps?: string[];
  strips?: string[];
  /** False when the lamps it drives are not the room's lamps as assigned now. */
  lamps_match_room?: boolean;
  missing_from_binding?: string[];
  not_in_room?: string[];
  trigger_ok?: boolean;
  unrecognised?: unknown;
};

function context(states: HaState[], overrides: Record<string, string>) {
  const lightIds = toLamps(states).map((l) => l.entityId);
  const sceneNames = new Map(toScenes(states).map((s) => [s.entityId, s.name]));
  const autos = new Map<string, HaState>();
  for (const s of states) {
    const id = s.attributes["id"];
    if (s.entity_id.startsWith("automation.") && typeof id === "string") autos.set(id, s);
  }
  return { lightIds, sceneNames, autos, overrides };
}
type Ctx = ReturnType<typeof context>;

function parseArgs(body: Record<string, unknown>): { remote: Remote; button: number; press: Press } {
  const remote = typeof body.remote === "string" ? findRemote(body.remote) : undefined;
  if (!remote) {
    throw new BindingInputError(
      `remote must be one of ${REMOTES.map((r) => `"${r.id}"`).join(", ")} (or its name).`,
    );
  }
  const button = Number(body.button);
  if (!BUTTONS.includes(button as 1)) throw new BindingInputError("button must be 1, 2, 3 or 4.");
  const press = (body.press ?? "single") as Press;
  if (!PRESSES.includes(press)) throw new BindingInputError('press must be "single", "double" or "hold".');
  return { remote, button, press };
}

async function readSlot(remote: Remote, button: number, press: Press, ctx: Ctx, room: RoomLamps): Promise<Slot> {
  const id = automationId(remote, button, press);
  const entity = ctx.autos.get(id);
  // Only ask for configs HA says exist: 24 slots, ~15 bound, no point in 9 404s.
  const config = entity ? await getAutomationConfig(id) : null;
  const base = {
    button, press, automation_id: id,
    entity_id: entity?.entity_id ?? null,
    enabled: entity ? entity.state === "on" : null,
    last_triggered: (entity?.attributes["last_triggered"] as string | null | undefined) ?? null,
  };
  if (!config) {
    // An entity with no readable config is NOT "unbound" — the press still fires.
    return entity
      ? { ...base, bound: true, alias: null, summary: "bound, but its config could not be read", action: null }
      : { ...base, bound: false, alias: null, summary: "unbound", action: null };
  }
  const parsed = parseAutomation(config, remote, button, press);
  const slot: Slot = {
    ...base,
    bound: true,
    alias: typeof config.alias === "string" ? config.alias : null,
    summary: parsed.action ? describeAction(parsed.action, ctx.sceneNames) : "unrecognised — not written by this tool",
    action: parsed.action,
    trigger_ok: parsed.trigger_ok,
  };
  if (parsed.unrecognised !== undefined) slot.unrecognised = parsed.unrecognised;
  if (parsed.lamps) {
    slot.lamps = parsed.lamps;
    if (parsed.strips) slot.strips = parsed.strips;
    const want = new Set(room.lamps);
    const got = new Set(parsed.lamps);
    slot.missing_from_binding = room.lamps.filter((l) => !got.has(l));
    slot.not_in_room = parsed.lamps.filter((l) => !want.has(l));
    slot.lamps_match_room = slot.missing_from_binding.length === 0 && slot.not_in_room.length === 0;
  }
  return slot;
}

async function readRemote(remote: Remote, ctx: Ctx, states: HaState[]) {
  const room = roomLamps(remote, ctx.lightIds, ctx.overrides);
  const slots = await Promise.all(
    BUTTONS.flatMap((b) => PRESSES.map((p) => readSlot(remote, b, p, ctx, room))),
  );
  const battery = states.find((s) => s.entity_id === remote.batteryEntity);
  const pct = battery ? Number(battery.state) : NaN;
  const pressed = slots
    .filter((s) => s.last_triggered)
    .sort((a, b) => (b.last_triggered ?? "").localeCompare(a.last_triggered ?? ""))[0];
  return {
    id: remote.id,
    name: remote.name,
    room: remote.room,
    topic: remote.topic,
    battery_pct: Number.isFinite(pct) ? pct : null,
    battery_reported_at: battery?.last_changed ?? null,
    // Only presses that fired a bound automation are visible; an unbound press
    // leaves no trace in Home Assistant.
    last_press: pressed
      ? { at: pressed.last_triggered, button: pressed.button, press: pressed.press, did: pressed.summary }
      : null,
    room_lamps: room.lamps,
    room_strips: room.strips,
    bound: slots.filter((s) => s.bound),
    unbound: slots.filter((s) => !s.bound).map((s) => ({ button: s.button, press: s.press })),
  };
}

export async function GET(req: Request): Promise<Response> {
  if (!internalSecretOk(req)) return unauthorized();
  try {
    const [states, overrides] = await Promise.all([getStates(), loadRoomOverrides()]);
    const ctx = context(states, overrides);
    const remotes = await Promise.all(REMOTES.map((r) => readRemote(r, ctx, states)));
    return NextResponse.json({ ok: true, read_at: new Date().toISOString(), remotes });
  } catch (error) {
    return internalError(error);
  }
}

export async function POST(req: Request): Promise<Response> {
  if (!internalSecretOk(req)) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return badRequest("Expected a JSON body.");
  }
  try {
    if (body.action === "set") return await set(body);
    if (body.action === "delete") return await remove(body);
    return badRequest('action must be "set" or "delete".');
  } catch (error) {
    if (error instanceof BindingInputError) return badRequest(error.message);
    return internalError(error);
  }
}

async function set(body: Record<string, unknown>): Promise<Response> {
  const { remote, button, press } = parseArgs(body);
  const action = normaliseAction(body.binding);

  const [states, overrides] = await Promise.all([getStates(), loadRoomOverrides()]);
  const ctx = context(states, overrides);
  if (action.type === "scene" && !ctx.sceneNames.has(action.scene)) {
    return NextResponse.json(
      {
        error:
          `Home Assistant has no scene called ${action.scene}, so this button would fire into nothing. ` +
          `Scenes: ${[...ctx.sceneNames.keys()].join(", ")}.`,
      },
      { status: 404 },
    );
  }

  const room = roomLamps(remote, ctx.lightIds, ctx.overrides);
  const before = await readSlot(remote, button, press, ctx, room);
  const id = automationId(remote, button, press);

  // The would-be stored shape, parsed, so "same action, same lamps" is decided
  // on what fires rather than on wording.
  const draft = buildAutomation(remote, button, press, action, room, "");
  const wouldBe = parseAutomation(draft, remote, button, press);
  const current = before.bound
    ? { action: before.action, lamps: before.lamps, strips: before.strips, trigger_ok: before.trigger_ok ?? false }
    : null;
  const unchanged = sameBinding(current, wouldBe);
  // Keep a hand-tuned alias when nothing that fires is changing.
  const alias =
    unchanged && before.alias ? before.alias : aliasFor(remote, button, press, describeAction(action, ctx.sceneNames));

  await saveAutomation(id, buildAutomation(remote, button, press, action, room, alias));

  const fresh = await getStates();
  const after = await readSlot(remote, button, press, context(fresh, overrides), room);
  return NextResponse.json({
    ok: true,
    remote: remote.id,
    button,
    press,
    automation_id: id,
    unchanged,
    before,
    after,
  });
}

async function remove(body: Record<string, unknown>): Promise<Response> {
  const { remote, button, press } = parseArgs(body);
  const id = automationId(remote, button, press);
  const previous = await getAutomationConfig(id);
  if (!previous) {
    return NextResponse.json(
      { error: `${remote.name} ${button} ${press} is already unbound (no automation ${id}).` },
      { status: 404 },
    );
  }
  await deleteAutomation(id);
  return NextResponse.json({ ok: true, deleted: id, remote: remote.id, button, press, was: previous });
}
