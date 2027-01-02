import test from "node:test";
import assert from "node:assert/strict";
import { autoSelectDevice, deviceReducer, stepProgress } from "../src/lib/deviceEvents.ts";

const empty = { devices: [], pending: [], service: null };
const info = (udid, over = {}) => ({ udid, name: udid, iosVersion: "27.0", paired: true, connection: "USB", ...over });
const run = (events, state = empty) => events.reduce(deviceReducer, state);

test("a device shows up at once and moves forward through its steps", () => {
  let state = run([{ kind: "found", udid: "pad", connection: "USB" }]);
  assert.deepEqual(state.pending, [{ udid: "pad", connection: "USB", step: "found" }]);
  state = run([{ kind: "step", udid: "pad", step: "trust" }, { kind: "step", udid: "pad", step: "connecting" }], state);
  assert.equal(state.pending[0].step, "trust", "late events never move backwards");
  state = run([{ kind: "ready", device: info("pad", { paired: false }) }], state);
  assert.equal(state.pending.length, 0);
  state = run([{ kind: "ready", device: info("pad") }], state);
  assert.deepEqual(state.devices.map((d) => d.paired), [true], "trusting updates the same entry");
  assert.ok(stepProgress("found") < stepProgress("connecting") && stepProgress("details") < 100);
});

test("unplugging removes a device in any state, and reconnecting is not duplicated", () => {
  const state = run([{ kind: "found", udid: "a", connection: "USB" }, { kind: "ready", device: info("b") }]);
  assert.deepEqual(run([{ kind: "removed", udid: "a" }, { kind: "removed", udid: "b" }], state).devices, []);
  assert.equal(run([{ kind: "found", udid: "b", connection: "Wi-Fi" }], state).pending.length, 1);
});

test("a slow scan does not hide a device that already answered", () => {
  const state = run([{ kind: "ready", device: info("pad") }, { kind: "found", udid: "phone", connection: "USB" }]);
  const next = run([{ kind: "scan", scan: { usbServiceAvailable: true, devices: [info("pad", { paired: false, iosVersion: "", name: "iOS Device" }), info("phone")] } }], state);
  assert.deepEqual(next.devices.map((d) => [d.name, d.paired]), [["pad", true], ["phone", true]]);
  assert.equal(next.pending.length, 0);
  assert.equal(run([{ kind: "scan", scan: { usbServiceAvailable: false, devices: [] } }], next).devices.length, 0);
});

test("auto-selects when exactly one paired device is connected unless user cleared selection", () => {
  assert.deepEqual(autoSelectDevice([info("iphone")], [], false), ["iphone"]);
  assert.equal(autoSelectDevice([info("iphone", { paired: false })], [], false), null);
  assert.equal(autoSelectDevice([info("iphone"), info("ipad")], [], false), null);
  assert.equal(autoSelectDevice([info("iphone")], [], true), null);
  assert.equal(autoSelectDevice([info("iphone")], ["iphone"], false), null);
});
