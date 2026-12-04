import { Alert, Card, Group, Loader, Table, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { fetchHealth } from '../../api/health.js';
import { StatusBadge } from '../../components/StatusBadge.js';

/** API and database health (public endpoint, polled every 30 s). */
export function SystemStatus() {
  const q = useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => fetchHealth(signal),
    refetchInterval: 30_000,
  });

  return (
    <Card withBorder padding="sm">
      <Group justify="space-between" mb="xs">
        <Title order={3} fz="md">
          System status
        </Title>
        {q.data && <StatusBadge status={q.data.status} />}
      </Group>
      {q.isPending && (
        <Group gap="xs" role="status">
          <Loader size="xs" />
          <Text fz="sm">Checking system status…</Text>
        </Group>
      )}
      {q.isError && (
        <Alert color="red" role="alert" p="xs">
          API unreachable: {q.error.message}
        </Alert>
      )}
      {q.data && (
        <Table aria-label="System status" fz="sm" verticalSpacing={4}>
          <Table.Tbody>
            <Table.Tr>
              <Table.Th>API</Table.Th>
              <Table.Td>
                {q.data.status === 'ok' ? 'Healthy' : 'Degraded'} (v{q.data.version})
              </Table.Td>
            </Table.Tr>
            <Table.Tr>
              <Table.Th>Database</Table.Th>
              <Table.Td>
                {q.data.checks.database.status === 'up'
                  ? `Up, schema ${q.data.checks.database.schemaVersion ?? 'not migrated'}`
                  : 'Down'}
              </Table.Td>
            </Table.Tr>
          </Table.Tbody>
        </Table>
      )}
    </Card>
  );
}
