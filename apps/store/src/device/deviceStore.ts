/**
 * The device configuration of this ENZI Store install (spec §10.2, §10.4 "Shell: device registration, register and
 * session binding").
 *
 * - `till`: the till PC bound to one POS register. IT enrols the PC as an `iam.device` (Back Office, Admin ›
 *   Devices), which shows the device token once; it is entered here and sent as `X-Device-Token` on session open
 *   and sale / return completion.
 * - `handheld`: the store / warehouse handheld or floor tablet. It works at one location and needs no register.
 *
 * Stored in localStorage so the till stays enrolled across restarts [ASM Store device persistence]. The token is
 * readable by scripts on this origin; the API stores only its hash and IT can revoke the device at any time.
 */
export type DeviceMode = 'till' | 'handheld';

export interface DeviceConfig {
  mode: DeviceMode;
  locationId: string;
  locationLabel: string;
  registerId?: string;
  registerCode?: string;
  deviceToken?: string;
}

const KEY = 'enzi.store.device';

export function loadDevice(storage: Storage | undefined = globalThis.localStorage): DeviceConfig | null {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as DeviceConfig;
    if (!v || (v.mode !== 'till' && v.mode !== 'handheld') || !v.locationId) return null;
    if (v.mode === 'till' && (!v.registerId || !v.deviceToken)) return null;
    return v;
  } catch {
    return null;
  }
}

export function saveDevice(v: DeviceConfig, storage: Storage | undefined = globalThis.localStorage): void {
  storage?.setItem(KEY, JSON.stringify(v));
}

export function clearDevice(storage: Storage | undefined = globalThis.localStorage): void {
  storage?.removeItem(KEY);
}

/** The device token for the API client: read on every request so enrolment takes effect at once. */
export const deviceToken = (): string | null => loadDevice()?.deviceToken ?? null;
