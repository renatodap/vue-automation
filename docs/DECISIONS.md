# Decisions

## 2026-12-01 — Wall-remote bindings are writable from the connector (narrow exception to invariant 8)

**Decision.** The MCP connector gets `get_remotes` and `set_remote_button`. They
read and write the two Zemismart TS0044 remotes' automations through
`/api/internal/remote` in the app; the shape lives in `web/src/lib/remotes.ts`.

**Why this is not a general automation writer.** Invariant 8 forbids any
unconstrained mutation path. Every degree of freedom here is closed:

- **Trigger:** fixed. One of two compiled-in MQTT topics, payload
  `<button>_<single|double|hold>`, buttons 1–4. Nothing in the request becomes a
  trigger field.
- **Id:** derived from (remote, button, press) with `bind-remote.sh`'s scheme
  (`vue_remote_N`, `vue_remote_dN`, `vue_remote_hN`, `vue_remote_bed_…`), so a
  write replaces the slot and can never stack a second automation on a press,
  nor touch any other automation.
- **Action:** one of four shapes built server-side — `scene.turn_on` of a scene
  that exists, a room look (`light.turn_on` + 600 ms + brightness-only follow-up
  to the room's strips, invariant 12), room off, whole-house off. Lamp lists come
  from the room assignment (rooms.ts + `lamp_room`) at write time, never from the
  caller.
- **Delete:** `action: none` goes through propose → diff → `commit_change`, like
  every other delete. A set is a direct write because it is reversible and
  returns the `before` to set back.

**Compatibility.** The generator reproduces the 15 bindings `bind-remote.sh`
wrote byte-for-byte (`web/tests/remotes.test.ts` against a fixture of the live
configs), so the tool's first write over a script binding is a no-op.

**Side change.** The TV LED (`light.0xa4c13804ed12c941`, Tuya) joined
`STRIPS` (rooms.ts) and `SPLIT_BRIGHTNESS` (ha.ts). The remote already treated
it as a strip; the app did not, so the two controls disagreed on it.
