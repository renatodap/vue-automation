import { isStrip, lampsInRoom, type RoomId } from "./rooms";

/**
 * The two Zemismart TS0044 wall remotes, and the ONLY automation shape the app
 * is allowed to write for them.
 *
 * Invariant 8 says nothing a model calls gets a general automation writer. This
 * is the sanctioned exception, and it is narrow on purpose: the trigger is
 * fixed (one remote's MQTT topic, one `<button>_<press>` payload), the id is
 * derived from (remote, button, press) so a write REPLACES the slot and never
 * stacks a second automation on the same press, and the action is one of four
 * closed shapes built here — never passed through. See docs/DECISIONS.md.
 *
 * The shapes are byte-for-byte what `homeassistant/bin/bind-remote.sh` wrote,
 * so a binding made by the script reads back as itself and rewriting it with
 * the same action changes nothing. Lamp lists are NOT compiled in, unlike the
 * script: they come from the room assignment (rooms.ts + `lamp_room`
 * overrides) at write time, so a bulb added to a room is on the remote the
 * next time a button is set.
 *
 * Pure: no I/O, so it is tested directly.
 */

export type RemoteId = "living" | "bedroom";
export type Press = "single" | "double" | "hold";
export const PRESSES: Press[] = ["single", "double", "hold"];
export const BUTTONS = [1, 2, 3, 4] as const;

export type Remote = {
  id: RemoteId;
  name: string;
  room: RoomId;
  ieee: string;
  topic: string;
  /** Fixed by bind-remote.sh. Living keeps the original single-remote ids. */
  idPrefix: string;
  batteryEntity: string;
};

export const REMOTES: Remote[] = [
  {
    id: "living",
    name: "Living remote",
    room: "living",
    ieee: "0x6ce4a4fffe99d9c7",
    topic: "zigbee2mqtt/0x6ce4a4fffe99d9c7",
    idPrefix: "vue_remote_",
    batteryEntity: "sensor.0x6ce4a4fffe99d9c7_battery",
  },
  {
    id: "bedroom",
    name: "Bedroom remote",
    room: "bedroom",
    ieee: "0xd878f0fffec1edbb",
    topic: "zigbee2mqtt/0xd878f0fffec1edbb",
    idPrefix: "vue_remote_bed_",
    batteryEntity: "sensor.0xd878f0fffec1edbb_battery",
  },
];

/** "living", "Living remote", "living room", "bedroom", the IEEE address… */
export function findRemote(needle: string): Remote | undefined {
  const n = needle.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return REMOTES.find(
    (r) =>
      r.id === n ||
      r.name.toLowerCase() === n ||
      `${r.id} remote` === n ||
      `${r.id} room` === n ||
      `${r.id} room remote` === n ||
      r.ieee === n ||
      r.topic === n,
  );
}

/** vue_remote_1, vue_remote_d1, vue_remote_h4, vue_remote_bed_d2 … */
export function automationId(remote: Remote, button: number, press: Press): string {
  const tag = press === "single" ? "" : press === "double" ? "d" : "h";
  return `${remote.idPrefix}${tag}${button}`;
}

export function payloadFor(button: number, press: Press): string {
  return `${button}_${press}`;
}

// -------------------------------------------------------------------- looks

export type Colour = { kelvin: number } | { hs: [number, number] };

export type PresetLook = "warm20" | "orange70" | "bright";

/** Same numbers as bind-remote.sh, which mirror `lookPatch` in rooms.ts. */
export const PRESETS: Record<PresetLook, { label: string; lampPct: number; stripPct: number; colour: Colour }> = {
  warm20: { label: "Warm 20%", lampPct: 20, stripPct: 100, colour: { kelvin: 2000 } },
  orange70: { label: "Orange 70%", lampPct: 70, stripPct: 100, colour: { hs: [29, 100] } },
  bright: { label: "Bright", lampPct: 60, stripPct: 60, colour: { kelvin: 4000 } },
};

