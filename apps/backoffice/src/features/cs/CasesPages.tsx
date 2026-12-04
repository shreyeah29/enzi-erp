import { Badge, Button, Code, Group, Select, Stack, Switch, Text, Timeline } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  FormDrawer,
  formatDateTime,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';
import { type CaseDetail, type CasePriority, type CsCase, useCsApi } from './api.js';

const PRIORITY_COLOR: Record<CasePriority, string> = {
  low: 'gray',
  medium: 'blue',
  high: 'orange',
  urgent: 'red',
};

function PriorityBadge({ priority }: { priority: CasePriority }) {
  return (
    <Badge size="sm" variant="light" radius="sm" color={PRIORITY_COLOR[priority]}>
      {humanize(priority)}
    </Badge>
  );
}

const CASE_TYPES = ['delivery_complaint', 'negative_review', 'order_query', 'return_query', 'other'];

export function CasesPage() {
  const cs = useCsApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>('active');
  const [caseType, setCaseType] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [breached, setBreached] = useState(false);
  const filter = {
    status: status ?? undefined,
    caseType: caseType ?? undefined,
    mine: mine || undefined,
    breached: breached || undefined,
  };
  const q = useQuery({ queryKey: ['cs', 'cases', filter], queryFn: () => cs.cases(filter) });
  const columns: Column<CsCase>[] = [
    { key: 'caseNo', header: 'Case', render: (r) => <Code>{r.caseNo}</Code>, accessor: (r) => r.caseNo },
    { key: 'priority', header: 'Priority', render: (r) => <PriorityBadge priority={r.priority} /> },
    { key: 'subject', header: 'Subject' },
    { key: 'caseType', header: 'Type', render: (r) => humanize(r.caseType), accessor: (r) => r.caseType },
    { key: 'source', header: 'Source', render: (r) => humanize(r.source) },
    { key: 'assigneeName', header: 'Assignee', accessor: (r) => r.assigneeName ?? 'Unassigned' },
    {
      key: 'slaDueAt',
      header: 'SLA due',
      render: (r) => (
        <Text fz="sm" c={r.overdue ? 'red' : undefined}>
          {formatDateTime(r.slaDueAt)}
        </Text>
      ),
      accessor: (r) => r.slaDueAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Customer service cases"
      description="Complaints, queries and negative reviews with SLA (spec §4.15)."
      label="Cases"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/customers/cases/$id', params: { id: r.id } })}
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(['active', 'open', 'in_progress', 'resolved', 'closed'], humanize)}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Type"
            placeholder="Any"
            clearable
            data={options(CASE_TYPES, humanize)}
            value={caseType}
            onChange={setCaseType}
          />
          <Switch size="xs" label="Mine" checked={mine} onChange={(e) => setMine(e.currentTarget.checked)} />
          <Switch
            size="xs"
            label="SLA breached"
            checked={breached}
            onChange={(e) => setBreached(e.currentTarget.checked)}
          />
        </>
      }
    />
  );
}

export function CaseDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const cs = useCsApi();
  const q = useQuery({ queryKey: ['cs', 'case', id], queryFn: () => cs.case(id) });
  return <QueryState query={q}>{(c) => <CaseView c={c} />}</QueryState>;
}

type Drawer = 'note' | 'reply' | 'resolve' | 'close' | 'reopen' | null;

