/**
 * THE CAMERA LIST — every camera the browser reports, by name.
 *
 * V2 shipped with one ⟲ button, which can only ask for "front" or "back". A
 * device can hold more than two cameras: an iPhone reports its ultrawide
 * separately, and a computer or an iPad reports whatever is plugged into it.
 * None of those extra cameras has a facing, so ⟲ could never reach them
 * (Joshua, 2026-12-28, with a plug-in thermal camera: "all I see is the
 * ability to switch between the front and back camera").
 *
 * WHAT THIS CANNOT DO: list a camera the browser is not given. Apple says only
 * iPads support external USB cameras, so a plug-in camera that works in its own
 * iPhone app may be absent from enumerateDevices(). The list shows what exists
 * for the browser, and nothing here pretends a missing camera is a fault in
 * the camera.
 *
 * This module is the pure half: names, which one is really running, and what
 * is new since last time. app.ts owns the buttons and the engine owns the
 * stream.
 */
import type { VideoInput } from '../../sensors/camera.js';

export interface ListedCamera {
  id: string;
  /** Short, unique in the list, and fit for a button. */
  name: string;
}

/** "Back Ultra Wide Camera" → "Back Ultra Wide"; a PC's "(046d:0825)" goes too. */
function shortName(label: string): string {
  return label
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .replace(/\s+camera\s*$/i, '')
    .trim();
}

/**
 * The cameras worth a button.
 *
 * Before permission is granted a browser reports devices with no label, and
 * often with no id either. Those cannot be named or opened, so they are not
 * listed — an unlabelled report says nothing about what the device has.
 */
export function listCameras(devices: readonly VideoInput[]): ListedCamera[] {
  const known = devices.filter((device) => device.deviceId && device.label);
  const names = known.map((device) => shortName(device.label) || device.label);
  return known.map((device, index) => {
    const name = names[index];
    const twins = names.filter((other) => other === name).length;
    // Two identical webcams share a label. Numbering them is the only way to
    // tell two buttons apart.
    const nth = names.slice(0, index + 1).filter((other) => other === name).length;
    return { id: device.deviceId, name: twins > 1 ? `${name} ${nth}` : name };
  });
}

/**
 * Which camera is ACTUALLY running, read from the track.
 *
 * Never from the button that was pressed: when a chosen camera cannot be
 * opened the engine falls back to one that can, so the request and the result
 * are allowed to differ. The track's own deviceId answers first; its label is
 * the fallback for a browser that does not report one, and only when exactly
 * one camera carries that label.
 */
export function runningCameraId(
  devices: readonly VideoInput[], trackDeviceId: unknown, trackLabel: string
): string | null {
  if (typeof trackDeviceId === 'string' && trackDeviceId
    && devices.some((device) => device.deviceId === trackDeviceId)) {
    return trackDeviceId;
  }
  const matches = trackLabel ? devices.filter((device) => device.label === trackLabel) : [];
  return matches.length === 1 ? matches[0].deviceId : null;
}

/** Cameras that were not there last time. Empty until there WAS a last time. */
export function newCameras(
  before: readonly ListedCamera[], after: readonly ListedCamera[]
): ListedCamera[] {
  if (before.length === 0) return [];
  return after.filter((camera) => !before.some((old) => old.id === camera.id));
}
