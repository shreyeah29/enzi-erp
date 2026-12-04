import { Badge, Group, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../../api/ApiProvider.js';
import type { StoreException } from '../../api/types.js';
import { fmtDate, fmtTime, PageTitle, QueryState, StatusBadge } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

/**
 * Store exceptions list (spec §10.4 Store ops): the open CTL exceptions at this store (stock differences, cash
 * differences and so on), read through the CTL list. CTL decides visibility: the Store Manager sees every exception
 * at the store; other staff see the ones they own. Acting on them happens in the Back Office.
 */
export function ExceptionsPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const q = useQuery({
    queryKey: ['ctl', 'exceptions', device.locationId],
    queryFn: () => api.ctl.storeExceptions(device.locationId),
  });
  return (
    <>
      <PageTitle title="Store exceptions" />
      <QueryState q={q}>
        {(rows: StoreException[]) =>
          rows.length === 0 ? (
            <Text c="dimmed">No open exceptions at this store.</Text>
          ) : (
            <Stack gap="xs" role="list" aria-label="Exceptions">
              {rows.map((e) => (
                <div
                  key={e.id}
                  role="listitem"
                  style={{ border: '1px solid var(--mantine-color-gray-3)', borderRadius: 8, padding: 12 }}
                >
                  <Group justify="space-between" wrap="nowrap">
                    <div>
                      <Text fw={700}>{e.title}</Text>
                      <Text fz="sm" c="dimmed">
                        {e.exceptionType.replace(/_/g, ' ')} · owner {e.ownerName} · due{' '}
                        {fmtDate(e.deadlineAt)} {fmtTime(e.deadlineAt)}
                      </Text>
                    </div>
                    <Group gap={4} wrap="nowrap">
                      {e.overdue && (
                        <Badge color="red" variant="filled">
                          Overdue
                        </Badge>
                      )}
                      <StatusBadge status={e.status} />
                    </Group>
                  </Group>
                </div>
              ))}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}
