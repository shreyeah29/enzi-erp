import {
  Alert,
  Button,
  Card,
  Code,
  Group,
  Loader,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Textarea,
  Timeline,
} from '@mantine/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { ApprovalRequest } from '../../api/types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { type Column, ListPage, PageHeader } from '../../components/index.js';
import { describeError, notifySuccess } from '../../components/notify.js';
import { formatDateTime, humanize, shortId } from '../../components/format.js';
import { StatusBadge } from '../../components/StatusBadge.js';

const columns: Column<ApprovalRequest>[] = [
  {
    key: 'policyCode',
    header: 'Policy',
    render: (r) => humanize(r.policyCode),
    accessor: (r) => r.policyCode,
  },
  { key: 'subjectType', header: 'Subject' },
  { key: 'subjectId', header: 'Subject id', render: (r) => <Code>{shortId(r.subjectId)}</Code> },
  { key: 'currentStep', header: 'Step', align: 'right' },
  { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  {
    key: 'stepDueAt',
    header: 'Due',
    render: (r) => formatDateTime(r.stepDueAt),
  },
  { key: 'createdAt', header: 'Raised', render: (r) => formatDateTime(r.createdAt) },
];

function ApprovalList({ which }: { which: 'inbox' | 'mine' }) {
  const api = useApi();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ['approvals', which],
    queryFn: () => (which === 'inbox' ? api.approvals.inbox() : api.approvals.mine()),
  });
  return (
    <ListPage
      title={which === 'inbox' ? 'Approvals inbox' : 'My approval requests'}
      description={
        which === 'inbox'
          ? 'Requests waiting for your decision. Open one to see the values and approve or reject.'
          : 'Requests you raised and their status.'
      }
      label={which === 'inbox' ? 'Approvals inbox' : 'My approval requests'}
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/approvals/$id', params: { id: r.id } })}
      emptyText={which === 'inbox' ? 'Nothing is waiting for you.' : 'You have not raised any requests.'}
    />
  );
}

export const ApprovalsInboxPage = () => <ApprovalList which="inbox" />;
export const MyApprovalsPage = () => <ApprovalList which="mine" />;

function SnapshotTable({ snapshot }: { snapshot: Record<string, unknown> }) {
  const entries = Object.entries(snapshot).filter(([k]) => !k.startsWith('_'));
  if (!entries.length) return <Text c="dimmed">No values recorded.</Text>;
  return (
    <Table fz="sm" withTableBorder verticalSpacing={4} aria-label="Requested values">
      <Table.Tbody>
        {entries.map(([k, v]) => (
          <Table.Tr key={k}>
            <Table.Th w="35%">{humanize(k.replace(/([A-Z])/g, '_$1'))}</Table.Th>
            <Table.Td>
              {v !== null && typeof v === 'object' ? (
                <Code block>{JSON.stringify(v, null, 2)}</Code>
              ) : (
                String(v)
              )}
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** Approve or reject. Reject requires a comment (the API and DB enforce it too). */
export function DecisionPanel({ requestId }: { requestId: string }) {
  const api = useApi();
  const qc = useQueryClient();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: (d: 'approve' | 'reject') => api.approvals.decide(requestId, d, comment.trim() || undefined),
    meta: { handlesErrors: true },
    onSuccess: (res) => {
      notifySuccess(`Request ${humanize(res.status).toLowerCase()}.`, 'Decision recorded');
      setComment('');
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    },
    onError: (e) => {
      const d = describeError(e);
      setError(d.code ? `${d.title} (${d.code})` : d.title);
    },
  });

  const decide = (d: 'approve' | 'reject') => {
    setError(null);
    if (d === 'reject' && !comment.trim()) {
      setError('A comment is required to reject.');
      return;
    }
    m.mutate(d);
  };

  return (
    <Card withBorder padding="sm">
      <Stack gap="xs">
        <Text fw={600}>Your decision</Text>
        <Textarea
          label="Comment"
          description="Required when rejecting."
          autosize
          minRows={2}
          maxLength={2000}
          value={comment}
          onChange={(e) => setComment(e.currentTarget.value)}
        />
        {error && (
          <Alert color="red" role="alert" p="xs">
            {error}
          </Alert>
        )}
        <Group justify="flex-end">
          <Button
            color="red"
            variant="light"
            onClick={() => decide('reject')}
            loading={m.isPending && m.variables === 'reject'}
          >
            Reject
          </Button>
          <Button
            color="green"
            onClick={() => decide('approve')}
            loading={m.isPending && m.variables === 'approve'}
          >
            Approve
          </Button>
        </Group>
      </Stack>
    </Card>
  );
}

export function ApprovalDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const qc = useQueryClient();
  const { me, can } = useAuth();
  const q = useQuery({ queryKey: ['approvals', 'detail', id], queryFn: () => api.approvals.get(id) });
  const cancel = useMutation({
    mutationFn: () => api.approvals.cancel(id),
    onSuccess: () => {
      notifySuccess('Request cancelled.');
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    },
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
  const r = q.data;
  const pending = r.status === 'pending';
  const isRequester = me?.id === r.requestedBy;
  // Maker-checker: the requester never sees decision buttons (spec §11.1); the API enforces it as well.
  const canDecide = pending && !isRequester && can('wf.approval.decide');

  return (
    <Stack>
      <PageHeader
        title={`${humanize(r.policyCode)} request`}
        description={
          <>
            {r.subjectType} <Code>{r.subjectId}</Code>
          </>
        }
        actions={
          <>
            <StatusBadge status={r.status} />
            {pending && isRequester && (
              <Button size="xs" variant="default" loading={cancel.isPending} onClick={() => cancel.mutate()}>
                Cancel request
              </Button>
            )}
            <Button size="xs" variant="subtle" component={Link} to="/approvals">
              Back to inbox
            </Button>
          </>
        }
      />
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Stack>
          <Card withBorder padding="sm">
            <Text fw={600} mb="xs">
              Requested values
            </Text>
            <SnapshotTable snapshot={r.subjectSnapshot ?? {}} />
          </Card>
          <Card withBorder padding="sm">
            <Text fz="sm">
              Step {r.currentStep} · raised {formatDateTime(r.createdAt)}
              {r.stepDueAt ? ` · due ${formatDateTime(r.stepDueAt)}` : ''}
              {r.decidedAt ? ` · decided ${formatDateTime(r.decidedAt)}` : ''}
            </Text>
          </Card>
        </Stack>
        <Stack>
          {canDecide && <DecisionPanel requestId={r.id} />}
          <Card withBorder padding="sm">
            <Text fw={600} mb="xs">
              Decisions
            </Text>
            {r.decisions.length === 0 ? (
              <Text c="dimmed" fz="sm">
                No decisions yet.
              </Text>
            ) : (
              <Timeline bulletSize={14} lineWidth={2}>
                {r.decisions.map((d) => (
                  <Timeline.Item
                    key={d.id}
                    color={d.decision === 'approve' ? 'green' : 'red'}
                    title={`${d.decision === 'approve' ? 'Approved' : 'Rejected'} at step ${d.stepNo}`}
                  >
                    <Text fz="xs" c="dimmed">
                      {formatDateTime(d.decidedAt)} · {shortId(d.decidedBy)} · {d.channel}
                    </Text>
                    {d.comment && <Text fz="sm">{d.comment}</Text>}
                  </Timeline.Item>
                ))}
              </Timeline>
            )}
          </Card>
        </Stack>
      </SimpleGrid>
    </Stack>
  );
}
