import {
  Button,
  Code,
  Drawer,
  Grid,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Tabs,
  Text,
  TextInput,
} from '@mantine/core';
import { IconPlayerPlay, IconRefresh, IconSearch } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { AUDIT_ACTIONS, type AuditEntry, type DeadLetter, type Job } from '../../api/types.js';
import {
  type Column,
  DataGrid,
  formatDateTime,
  humanize,
  ListPage,
  notifySuccess,
  PageHeader,
  shortId,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';

// ---------------------------------------------------------------- audit log

interface AuditFilter {
  subjectType: string;
  subjectId: string;
  actorId: string;
  action: string | null;
  from: string;
  to: string;
  limit: number;
}
const EMPTY: AuditFilter = {
  subjectType: '',
  subjectId: '',
  actorId: '',
  action: null,
  from: '',
  to: '',
  limit: 200,
};

/** `datetime-local` value (local time) to an ISO-8601 UTC timestamp. */
const toIso = (v: string) => (v ? new Date(v).toISOString() : undefined);

export function AuditLogPage() {
  const api = useApi();
  const [draft, setDraft] = useState<AuditFilter>(EMPTY);
  const [filter, setFilter] = useState<AuditFilter>(EMPTY);
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const query = {
    subjectType: filter.subjectType || undefined,
    subjectId: filter.subjectId || undefined,
    actorId: filter.actorId || undefined,
    action: filter.action ?? undefined,
    from: toIso(filter.from),
    to: toIso(filter.to),
    limit: filter.limit,
  };
  const q = useQuery({ queryKey: ['audit', query], queryFn: () => api.audit.search(query) });
  const set = <K extends keyof AuditFilter>(k: K, v: AuditFilter[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const search = (e: FormEvent) => {
    e.preventDefault();
    setFilter(draft);
  };

  const columns: Column<AuditEntry>[] = [
    {
      key: 'occurredAt',
      header: 'When',
      render: (r) => formatDateTime(r.occurredAt),
      accessor: (r) => r.occurredAt,
    },
    { key: 'action', header: 'Action', render: (r) => humanize(r.action), accessor: (r) => r.action },
    { key: 'subjectType', header: 'Subject type' },
    {
      key: 'subjectId',
      header: 'Subject',
      render: (r) => <Code>{shortId(r.subjectId)}</Code>,
      accessor: (r) => r.subjectId,
    },
    { key: 'actorType', header: 'Actor type' },
    {
      key: 'actorId',
      header: 'Actor',
      render: (r) => <Code>{shortId(r.actorId)}</Code>,
      accessor: (r) => r.actorId,
    },
    { key: 'ip', header: 'IP' },
  ];

  return (
    <ListPage
      title="Audit log"
      description="Append-only record of every change, login and sensitive view. Newest first."
      label="Audit log"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={setSelected}
      filters={
        <form onSubmit={search} style={{ width: '100%' }}>
          <Grid gap="xs" align="flex-end">
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <TextInput
                size="xs"
                label="Subject type"
                placeholder="org.location"
                value={draft.subjectType}
                onChange={(e) => set('subjectType', e.currentTarget.value)}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <TextInput
                size="xs"
                label="Subject id"
                placeholder="UUID"
                value={draft.subjectId}
                onChange={(e) => set('subjectId', e.currentTarget.value.trim())}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <TextInput
                size="xs"
                label="Actor id"
                placeholder="UUID"
                value={draft.actorId}
                onChange={(e) => set('actorId', e.currentTarget.value.trim())}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <Select
                size="xs"
                label="Action"
                placeholder="Any"
                clearable
                data={AUDIT_ACTIONS.map((a) => ({ value: a, label: humanize(a) }))}
                value={draft.action}
                onChange={(v) => set('action', v)}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <TextInput
                size="xs"
                type="datetime-local"
                label="From"
                value={draft.from}
                onChange={(e) => set('from', e.currentTarget.value)}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6, md: 3 }}>
              <TextInput
                size="xs"
                type="datetime-local"
                label="To"
                value={draft.to}
                onChange={(e) => set('to', e.currentTarget.value)}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 6, md: 2 }}>
              <NumberInput
                size="xs"
                label="Max rows"
                min={1}
                max={1000}
                value={draft.limit}
                onChange={(v) => set('limit', Number(v) || 200)}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 6, md: 4 }}>
              <Button.Group>
                <Button size="xs" type="submit" leftSection={<IconSearch size={14} />}>
                  Search
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => {
                    setDraft(EMPTY);
                    setFilter(EMPTY);
                  }}
                >
                  Clear
                </Button>
              </Button.Group>
            </Grid.Col>
          </Grid>
        </form>
      }
    >
      <Drawer
        opened={selected !== null}
        onClose={() => setSelected(null)}
        title="Audit entry"
        position="right"
        size="lg"
      >
        {selected && (
          <Stack gap="xs">
            <Text fz="sm">
              {humanize(selected.action)} · {selected.subjectType} · {formatDateTime(selected.occurredAt)}
            </Text>
            <Text fz="xs" c="dimmed">
              Subject {selected.subjectId ?? '–'} · actor {selected.actorType} {selected.actorId ?? ''} ·
              request {selected.requestId ?? '–'}
            </Text>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <div>
                <Text fw={600} fz="sm">
                  Before
                </Text>
                <Code block>{JSON.stringify(selected.before, null, 2) ?? 'null'}</Code>
              </div>
              <div>
                <Text fw={600} fz="sm">
                  After
                </Text>
                <Code block>{JSON.stringify(selected.after, null, 2) ?? 'null'}</Code>
              </div>
            </SimpleGrid>
          </Stack>
        )}
      </Drawer>
    </ListPage>
  );
}