export type RemoteAction =
  | { type: "scene"; scene: string }
  | {
      type: "look";
      look: PresetLook | "custom";
      brightness_pct: number;
      /** What the strips get in the brightness-only follow-up. */
      strip_brightness_pct: number;
      kelvin?: number;
      hs?: [number, number];
    }
  | { type: "room_off" }
  | { type: "house_off" };

export class BindingInputError extends Error {}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Validate a requested action into its canonical shape. Every message is
 * written for a model to act on. Scene EXISTENCE is checked by the caller,
 * which has the state list.
 */
export function normaliseAction(raw: unknown): RemoteAction {
  if (!raw || typeof raw !== "object") throw new BindingInputError("action must be an object with a type.");
  const a = raw as Record<string, unknown>;
  switch (a.type) {
    case "scene": {
      if (typeof a.scene !== "string" || !a.scene.startsWith("scene.")) {
        throw new BindingInputError('type "scene" needs scene: a scene.* entity id.');
      }
      return { type: "scene", scene: a.scene };
    }
    case "room_off":
      return { type: "room_off" };
    case "house_off":
      return { type: "house_off" };
    case "look": {
      if (typeof a.look === "string" && a.look !== "custom") {
        const preset = PRESETS[a.look as PresetLook];
        if (!preset) {
          throw new BindingInputError(
            `look must be one of ${Object.keys(PRESETS).join(", ")}, or custom {brightness_pct, kelvin | hs}.`,
          );
        }
        return {
          type: "look",
          look: a.look as PresetLook,
          brightness_pct: preset.lampPct,
          strip_brightness_pct: preset.stripPct,
          ...preset.colour,
        };
      }
      const c = (a.look && typeof a.look === "object" ? a.look : a) as Record<string, unknown>;
      const pct = c.brightness_pct;
      if (!isNum(pct) || pct < 1 || pct > 100) {
        throw new BindingInputError("a custom look needs brightness_pct between 1 and 100.");
      }
      const strip = c.strip_brightness_pct ?? pct;
      if (!isNum(strip) || strip < 1 || strip > 100) {
        throw new BindingInputError("strip_brightness_pct must be between 1 and 100.");
      }
      const hasK = c.kelvin !== undefined && c.kelvin !== null;
      const hasHs = c.hs !== undefined && c.hs !== null;
      if (hasK === hasHs) {
        throw new BindingInputError(
          "a custom look needs exactly one of kelvin or hs — colour temperature and hue are exclusive modes.",
        );
      }
      const out: RemoteAction = {
        type: "look",
        look: "custom",
        brightness_pct: Math.round(pct),
        strip_brightness_pct: Math.round(strip),
      };
      if (hasK) {
        if (!isNum(c.kelvin) || c.kelvin < 2000 || c.kelvin > 6500) {
          throw new BindingInputError("kelvin must be 2000–6500 (2000 is the warmest any bulb here gets).");
        }
        out.kelvin = Math.round(c.kelvin);
      } else {
        const hs = c.hs;
        if (!Array.isArray(hs) || hs.length !== 2 || !isNum(hs[0]) || !isNum(hs[1]) ||
            hs[0] < 0 || hs[0] > 360 || hs[1] < 0 || hs[1] > 100) {
          throw new BindingInputError("hs must be [hue 0–360, saturation 0–100].");
        }
        out.hs = [hs[0], hs[1]];
      }
      return presetOf(out);
    }
    default:
      throw new BindingInputError('action.type must be "scene", "look", "room_off", "house_off" or "none".');
  }
}

/** A custom look that happens to equal a preset IS that preset. */
function presetOf(look: Extract<RemoteAction, { type: "look" }>): RemoteAction {
  for (const [id, p] of Object.entries(PRESETS) as [PresetLook, (typeof PRESETS)[PresetLook]][]) {
    const sameColour =
      "kelvin" in p.colour
        ? look.kelvin === p.colour.kelvin && look.hs === undefined
        : look.hs !== undefined && look.hs[0] === p.colour.hs[0] && look.hs[1] === p.colour.hs[1];
    if (sameColour && look.brightness_pct === p.lampPct && look.strip_brightness_pct === p.stripPct) {
      return { ...look, look: id };
    }
  }
  return { ...look, look: "custom" };
}

