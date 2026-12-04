import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';

/** Legal entities as select options (empty when the user cannot view them). */
export function useLegalEntityOptions() {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['org', 'legal-entities'],
    queryFn: () => api.org.legalEntities(),
    enabled: can('org.legal_entity.view'),
  });
  const options = (q.data ?? []).map((le) => ({ value: le.id, label: `${le.code} · ${le.name}` }));
  const byId = new Map((q.data ?? []).map((le) => [le.id, le]));
  return { options, byId, query: q };
}

/** Locations as select options. */
export function useLocationOptions(filter: { legalEntityId?: string } = {}) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['org', 'locations', filter],
    queryFn: () => api.org.locations(filter),
    enabled: can('org.location.view'),
  });
  const options = (q.data ?? []).map((l) => ({ value: l.id, label: `${l.code} · ${l.name}` }));
  const byId = new Map((q.data ?? []).map((l) => [l.id, l]));
  return { options, byId, query: q };
}

/** Invalidate a query family after a write. */
export function useInvalidate() {
  const qc = useQueryClient();
  return useCallback(
    (...keys: string[][]) => Promise.all(keys.map((k) => qc.invalidateQueries({ queryKey: k }))),
    [qc],
  );
}

export const options = (values: readonly string[], label: (v: string) => string = (v) => v) =>
  values.map((v) => ({ value: v, label: label(v) }));
