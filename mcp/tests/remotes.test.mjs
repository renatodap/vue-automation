/**
 * Wall-remote buttons: the connector's half.
 *
 * The app owns the automation shape (web/src/lib/remotes.ts, tested there
 * against the live bindings). What the connector must hold:
 *   - get_remotes is a pure read;
 *   - set_remote_button resolves a spoken scene name to an entity id before
 *     the app sees it, and passes the look through untouched;
 *   - clearing a slot (type none) DELETES NOTHING until commit_change, exactly
 *     like the other destructive changes;
 *   - an unknown scene is refused before any write.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startFakeApp, stateFixture } from "./_fake-app.mjs";

delete process.env.DATABASE_URL;

const { handleRpc } = await import("../dist/rpc.js");
const { TOOL_DEFS } = await import("../dist/tools.js");

const slot = (over = {}) => ({
  button: 1, press: "single", automation_id: "vue_remote_1", bound: true,
  entity_id: "automation.wall_remote_1_warm_20", enabled: true, last_triggered: null,
  alias: "Living remote 1 — Warm 20%", summary: "Warm 20%",
  action: { type: "look", look: "warm20", brightness_pct: 20, strip_brightness_pct: 100, kelvin: 2000 },
  lamps: ["light.shelf_lamp"], strips: [], lamps_match_room: true, trigger_ok: true, ...over,
});

const remotes = () => ({
  ok: true, read_at: "2026-12-01T22:00:00Z",
  remotes: [{
    id: "living", name: "Living remote", room: "living", topic: "zigbee2mqtt/0x6ce4a4fffe99d9c7",
    battery_pct: 100, battery_reported_at: null, last_press: null,
    room_lamps: ["light.shelf_lamp"], room_strips: [],
    bound: [slot()], unbound: [{ button: 1, press: "double" }],
  }],
});

let app;
let posts = [];

before(async () => {
  app = await startFakeApp({
    "GET /api/internal/state": () => [200, stateFixture()],
    "GET /api/internal/remote": () => [200, remotes()],
    "POST /api/internal/remote": (body) => {
      posts.push(body);
      if (body.action === "delete") return [200, { ok: true, deleted: "vue_remote_1", ...body, was: {} }];
      return [200, {
        ok: true, remote: body.remote, button: body.button, press: body.press,
        automation_id: "vue_remote_1", unchanged: false,
        before: slot(), after: slot({ summary: "scene", action: { type: "scene", scene: body.binding.scene } }),
      }];
    },
  });
});
after(async () => app.close());
beforeEach(() => { posts = []; });

const call = (name, args = {}) =>
  handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

test("both tools exist; get_remotes is a read, set_remote_button is not", () => {
  const get = TOOL_DEFS.find((t) => t.name === "get_remotes");
  const set = TOOL_DEFS.find((t) => t.name === "set_remote_button");
  assert.equal(get.annotations.readOnlyHint, true);
  assert.equal(set.annotations.readOnlyHint, false);
});

test("get_remotes relays every slot and writes nothing", async () => {
  const res = await call("get_remotes");
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.remotes[0].bound[0].summary, "Warm 20%");
  assert.equal(posts.length, 0);
});

test("a scene spoken by label is resolved to its entity id before the write", async () => {
  const scene = stateFixture().scenes[0];
  const res = await call("set_remote_button", {
    remote: "living", button: 1, action: { type: "scene", scene: scene.label },
  });
  assert.equal(res.result.isError, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, "set");
  assert.equal(posts[0].press, "single", "press defaults to single");
  assert.equal(posts[0].binding.scene, scene.entityId);
});

test("an unknown scene is refused before anything is written", async () => {
  const res = await call("set_remote_button", {
    remote: "living", button: 1, action: { type: "scene", scene: "disco inferno" },
  });
  assert.equal(res.result.isError, true);
  assert.equal(posts.length, 0);
});

test("a look is passed through for the app to validate and build", async () => {
  await call("set_remote_button", {
    remote: "living", button: 3, press: "double", action: { type: "look", look: { brightness_pct: 30, kelvin: 2700 } },
  });
  assert.deepEqual(posts[0].binding, { type: "look", look: { brightness_pct: 30, kelvin: 2700 } });
});

test("clearing a slot proposes, and only commit_change deletes", async () => {
  const res = await call("set_remote_button", { remote: "living", button: 1, action: { type: "none" } });
  const data = res.result.structuredContent;
  assert.ok(data.change_token.startsWith("chg_"));
  assert.match(data.diff, /CLEAR Living remote button 1 single/);
  assert.equal(posts.length, 0, "proposing cleared the button");

  const done = await call("commit_change", { token: data.change_token });
  assert.equal(done.result.isError, false);
  assert.deepEqual(posts.map((p) => p.action), ["delete"]);
  assert.equal(posts[0].button, 1);

  const replay = await call("commit_change", { token: data.change_token });
  assert.equal(replay.result.isError, true, "a token is single use");
  assert.equal(posts.length, 1);
});

test("clearing an unbound slot is a no-op, not a proposal", async () => {
  const res = await call("set_remote_button", { remote: "living", button: 1, press: "double", action: { type: "none" } });
  assert.equal(res.result.structuredContent.unchanged, true);
  assert.equal(res.result.structuredContent.change_token, undefined);
});

test("bad button and press are refused without a call", async () => {
  for (const args of [
    { remote: "living", button: 5, action: { type: "room_off" } },
    { remote: "living", button: 1, press: "triple", action: { type: "room_off" } },
  ]) {
    const res = await call("set_remote_button", args);
    assert.equal(res.result.isError, true);
  }
  assert.equal(posts.length, 0);
});
