import type { DeviceInfo, DeviceScan } from "../types";

export type DeviceStep = "found" | "connecting" | "trust" | "details";

/** A device that is plugged in but not ready to use yet. */
export interface PendingDevice { udid: string; connection: string; step: DeviceStep }

export type DeviceEvent =
  | { kind: "found"; udid: string; connection: string }
  | { kind: "step"; udid: string; step: DeviceStep }
  | { kind: "ready"; device: DeviceInfo }
  | { kind: "removed"; udid: string }
  | { kind: "service"; available: boolean }
  | { kind: "scan"; scan: DeviceScan };

export interface DeviceState { devices: DeviceInfo[]; pending: PendingDevice[]; service: boolean | null }

const order: DeviceStep[] = ["found", "connecting", "trust", "details"];
export const stepProgress = (step: DeviceStep) => (order.indexOf(step) + 1) * 22;

const byName = (a: DeviceInfo, b: DeviceInfo) => a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid);

export function deviceReducer(state: DeviceState, event: DeviceEvent): DeviceState {
  switch (event.kind) {
    case "found":
      if (state.devices.some((d) => d.udid === event.udid) || state.pending.some((d) => d.udid === event.udid)) return state;
      return { ...state, pending: [...state.pending, { udid: event.udid, connection: event.connection, step: "found" }] };
    case "step":
      return { ...state, pending: state.pending.map((d) => d.udid === event.udid && order.indexOf(event.step) > order.indexOf(d.step)
        ? { ...d, step: event.step } : d) };
    case "ready":
      return { ...state, service: true, pending: state.pending.filter((d) => d.udid !== event.device.udid),
        devices: [...state.devices.filter((d) => d.udid !== event.device.udid), event.device].sort(byName) };
    case "removed":
      return { ...state, pending: state.pending.filter((d) => d.udid !== event.udid), devices: state.devices.filter((d) => d.udid !== event.udid) };
    case "service":
      return { ...state, service: event.available };
    case "scan": {
      const found = new Set(event.scan.devices.map((d) => d.udid));
      // A device that did not answer this scan in time keeps the details it already gave.
      const devices = event.scan.devices.map((d) => (!d.paired && !d.iosVersion && state.devices.find((old) => old.udid === d.udid && old.paired)) || d);
      return { service: event.scan.usbServiceAvailable, pending: state.pending.filter((d) => !found.has(d.udid)), devices };
    }
  }
}

/**
 * Picks a single paired device automatically when nothing is selected and the user did not
 * explicitly deselect all connected devices.
 */
export function autoSelectDevice(
  devices: Pick<DeviceInfo, "udid" | "paired">[],
  selected: string[],
  userCleared: boolean,
): string[] | null {
  if (selected.length > 0 || userCleared) return null;
  const paired = devices.filter((device) => device.paired);
  return paired.length === 1 ? [paired[0].udid] : null;
}