export function describeAction(action: RemoteAction | null, sceneNames?: Map<string, string>): string {
  if (!action) return "nothing";
  switch (action.type) {
    case "scene":
      return sceneNames?.get(action.scene) ?? action.scene.replace(/^scene\./, "");
    case "room_off":
      return "All off";
    case "house_off":
      return "whole house off";
    case "look": {
      if (action.look !== "custom") return PRESETS[action.look].label;
      const colour = action.kelvin !== undefined ? `${action.kelvin}K` : `hue ${action.hs![0]}`;
      return `Custom ${action.brightness_pct}% ${colour}`;
    }
  }
}

// -------------------------------------------------------------------- write

export type RoomLamps = { lamps: string[]; strips: string[] };

/** The room's lamps, and the strips among them that need the follow-up. */
export function roomLamps(
  remote: Remote,
  lightIds: string[],
  overrides?: Record<string, string>,
): RoomLamps {
  const all = lampsInRoom(remote.room, lightIds, overrides);
  const strips = all.filter(isStrip);
  // Non-strips first, then strips: the order bind-remote.sh wrote.
  return { lamps: [...all.filter((id) => !isStrip(id)), ...strips], strips };
}

export function aliasFor(remote: Remote, button: number, press: Press, what: string): string {
  const slot = press === "single" ? `${button}` : press === "double" ? `${button}×2` : `${button} hold`;
  return `${remote.name} ${slot} — ${what}`;
}

/** Every look is TWO commands when the room has a strip (invariant 12). */
function actionsFor(action: RemoteAction, room: RoomLamps): Record<string, unknown>[] {
  switch (action.type) {
    case "scene":
      return [{ action: "scene.turn_on", target: { entity_id: action.scene } }];
    case "house_off":
      return [{ action: "light.turn_off", target: { entity_id: "all" } }];
    case "room_off":
      return [{ action: "light.turn_off", target: { entity_id: room.lamps } }];
    case "look": {
      const colour =
        action.kelvin !== undefined ? { color_temp_kelvin: action.kelvin } : { hs_color: action.hs };
      const out: Record<string, unknown>[] = [
        {
          action: "light.turn_on",
          target: { entity_id: room.lamps },
          data: { brightness_pct: action.brightness_pct, ...colour },
        },
      ];
      if (room.strips.length) {
        out.push(
          { delay: { milliseconds: 600 } },
          {
            action: "light.turn_on",
            target: { entity_id: room.strips },
            data: { brightness_pct: action.strip_brightness_pct },
          },
        );
      }
      return out;
    }
  }
}

export function buildAutomation(
  remote: Remote,
  button: number,
  press: Press,
  action: RemoteAction,
  room: RoomLamps,
  alias: string,
): Record<string, unknown> {
  if (action.type !== "scene" && action.type !== "house_off" && room.lamps.length === 0) {
    throw new BindingInputError(
      `The ${remote.room} room has no lamps assigned, so this button would do nothing. ` +
        "Assign lamps with set_lamp_room first, or bind a scene or whole-house off.",
    );
  }
  const id = automationId(remote, button, press);
  const payload = payloadFor(button, press);
  return {
    id,
    alias,
    description:
      `Zemismart 4-button remote on ${remote.topic}. Action ${payload}. Drives ONE ROOM: the entity ids are ` +
      "this room's, mirroring ASSIGNMENTS in web/src/lib/rooms.ts. The brightness-only follow-up is not " +
      "redundant — the Tuya strip drops brightness when brightness and colour arrive in one command.",
    triggers: [
      { trigger: "mqtt", topic: remote.topic, value_template: "{{ value_json.action }}", payload },
    ],
    conditions: [],
    actions: actionsFor(action, room),
    mode: "queued",
    max: 10,
    initial_state: true,
  };
}

// --------------------------------------------------------------------- read

export type ParsedBinding = {
  /** null when the stored actions are not one of the four shapes. */
  action: RemoteAction | null;
  /** The entity ids the stored action drives, for room-scoped actions. */
  lamps?: string[];
  strips?: string[];
  /** False when the trigger is not this slot's topic + payload. */
  trigger_ok: boolean;
  /** Set when the stored actions are something this module did not write. */
  unrecognised?: unknown;
};

