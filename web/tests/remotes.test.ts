import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  aliasFor, automationId, BindingInputError, buildAutomation, describeAction, findRemote,
  normaliseAction, parseAutomation, REMOTES, roomLamps, sameBinding, type Press,
} from "../src/lib/remotes";

/**
 * The fixture is the 15 bindings exactly as Home Assistant stored them on
 * 2026-12-01, written by homeassistant/bin/bind-remote.sh. The property that
 * matters: reading each back and rebuilding it gives the SAME config, so the
 * tool's first write over a script-made binding is a no-op, not a reshuffle.
 */
const LIVE = JSON.parse(
  readFileSync(new URL("./fixtures/remote-bindings-2026-12-01.json", import.meta.url), "utf8"),
) as Record<string, Record<string, unknown>>;

// Every light HA reported that day, in HA's own (arbitrary) order.
const LIGHTS = [
  "light.0xa4c13804ed12c941", "light.tv_lamp", "light.0xb4e84290c5df0000", "light.abajour",
  "light.0xa4c138f7081797c5", "light.floor_lamp", "light.0xb4e8428fd6070000", "light.shelf_lamp",
  "light.0xa4c1381575d783a5", "light.0xb4e8428ffab10000", "light.0xa4c138939b2d0b23",
  "light.0xb4e84290af510000", "light.0xb4e8428f428b0000", "light.0xb4e842918a2f0000",
  "light.0xa4c13898403028f1",
];

const living = findRemote("living")!;
const bedroom = findRemote("Bedroom remote")!;

function slotOf(id: string): { remote: typeof living; button: number; press: Press } {
  const remote = id.startsWith("vue_remote_bed_") ? bedroom : living;
  const rest = id.slice(remote.idPrefix.length);
  const press: Press = rest.startsWith("d") ? "double" : rest.startsWith("h") ? "hold" : "single";
  return { remote, button: Number(rest.replace(/^[dh]/, "")), press };
}

test("the id scheme reproduces every live id", () => {
  for (const id of Object.keys(LIVE)) {
    const { remote, button, press } = slotOf(id);
    assert.equal(automationId(remote, button, press), id);
  }
  assert.equal(Object.keys(LIVE).length, 15);
});

test("every live binding parses to a known action and rebuilds byte-identical", () => {
  for (const [id, config] of Object.entries(LIVE)) {
    const { remote, button, press } = slotOf(id);
    const parsed = parseAutomation(config, remote, button, press);
    assert.ok(parsed.action, `${id} did not parse`);
    assert.equal(parsed.trigger_ok, true, `${id} trigger`);
    const room = roomLamps(remote, LIGHTS, {});
    const rebuilt = buildAutomation(remote, button, press, parsed.action!, room, config.alias as string);
    assert.deepEqual(rebuilt, config, `${id} rebuilt differently`);
  }
});

test("the live bindings read back as the actions bind-remote.sh meant", () => {
  const read = (id: string) => {
    const { remote, button, press } = slotOf(id);
    return describeAction(parseAutomation(LIVE[id], remote, button, press).action);
  };
  assert.equal(read("vue_remote_1"), "Warm 20%");
  assert.equal(read("vue_remote_2"), "Orange 70%");
  assert.equal(read("vue_remote_3"), "purple_orange");
  assert.equal(read("vue_remote_4"), "All off");
  assert.equal(read("vue_remote_d3"), "Bright");
  assert.equal(read("vue_remote_bed_3"), "Bright");
  assert.equal(read("vue_remote_h4"), "whole house off");
});

test("a lamp moved into a room by override joins that room's remote, after the built-ins", () => {
  const room = roomLamps(bedroom, [...LIGHTS, "light.new_bulb"], { "light.new_bulb": "bedroom", "light.abajour": "bedroom" });
  assert.deepEqual(room.lamps, [
    "light.0xb4e84290af510000", "light.0xb4e8428f428b0000", "light.0xb4e842918a2f0000",
    "light.abajour", "light.new_bulb", "light.0xa4c13898403028f1",
  ]);
  assert.deepEqual(room.strips, ["light.0xa4c13898403028f1"]);
  assert.ok(!roomLamps(living, LIGHTS, { "light.abajour": "bedroom" }).lamps.includes("light.abajour"));
});

test("a look always carries the brightness-only follow-up to the room's strips", () => {
  const room = roomLamps(living, LIGHTS, {});
  const action = normaliseAction({ type: "look", look: { brightness_pct: 35, hs: [280, 90] } });
  const config = buildAutomation(living, 2, "double", action, room, "x");
  const acts = config.actions as Record<string, unknown>[];
  assert.equal(acts.length, 3);
  assert.deepEqual(acts[2], {
    action: "light.turn_on",
    target: { entity_id: room.strips },
    data: { brightness_pct: 35 },
  });
  assert.equal(room.strips.length, 4);
});

test("a custom look equal to a preset is that preset", () => {
  const a = normaliseAction({ type: "look", look: { brightness_pct: 60, kelvin: 4000 } });
  assert.equal(a.type === "look" && a.look, "bright");
});

test("bad input is refused with a reason", () => {
  assert.throws(() => normaliseAction({ type: "look", look: "candle" }), BindingInputError);
  assert.throws(() => normaliseAction({ type: "look", look: { brightness_pct: 50 } }), /exactly one/);
  assert.throws(() => normaliseAction({ type: "look", look: { brightness_pct: 50, kelvin: 1500 } }), /2000/);
  assert.throws(() => normaliseAction({ type: "scene", scene: "romantic" }), /scene\./);
  assert.throws(() => normaliseAction({ type: "call_service" }), BindingInputError);
  assert.throws(
    () => buildAutomation(living, 1, "single", { type: "room_off" }, { lamps: [], strips: [] }, "x"),
    /no lamps/,
  );
});

test("only the two remotes, and the names a person says resolve", () => {
  assert.equal(REMOTES.length, 2);
  assert.equal(findRemote("Living Room")?.id, "living");
  assert.equal(findRemote("bedroom")?.id, "bedroom");
  assert.equal(findRemote("kitchen"), undefined);
  assert.equal(aliasFor(living, 3, "double", "Bright"), "Living remote 3×2 — Bright");
});

test("sameBinding compares what fires, not wording", () => {
  const p = parseAutomation(LIVE.vue_remote_1, living, 1, "single");
  assert.ok(sameBinding(p, { ...p }));
  assert.ok(!sameBinding(p, { ...p, lamps: p.lamps!.slice(1) }));
  assert.ok(!sameBinding(p, null));
});
