import { Button, Card, Group, Stack, Text, Title } from '@mantine/core';
import { IconLogin, IconLogout } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { PunchIn } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import {
  ActionError,
  fmtDate,
  fmtTime,
  PageTitle,
  QueryState,
  StatusBadge,
  today,
} from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

/** Punch in and out at this store or warehouse (spec §8.2 `/store/hr/punch`, method `app`, location required). */
export function PunchPage() {
  const api = useApi();
  const qc = useQueryClient();
  const device = useEnrolledDevice();
  const day = today();
  const q = useQuery({ queryKey: ['me', 'attendance', day], queryFn: () => api.hr.attendance(day, day) });
  const punch = useIdempotentAction((key: string, body: PunchIn) => api.hr.punch(body, key));
  // A retry of the same direction resends the frozen body with the same key; the other direction is a new action.
  const failed = useRef<PunchIn | null>(null);

  const doPunch = async (direction: 'in' | 'out') => {
    let body = failed.current?.direction === direction ? failed.current : null;
    if (!body) {
      if (failed.current) punch.reset();
      body = {
        direction,
        locationId: device.locationId,
        deviceRef: device.registerCode ? `till-${device.registerCode}` : 'enzi-store-handheld',
      };
    }
    try {
      failed.current = body;
      await punch.run(body);
      failed.current = null;
      notifySuccess(
        `Punched ${direction} at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      );
      await qc.invalidateQueries({ queryKey: ['me', 'attendance'] });
    } catch {
      // shown inline
    }
  };

  return (
    <>
      <PageTitle title="Punch" />
      <Stack maw={560}>
        <Group grow>
          <Button
            size="xl"
            color="green"
            leftSection={<IconLogin />}
            loading={punch.busy}
            onClick={() => void doPunch('in')}
          >
            Punch in
          </Button>
          <Button
            size="xl"
            color="orange"
            leftSection={<IconLogout />}
            loading={punch.busy}
            onClick={() => void doPunch('out')}
          >
            Punch out
          </Button>
        </Group>
        <ActionError error={punch.error} />
        <Card withBorder padding="sm">
          <Title order={2} fz="h4" mb="xs">
            Today, {fmtDate(day)}
          </Title>
          <QueryState q={q}>
            {(a) => (
              <Stack gap={4}>
                {a.days.map((d) => (
                  <Group key={d.id} justify="space-between">
                    <Text fz="sm">
                      In {fmtTime(d.firstIn)} · out {fmtTime(d.lastOut)} · {Math.floor(d.workedMinutes / 60)}h{' '}
                      {d.workedMinutes % 60}m
                    </Text>
                    <StatusBadge status={d.status} />
                  </Group>
                ))}
                {a.punches.length === 0 ? (
                  <Text fz="sm" c="dimmed">
                    No punches today.
                  </Text>
                ) : (
                  a.punches.map((p) => (
                    <Text key={p.id} fz="sm">
                      {p.direction === 'in' ? 'In' : 'Out'} at {fmtTime(p.punchedAt)} ({p.method})
                    </Text>
                  ))
                )}
              </Stack>
            )}
          </QueryState>
        </Card>
      </Stack>
    </>
  );
}
