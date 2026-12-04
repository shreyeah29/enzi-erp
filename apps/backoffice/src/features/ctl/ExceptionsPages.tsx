import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  Textarea,
  Timeline,
} from '@mantine/core';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { ExceptionItem, Severity } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  describeError,
  FormDrawer,
  formatDateTime,
  humanize,
  ListPage,
  notifySuccess,
  PageHeader,
  StatusBadge,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';

const SEVERITY_COLOR: Record<Severity, string> = {
  low: 'gray',
  medium: 'blue',
  high: 'orange',
  critical: 'red',
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  return (
    <Badge size="sm" variant="light" color={SEVERITY_COLOR[severity]} radius="sm">
      {humanize(severity)}
    </Badge>
  );
}

/** "3 h left" / "5 h overdue" from a deadline. */
export function deadlineText(deadlineAt: string, now = Date.now()): string {
  const ms = new Date(deadlineAt).getTime() - now;
  const h = Math.round(Math.abs(ms) / 3_600_000);
  const span = h >= 48 ? `${Math.round(h / 24)} d` : `${h} h`;
  return ms >= 0 ? `${span} left` : `${span} overdue`;
}

/** Exception register (UI-02): owner, deadline countdown, type and source; acknowledge, reassign, resolve. */
export function ExceptionsPage() {
  const api = useApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState('active');
  const [mine, setMine] = useState(false);
  const [overdue, setOverdue] = useState(false);
  const filter = { status, mine: mine || undefined, overdue: overdue || undefined };
  const q = useQuery({ queryKey: ['ctl', 'exceptions', filter], queryFn: () => api.ctl.exceptions(filter) });

  const columns: Column<ExceptionItem>[] = [
    {
      key: 'exceptionNo',
      header: 'No.',
      render: (r) => <Code>{r.exceptionNo}</Code>,
      accessor: (r) => r.exceptionNo,
    },
    { key: 'severity', header: 'Severity', render: (r) => <SeverityBadge severity={r.severity} /> },
    { key: 'title', header: 'Title' },
    {
      key: 'exceptionType',
      header: 'Type',
      render: (r) => humanize(r.exceptionType),
      accessor: (r) => r.exceptionType,
    },
    { key: 'ownerName', header: 'Owner', accessor: (r) => r.ownerName ?? '' },
    {
      key: 'deadlineAt',
      header: 'Deadline',
      accessor: (r) => r.deadlineAt,
      render: (r) =>
        r.status === 'open' || r.status === 'acknowledged' ? (
          <Text fz="sm" c={r.overdue ? 'red' : undefined} fw={r.overdue ? 600 : undefined}>
            {deadlineText(r.deadlineAt)}
          </Text>
        ) : (
          formatDateTime(r.deadlineAt)
        ),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Exceptions"
      description="Everything that needs attention, with an owner and a deadline."
      label="Exceptions"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/control-tower/exceptions/$id', params: { id: r.id } })}
      emptyText="No exceptions match this filter."
      filters={
        <>
          <SegmentedControl
            size="xs"
            value={status}
            onChange={setStatus}
            data={[
              { value: 'active', label: 'Active' },
              { value: 'open', label: 'Open' },
              { value: 'acknowledged', label: 'Acknowledged' },
              { value: 'resolved', label: 'Resolved' },
              { value: 'closed', label: 'Closed' },
            ]}
          />
          <Switch
            size="xs"
            label="Mine only"
            checked={mine}
            onChange={(e) => setMine(e.currentTarget.checked)}
          />
          <Switch
            size="xs"
            label="Overdue only"
            checked={overdue}
            onChange={(e) => setOverdue(e.currentTarget.checked)}
          />
        </>
      }
    />
  );
}

export function ExceptionDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { me, can } = useAuth();
  const invalidate = useInvalidate();
  const [note, setNote] = useState('');
  const [resolving, setResolving] = useState(false);
  const [reassigning, setReassigning] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['ctl', 'exception', id], queryFn: () => api.ctl.exception(id) });
  const reasons = useQuery({
    queryKey: ['org', 'reason-codes', 'exception_resolution'],
    queryFn: () => api.org.reasonCodes('exception_resolution'),
    enabled: can('org.location.view'),
  });
  const users = useQuery({
    queryKey: ['access', 'users'],
    queryFn: () => api.access.users(),
    enabled: reassigning && can('iam.user.view'),
  });
  const done = () => invalidate(['ctl']);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => notifySuccess('Exception updated.'),
    onSettled: done,
  });

  if (q.isPending) return <Loader aria-label="Loading" />;
  if (q.isError) {
    const d = describeError(q.error);
    return (
      <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
        {d.message}
      </Alert>
    );
  }
  const e = q.data;
  const active = e.status === 'open' || e.status === 'acknowledged';
  const isOwner = me?.id === e.ownerUserId;

  const withNote = (fn: (n: string) => Promise<unknown>) => {
    setNoteError(null);
    if (!note.trim()) {
      setNoteError('Write a note first.');
      return;
    }
    run.mutate(() => fn(note.trim()), { onSuccess: () => setNote('') });
  };

  return (
    <Stack>
      <PageHeader
        title={`${e.exceptionNo} · ${e.title}`}
        description={`${humanize(e.exceptionType)} · source ${e.sourceType}`}
        actions={
          <>
            <SeverityBadge severity={e.severity} />
            <StatusBadge status={e.status} />
            {e.status === 'open' && isOwner && (
              <Button size="xs" onClick={() => run.mutate(() => api.ctl.acknowledge(e.id))}>
                Acknowledge
              </Button>
            )}
            {active && (
              <Button size="xs" color="green" onClick={() => setResolving(true)}>
                Resolve
              </Button>
            )}
            {active && can('ctl.exception.reassign') && (
              <Button size="xs" variant="light" onClick={() => setReassigning(true)}>
                Reassign
              </Button>
            )}
            {e.status === 'resolved' && can('ctl.exception.close') && (
              <Button size="xs" variant="light" onClick={() => run.mutate(() => api.ctl.close(e.id))}>
                Close
              </Button>
            )}
            <Button size="xs" variant="subtle" component={Link} to="/control-tower/exceptions">
              Back
            </Button>
          </>
        }
      />
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Stack>
          <Card withBorder padding="sm">
            <Table fz="sm" verticalSpacing={2}>
              <Table.Tbody>
                <Table.Tr>
                  <Table.Th>Owner</Table.Th>
                  <Table.Td>{e.ownerName ?? e.ownerUserId}</Table.Td>
                </Table.Tr>
                <Table.Tr>
                  <Table.Th>Deadline</Table.Th>
                  <Table.Td>
                    {formatDateTime(e.deadlineAt)}
                    {active ? ` (${deadlineText(e.deadlineAt)})` : ''}
                  </Table.Td>
                </Table.Tr>
                <Table.Tr>
                  <Table.Th>Source</Table.Th>
                  <Table.Td>
                    {e.sourceType} <Code>{e.sourceId}</Code>
                  </Table.Td>
                </Table.Tr>
                {e.escalatedAt && (
                  <Table.Tr>
                    <Table.Th>Escalated</Table.Th>
                    <Table.Td>{formatDateTime(e.escalatedAt)}</Table.Td>
                  </Table.Tr>
                )}
                {e.resolutionNote && (
                  <Table.Tr>
                    <Table.Th>Resolution</Table.Th>
                    <Table.Td>{e.resolutionNote}</Table.Td>
                  </Table.Tr>
                )}
              </Table.Tbody>
            </Table>
            {Object.keys(e.data ?? {}).length > 0 && (
              <Code block mt="xs">
                {JSON.stringify(e.data, null, 2)}
              </Code>
            )}
          </Card>
          <Card withBorder padding="sm">
            <Stack gap="xs">
              <Textarea
                label="Note"
                autosize
                minRows={2}
                value={note}
                onChange={(ev) => setNote(ev.currentTarget.value)}
                error={noteError}
              />
              <Group justify="flex-end">
                {(e.status === 'resolved' || e.status === 'closed') && can('ctl.exception.close') && (
                  <Button size="xs" variant="light" onClick={() => withNote((n) => api.ctl.reopen(e.id, n))}>
                    Reopen with note
                  </Button>
                )}
                <Button size="xs" variant="default" onClick={() => withNote((n) => api.ctl.comment(e.id, n))}>
                  Add comment
                </Button>
              </Group>
            </Stack>
          </Card>
        </Stack>
        <Card withBorder padding="sm">
          <Text fw={600} mb="xs">
            History
          </Text>
          <Timeline bulletSize={12} lineWidth={2}>
            {e.events.map((ev) => (
              <Timeline.Item key={ev.id} title={humanize(ev.event)}>
                <Text fz="xs" c="dimmed">
                  {formatDateTime(ev.at)} {ev.byName ? `· ${ev.byName}` : ''}
                </Text>
                {typeof ev.data?.note === 'string' && <Text fz="sm">{ev.data.note}</Text>}
              </Timeline.Item>
            ))}
          </Timeline>
        </Card>
      </SimpleGrid>
      <FormDrawer
        opened={resolving}
        onClose={() => setResolving(false)}
        title={`Resolve ${e.exceptionNo}`}
        intro="Every resolution needs a reason and a note (spec UI-02)."
        fields={[
          reasons.data
            ? {
                name: 'reasonCode',
                label: 'Reason',
                kind: 'select',
                required: true,
                options: reasons.data.map((r) => ({ value: r.code, label: `${r.code} · ${r.description}` })),
              }
            : { name: 'reasonCode', label: 'Reason code', required: true, uppercase: true },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ reasonCode: '', note: '' }}
        submitLabel="Resolve"
        onSubmit={async (v) => {
          await api.ctl.resolve(e.id, { reasonCode: String(v.reasonCode), note: String(v.note) });
          notifySuccess(`${e.exceptionNo} resolved.`);
          await done();
        }}
      />
      <FormDrawer
        opened={reassigning}
        onClose={() => setReassigning(false)}
        title={`Reassign ${e.exceptionNo}`}
        intro="Change the owner, the deadline or both."
        fields={[
          users.data
            ? {
                name: 'ownerUserId',
                label: 'New owner',
                kind: 'select',
                searchable: true,
                options: users.data
                  .filter((u) => u.status === 'active')
                  .map((u) => ({ value: u.id, label: `${u.displayName} (${u.email})` })),
              }
            : { name: 'ownerUserId', label: 'New owner (user id)' },
          { name: 'deadlineAt', label: 'New deadline', kind: 'date' },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ ownerUserId: '', deadlineAt: '', note: '' }}
        submitLabel="Reassign"
        onSubmit={async (v) => {
          if (!v.ownerUserId && !v.deadlineAt) throw new Error('Choose a new owner or a new deadline.');
          const body = {
            ...v,
            ...(v.deadlineAt
              ? { deadlineAt: new Date(`${String(v.deadlineAt)}T18:00:00+05:30`).toISOString() }
              : {}),
          };
          await api.ctl.reassign(e.id, body);
          notifySuccess(`${e.exceptionNo} reassigned.`);
          await done();
        }}
      />
    </Stack>
  );
}
