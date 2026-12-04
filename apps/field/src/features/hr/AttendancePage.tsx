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

/** Best-effort location for the punch; never blocks it (the API treats geo as optional). */
function position(timeoutMs = 4000): Promise<{ geoLat: number; geoLng: number } | null> {
  const geo = globalThis.navigator?.geolocation;
  if (!geo) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs + 500);
    geo.getCurrentPosition(
      (p) => {
        clearTimeout(timer);
        resolve({
          geoLat: Math.round(p.coords.latitude * 1e6) / 1e6,
          geoLng: Math.round(p.coords.longitude * 1e6) / 1e6,
        });
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 60_000 },
    );
  });
}

/** Attendance punch in and out (spec §8.2 Field `me/punch`, OD-43 method `app`). */
export function AttendancePage() {
  const api = useApi();
  const qc = useQueryClient();
  const day = today();
  const q = useQuery({ queryKey: ['me', 'attendance', day], queryFn: () => api.me.attendance(day, day) });
  // The body (with its location) is fixed when the user taps, so a retry sends the same body with the same key.
  const punch = useIdempotentAction((key: string, body: PunchIn) => api.me.punch(body, key));
  const failed = useRef<PunchIn | null>(null);

  const doPunch = async (direction: 'in' | 'out') => {
    // Retrying the same punch after a failure resends the frozen body; the other direction is a new action.
    let body = failed.current?.direction === direction ? failed.current : null;
    if (!body) {
      if (failed.current) punch.reset();
      const geo = await position();
      body = { direction, ...(geo ?? {}), deviceRef: 'enzi-field-pwa' };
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
      <PageTitle title="Attendance" />
      <Stack>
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