// ---------------------------------------------------------------- integration console

export function IntegrationPage() {
  const api = useApi();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const dead = useQuery({
    queryKey: ['integration', 'dead-letters'],
    queryFn: () => api.integration.deadLetters(),
  });
  const jobs = useQuery({ queryKey: ['integration', 'jobs'], queryFn: () => api.integration.jobs() });
  const replay = useMutation({
    mutationFn: (id: string) => api.integration.replay(id),
    onSuccess: () => notifySuccess('Delivery queued for replay.'),
    onSettled: () => invalidate(['integration', 'dead-letters']),
  });
  const run = useMutation({
    mutationFn: (code: string) => api.integration.runJob(code),
    onSuccess: (_r, code) => notifySuccess(`Job ${code} ran.`),
    onSettled: () => invalidate(['integration', 'jobs']),
  });

  const deadColumns: Column<DeadLetter>[] = [
    {
      key: 'occurredAt',
      header: 'Event time',
      render: (r) => formatDateTime(r.occurredAt),
      accessor: (r) => r.occurredAt,
    },
    { key: 'eventType', header: 'Event' },
    { key: 'aggregateType', header: 'Aggregate' },
    { key: 'aggregateId', header: 'Aggregate id', render: (r) => <Code>{shortId(r.aggregateId)}</Code> },
    { key: 'subscriber', header: 'Subscriber' },
    { key: 'attempts', header: 'Attempts', align: 'right' },
    {
      key: 'lastError',
      header: 'Last error',
      render: (r) => (
        <Text fz="xs" lineClamp={2} maw={360}>
          {r.lastError}
        </Text>
      ),
    },
  ];
  const jobColumns: Column<Job>[] = [
    { key: 'code', header: 'Job', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    {
      key: 'started',
      header: 'Last run',
      render: (r) => formatDateTime(r.lastRun?.started_at),
      accessor: (r) => r.lastRun?.started_at,
    },
    {
      key: 'finished',
      header: 'Finished',
      render: (r) => formatDateTime(r.lastRun?.finished_at),
      accessor: (r) => r.lastRun?.finished_at,
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => <StatusBadge status={r.lastRun?.status ?? null} />,
      accessor: (r) => r.lastRun?.status,
    },
  ];

  return (
    <Stack gap="xs">
      <PageHeader
        title="Integration console"
        description="Failed event deliveries (dead letters) with replay, and scheduled jobs (spec §7.6, §7.9)."
        actions={
          <Button
            size="xs"
            variant="default"
            leftSection={<IconRefresh size={14} />}
            onClick={() => void invalidate(['integration'])}
          >
            Refresh
          </Button>
        }
      />
      <Tabs defaultValue="dead" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="dead">Dead letters{dead.data ? ` (${dead.data.length})` : ''}</Tabs.Tab>
          <Tabs.Tab value="jobs">Jobs</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="dead" pt="xs">
          <DataGrid
            label="Dead letters"
            rows={dead.data}
            loading={dead.isPending}
            error={dead.error}
            columns={deadColumns}
            rowKey={(r) => r.id}
            emptyText="No failed deliveries."
            rowActions={(r) => (
              <Button
                size="compact-xs"
                variant="light"
                loading={replay.isPending && replay.variables === r.id}
                onClick={async () => {
                  const ok = await confirm({
                    title: 'Replay this delivery?',
                    message: `${r.eventType} will be delivered to ${r.subscriber} again. Subscribers are idempotent.`,
                    confirmLabel: 'Replay',
                  });
                  if (ok) replay.mutate(r.id);
                }}
              >
                Replay
              </Button>
            )}
          />
        </Tabs.Panel>
        <Tabs.Panel value="jobs" pt="xs">
          <DataGrid
            label="Jobs"
            rows={jobs.data}
            loading={jobs.isPending}
            error={jobs.error}
            columns={jobColumns}
            rowKey={(r) => r.code}
            rowActions={(r) => (
              <Button
                size="compact-xs"
                variant="light"
                leftSection={<IconPlayerPlay size={12} />}
                loading={run.isPending && run.variables === r.code}
                onClick={async () => {
                  const ok = await confirm({
                    title: `Run ${r.code} now?`,
                    message: 'The job runs immediately, outside its schedule.',
                    confirmLabel: 'Run now',
                  });
                  if (ok) run.mutate(r.code);
                }}
              >
                Run now
              </Button>
            )}
          />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}
