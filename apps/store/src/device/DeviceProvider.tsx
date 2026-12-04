import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import { clearDevice, type DeviceConfig, loadDevice, saveDevice } from './deviceStore.js';

interface DeviceState {
  device: DeviceConfig | null;
  enrol(v: DeviceConfig): void;
  forget(): void;
}

const Ctx = createContext<DeviceState | null>(null);

export function DeviceProvider({ children }: { children: ReactNode }) {
  const [device, setDevice] = useState<DeviceConfig | null>(() => loadDevice());
  const enrol = useCallback((v: DeviceConfig) => {
    saveDevice(v);
    setDevice(v);
  }, []);
  const forget = useCallback(() => {
    clearDevice();
    setDevice(null);
  }, []);
  const value = useMemo(() => ({ device, enrol, forget }), [device, enrol, forget]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDevice(): DeviceState {
  const v = useContext(Ctx);
  if (!v) throw new Error('DeviceProvider missing');
  return v;
}

/** The enrolled device; only called below the device gate in the router. */
export function useEnrolledDevice(): DeviceConfig {
  const { device } = useDevice();
  if (!device) throw new Error('Device not enrolled');
  return device;
}
