import { useQuery } from '@tanstack/react-query';
import { useApi } from '../../api/ApiProvider.js';
import { useDevice } from '../../device/DeviceProvider.js';

export const sessionKey = (registerId: string | undefined) =>
  ['pos', 'session', 'current', registerId] as const;

/** The register's open or closing session (null when none); till only. */
export function useCurrentSession() {
  const api = useApi();
  const { device } = useDevice();
  const registerId = device?.mode === 'till' ? device.registerId : undefined;
  return useQuery({
    queryKey: sessionKey(registerId),
    queryFn: () => api.pos.currentSession(registerId!),
    enabled: !!registerId,
    staleTime: 10_000,
  });
}