const ids = (target: unknown): string[] | null => {
  const e = (target as { entity_id?: unknown } | undefined)?.entity_id;
  if (typeof e === "string") return [e];
  if (Array.isArray(e) && e.every((x) => typeof x === "string")) return e as string[];
  return null;
};

/** Read a stored automation back into the action that would rebuild it. */
export function parseAutomation(
  config: Record<string, unknown>,
  remote: Remote,
  button: number,
  press: Press,
): ParsedBinding {
  const triggers = (config.triggers ?? config.trigger) as unknown;
  const t = Array.isArray(triggers) && triggers.length === 1 ? (triggers[0] as Record<string, unknown>) : null;
  const trigger_ok =
    !!t &&
    (t.trigger ?? t.platform) === "mqtt" &&
    t.topic === remote.topic &&
    t.payload === payloadFor(button, press);

  const acts = (config.actions ?? config.action) as unknown;
  const list = Array.isArray(acts) ? (acts as Record<string, unknown>[]) : [];
  const verb = (a: Record<string, unknown> | undefined) => (a?.action ?? a?.service) as string | undefined;
  const unrecognised = { action: null, trigger_ok, unrecognised: acts ?? null };

  if (list.length === 1 && verb(list[0]) === "scene.turn_on") {
    const e = ids(list[0].target);
    if (e?.length === 1) return { action: { type: "scene", scene: e[0] }, trigger_ok };
  }
  if (list.length === 1 && verb(list[0]) === "light.turn_off") {
    const e = ids(list[0].target);
    if (e && e.length === 1 && e[0] === "all") return { action: { type: "house_off" }, trigger_ok };
    if (e) return { action: { type: "room_off" }, lamps: e, trigger_ok };
  }
  if ((list.length === 1 || list.length === 3) && verb(list[0]) === "light.turn_on") {
    const lamps = ids(list[0].target);
    const data = (list[0].data ?? {}) as Record<string, unknown>;
    const pct = data.brightness_pct;
    let strips: string[] = [];
    let stripPct = isNum(pct) ? pct : NaN;
    if (list.length === 3) {
      const second = list[2];
      const sd = (second.data ?? {}) as Record<string, unknown>;
      if (!("delay" in list[1]) || verb(second) !== "light.turn_on" || Object.keys(sd).join() !== "brightness_pct") {
        return unrecognised;
      }
      strips = ids(second.target) ?? [];
      stripPct = sd.brightness_pct as number;
    }
    const keys = Object.keys(data).sort().join();
    if (lamps && isNum(pct) && isNum(stripPct)) {
      if (keys === "brightness_pct,color_temp_kelvin" && isNum(data.color_temp_kelvin)) {
        const look = presetOf({
          type: "look", look: "custom", brightness_pct: pct, strip_brightness_pct: stripPct,
          kelvin: data.color_temp_kelvin,
        });
        return { action: look, lamps, strips, trigger_ok };
      }
      const hs = data.hs_color;
      if (keys === "brightness_pct,hs_color" && Array.isArray(hs) && hs.length === 2 && isNum(hs[0]) && isNum(hs[1])) {
        const look = presetOf({
          type: "look", look: "custom", brightness_pct: pct, strip_brightness_pct: stripPct,
          hs: [hs[0], hs[1]],
        });
        return { action: look, lamps, strips, trigger_ok };
      }
    }
  }
  return unrecognised;
}

/** Same action AND same lamps: rewriting would change nothing that fires. */
export function sameBinding(a: ParsedBinding | null, b: ParsedBinding | null): boolean {
  if (!a || !b) return a === b;
  return (
    JSON.stringify(a.action) === JSON.stringify(b.action) &&
    JSON.stringify(a.lamps ?? null) === JSON.stringify(b.lamps ?? null) &&
    JSON.stringify(a.strips ?? null) === JSON.stringify(b.strips ?? null) &&
    a.trigger_ok === b.trigger_ok
  );
}
