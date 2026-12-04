import { Select } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { humanize, shortId } from '../../components/index.js';
import { useLocationOptions } from '../org/hooks.js';

/** Location code for an id (falls back to the short id when the user cannot list locations). */
export function useLocationLabel() {
  const { byId } = useLocationOptions();
  return (id: string | null | undefined) => {
    if (!id) return '';
    const l = byId.get(id);
    return l ? `${l.code} · ${l.name}` : shortId(id);
  };
}

/** Location filter for list pages. */
export function LocationFilter({
  value,
  onChange,
  required,
  label = 'Location',
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  required?: boolean;
  label?: string;
}) {
  const { options } = useLocationOptions();
  return (
    <Select
      size="xs"
      label={label}
      placeholder={required ? 'Pick a location' : 'Any'}
      clearable={!required}
      searchable
      data={options}
      value={value}
      onChange={onChange}
      w={240}
    />
  );
}

/** Status filter built from a status list. */
export function StatusFilter({
  statuses,
  value,
  onChange,
}: {
  statuses: readonly string[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  return (
    <Select
      size="xs"
      label="Status"
      placeholder="Any"
      clearable
      data={statuses.map((s) => ({ value: s, label: humanize(s) }))}
      value={value}
      onChange={onChange}
    />
  );
}

/** Reason codes of a domain as select options. */
export function useReasonOptions(domain: string) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['org', 'reason-codes', domain],
    queryFn: () => api.org.reasonCodes(domain),
    enabled: can('org.location.view'),
  });
  return (q.data ?? [])
    .filter((r) => r.status === 'active')
    .map((r) => ({ value: r.code, label: `${r.code} · ${r.description}` }));
}

/** Signed quantity with an explicit + for gains. */
export const signed = (n: number | string | null | undefined): string => {
  if (n === null || n === undefined || n === '') return '';
  const v = Number(n);
  return v > 0 ? `+${v}` : String(v);
};