function CaseView({ c }: { c: CaseDetail }) {
  const cs = useCsApi();
  const { can, me } = useAuth();
  const invalidate = useInvalidate();
  const [drawer, setDrawer] = useState<Drawer>(null);
  const allowed = new Set(c.allowedActions);
  const active = c.status === 'open' || c.status === 'in_progress';
  const work = can('cs.case.work');
  const assign = useAction(() => cs.assign(c.id, { userId: me?.id }), {
    success: 'Case assigned to you.',
    invalidate: [['cs']],
  });
  const done = async (msg: string) => {
    notifySuccess(msg);
    await invalidate(['cs']);
  };
  return (
    <Stack>
      <PageHeader
        title={`Case ${c.caseNo}`}
        description={c.subject}
        actions={
          <>
            <PriorityBadge priority={c.priority} />
            <StatusBadge status={c.status} />
            {active && work && me && c.assignedTo !== me.id && (
              <Button
                size="xs"
                variant="light"
                loading={assign.isPending}
                onClick={() => assign.mutate(undefined)}
              >
                Assign to me
              </Button>
            )}
            {active && work && (
              <>
                <Button size="xs" variant="light" onClick={() => setDrawer('note')}>
                  Add note
                </Button>
                {c.customerId && (
                  <Button size="xs" variant="light" onClick={() => setDrawer('reply')}>
                    Reply to customer
                  </Button>
                )}
              </>
            )}
            {allowed.has('resolve') && work && (
              <Button size="xs" onClick={() => setDrawer('resolve')}>
                Resolve
              </Button>
            )}
            {allowed.has('close') && can('cs.case.close') && (
              <Button size="xs" variant="light" color="gray" onClick={() => setDrawer('close')}>
                Close
              </Button>
            )}
            {allowed.has('reopen') && can('cs.case.close') && (
              <Button size="xs" variant="light" onClick={() => setDrawer('reopen')}>
                Reopen
              </Button>
            )}
            <BackButton to="/customers/cases" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Type', humanize(c.caseType)],
          ['Category', c.categoryName],
          ['Source', humanize(c.source)],
          ['Assignee', c.assigneeName ?? (c.assignedTo ? 'Assigned' : 'Unassigned')],
          [
            'SLA due',
            <Text key="sla" fz="sm" fw={600} c={c.overdue ? 'red' : undefined}>
              {formatDateTime(c.slaDueAt)}
              {c.overdue ? ' (overdue)' : ''}
            </Text>,
          ],
          ['First response', formatDateTime(c.firstResponseAt)],
          [
            'Customer',
            c.customer ? (
              <Link to="/customers/list/$id" params={{ id: c.customer.id }}>
                {c.customer.customerNo} · {c.customer.phone}
              </Link>
            ) : null,
          ],
          ['Related', c.relatedType ? `${humanize(c.relatedType)} ${c.relatedId?.slice(0, 8) ?? ''}` : null],
        ]}
      />
      {c.rating !== null && (
        <Text fz="sm">
          Review: {c.rating}/5 on {c.reviewSource}
        </Text>
      )}
      {c.description && (
        <Section title="Description">
          <Text fz="sm" style={{ whiteSpace: 'pre-wrap' }}>
            {c.description}
          </Text>
        </Section>
      )}
      {c.resolutionNote && (
        <Section title="Resolution">
          <Text fz="sm">{c.resolutionNote}</Text>
        </Section>
      )}
      <Section title="History">
        {c.notes.length === 0 ? (
          <Text fz="sm" c="dimmed">
            No notes yet.
          </Text>
        ) : (
          <Timeline bulletSize={14} lineWidth={2}>
            {c.notes.map((n) => (
              <Timeline.Item
                key={n.id}
                title={
                  <Group gap="xs">
                    <Text fz="sm" fw={600}>
                      {humanize(n.kind)}
                      {n.channel ? ` · ${humanize(n.channel)}` : ''}
                    </Text>
                    {n.messageStatus && <StatusBadge status={n.messageStatus} />}
                  </Group>
                }
              >
                <Text fz="sm" style={{ whiteSpace: 'pre-wrap' }}>
                  {n.note}
                </Text>
                <Text fz="xs" c="dimmed">
                  {n.authorName ?? 'System'} · {formatDateTime(n.createdAt)}
                </Text>
              </Timeline.Item>
            ))}
          </Timeline>
        )}
      </Section>
      <FormDrawer
        opened={drawer === 'note'}
        onClose={() => setDrawer(null)}
        title="Add note"
        fields={[
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            required: true,
            options: [
              { value: 'internal', label: 'Internal note' },
              { value: 'inbound', label: 'Customer message received (copied in)' },
            ],
          },
          {
            name: 'channel',
            label: 'Received via',
            kind: 'select',
            options: options(['phone', 'email', 'whatsapp', 'sms'], humanize),
            hidden: (v) => v.kind !== 'inbound',
          },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ kind: 'internal', channel: '', note: '' }}
        submitLabel="Add note"
        onSubmit={async (v) => {
          await cs.note(c.id, v);
          await done('Note added.');
        }}
      />
      <FormDrawer
        opened={drawer === 'reply'}
        onClose={() => setDrawer(null)}
        title="Reply to customer"
        fields={[
          {
            name: 'channel',
            label: 'Channel',
            kind: 'select',
            options: options(['whatsapp', 'email'], humanize),
            description: 'Leave empty to use the customer’s preferred channel.',
          },
          { name: 'message', label: 'Message', kind: 'textarea', required: true },
        ]}
        initialValues={{ channel: '', message: '' }}
        submitLabel="Send reply"
        onSubmit={async (v) => {
          await cs.reply(c.id, v);
          await done('Reply sent.');
        }}
      />
      <FormDrawer
        opened={drawer === 'resolve'}
        onClose={() => setDrawer(null)}
        title={`Resolve ${c.caseNo}`}
        fields={[{ name: 'resolutionNote', label: 'Resolution note', kind: 'textarea', required: true }]}
        initialValues={{ resolutionNote: '' }}
        submitLabel="Resolve"
        onSubmit={async (v) => {
          await cs.resolve(c.id, String(v.resolutionNote));
          await done(`${c.caseNo} resolved.`);
        }}
      />
      <FormDrawer
        opened={drawer === 'close'}
        onClose={() => setDrawer(null)}
        title={`Close ${c.caseNo}`}
        fields={[
          {
            name: 'resolutionNote',
            label: 'Resolution note',
            kind: 'textarea',
            required: c.status !== 'resolved',
          },
        ]}
        initialValues={{ resolutionNote: '' }}
        submitLabel="Close case"
        onSubmit={async (v) => {
          await cs.close(c.id, v.resolutionNote ? String(v.resolutionNote) : undefined);
          await done(`${c.caseNo} closed.`);
        }}
      />
      <FormDrawer
        opened={drawer === 'reopen'}
        onClose={() => setDrawer(null)}
        title={`Reopen ${c.caseNo}`}
        fields={[{ name: 'note', label: 'Note', kind: 'textarea', required: true }]}
        initialValues={{ note: '' }}
        submitLabel="Reopen"
        onSubmit={async (v) => {
          await cs.reopen(c.id, String(v.note));
          await done(`${c.caseNo} reopened.`);
        }}
      />
    </Stack>
  );
}
