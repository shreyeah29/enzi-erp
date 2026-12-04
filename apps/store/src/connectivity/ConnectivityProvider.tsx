import { Alert } from '@mantine/core';
import { IconWifiOff } from '@tabler/icons-react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useApi } from '../api/ApiProvider.js';

/**
 * Connectivity model (spec §10.3, AC-28): the till sells only while it can reach the API. "Connected" means the
 * browser reports a network (`navigator.onLine`) AND the last health ping to `/api/v1/health` succeeded. While not
 * connected the sell screen blocks completion and shows "Waiting for connection". Nothing is ever queued offline.
 */
export interface Connectivity {
  connected: boolean;
  /** Browser network flag. */
  browserOnline: boolean;
  /** Result of the last health ping (null before the first one returns). */
  apiReachable: boolean | null;
  /** Count of successful pings: lets a screen tell that the API answered again after a failure. */
  okSeq: number;
  /** Ping now; resolves to the new `connected` value. */
  recheck(): Promise<boolean>;
  /** A request failed with a network error: treat the API as unreachable until the next good ping. */
  reportNetworkError(): void;
}

const Ctx = createContext<Connectivity | null>(null);

const navOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);

export function ConnectivityProvider({
  children,
  pingIntervalMs = 15_000,
}: {
  children: ReactNode;
  pingIntervalMs?: number;
}) {
  const api = useApi();
  const [browserOnline, setBrowserOnline] = useState(navOnline);
  const [apiReachable, setApiReachable] = useState<boolean | null>(null);
  const [okSeq, setOkSeq] = useState(0);
  const inflight = useRef<Promise<boolean> | null>(null);

  const ping = useCallback((): Promise<boolean> => {
    if (!navOnline()) {
      setBrowserOnline(false);
      return Promise.resolve(false);
    }
    if (!inflight.current) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      inflight.current = api
        .health(ctl.signal)
        .then(() => true)
        .catch(() => false)
        .then((ok) => {
          clearTimeout(timer);
          setApiReachable(ok);
          if (ok) setOkSeq((n) => n + 1);
          return ok;
        })
        .finally(() => {
          inflight.current = null;
        });
    }
    return inflight.current;
  }, [api]);

  useEffect(() => {
    const on = () => {
      setBrowserOnline(true);
      void ping();
    };
    const off = () => setBrowserOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    void ping();
    const t = setInterval(() => void ping(), pingIntervalMs);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      clearInterval(t);
    };
  }, [ping, pingIntervalMs]);

  const recheck = useCallback(async () => {
    const online = navOnline();
    setBrowserOnline(online);
    return online && (await ping());
  }, [ping]);

  const reportNetworkError = useCallback(() => {
    setApiReachable(false);
    void ping();
  }, [ping]);

  const value = useMemo<Connectivity>(
    () => ({
      connected: browserOnline && apiReachable !== false,
      browserOnline,
      apiReachable,
      okSeq,
      recheck,
      reportNetworkError,
    }),
    [browserOnline, apiReachable, okSeq, recheck, reportNetworkError],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useConnectivity(): Connectivity {
  const v = useContext(Ctx);
  if (!v) throw new Error('ConnectivityProvider missing');
  return v;
}

/** The red banner of §12.4: shown whenever the till cannot reach the API. */
export function ConnectivityBanner() {
  const { connected } = useConnectivity();
  if (connected) return null;
  return (
    <Alert color="red" variant="filled" icon={<IconWifiOff />} role="alert" mb="sm">
      Waiting for connection, sale not completed. Nothing is saved offline: the cart stays open and you can
      complete it when the connection is back.
    </Alert>
  );
}
