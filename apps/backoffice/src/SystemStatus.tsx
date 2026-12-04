import { useQuery } from '@tanstack/react-query';
import { fetchHealth } from './api.js';

export function SystemStatus() {
  const q = useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => fetchHealth(signal),
    refetchInterval: 30_000,
  });

  if (q.isPending) return <p role="status">Checking system status…</p>;
  if (q.isError) return <p role="alert">API unreachable: {q.error.message}</p>;

  const h = q.data;
  return (
    <dl aria-label="System status">
      <dt>API</dt>
      <dd>
        {h.status === 'ok' ? 'Healthy' : 'Degraded'} (v{h.version})
      </dd>
      <dt>Database</dt>
      <dd>
        {h.checks.database.status === 'up'
          ? `Up, schema ${h.checks.database.schemaVersion ?? 'not migrated'}`
          : 'Down'}
      </dd>
    </dl>
  );
}
