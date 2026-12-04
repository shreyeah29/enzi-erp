import { Badge, Button, Code, Select, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  FormDrawer,
  formatDate,
  formatDateTime,
  formatNumber,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';
import {
  type Adjustment,
  type LedgerEntry,
  type Membership,
  type MembershipDetail,
  useCrmApi,
} from './api.js';

const ledgerColumns: Column<LedgerEntry>[] = [
  {
    key: 'createdAt',
    header: 'When',
    render: (r) => formatDateTime(r.createdAt),
    accessor: (r) => r.createdAt,
  },
  { key: 'entryType', header: 'Entry', render: (r) => humanize(r.entryType), accessor: (r) => r.entryType },
  {
    key: 'points',
    header: 'Points',
    align: 'right',
    render: (r) => (r.points > 0 ? `+${formatNumber(r.points)}` : formatNumber(r.points)),
    accessor: (r) => r.points,
  },
  {
    key: 'sourceType',
    header: 'Source',
    render: (r) => humanize(r.sourceType),
    accessor: (r) => r.sourceType,
  },
  { key: 'note', header: 'Note' },
];

/** Membership summary on the customer page: tier, balance, expiring points and the ledger. */
export function MembershipPanel({ customerId }: { customerId: string }) {
  const crm = useCrmApi();
  const q = useQuery({ queryKey: ['crm', 'summary', customerId], queryFn: () => crm.summary(customerId) });
  return (
    <QueryState query={q}>
      {(s) =>
        !s.membership ? (
          <Section title="Membership">
            <Text fz="sm" c="dimmed">
              Not a member.
            </Text>
          </Section>
        ) : (
          <Section
            title={`Membership ${s.membership.memberNo}`}
            actions={
              <Link to="/customers/membership/$id" params={{ id: s.membership.id }}>
                Open membership
              </Link>
            }
          >
            <InfoGrid
              items={[
                ['Tier', s.membership.tierName],
                [
                  'Founding member',
                  s.membership.isFoundingMember ? `Yes (#${s.membership.foundingSeq ?? ''})` : 'No',
                ],
                ['Points balance', formatNumber(s.points?.points ?? 0)],
                [
                  'Expiring soon',
                  s.points?.expiringSoon.length
                    ? s.points.expiringSoon.map((e) => `${e.points} on ${formatDate(e.expiresAt)}`).join(', ')
                    : 'None',
                ],
              ]}
            />
            <MembershipLedger membershipId={s.membership.id} />
          </Section>
        )
      }
    </QueryState>
  );
}

function MembershipLedger({ membershipId }: { membershipId: string }) {
  const crm = useCrmApi();
  const q = useQuery({ queryKey: ['crm', 'ledger', membershipId], queryFn: () => crm.ledger(membershipId) });
  return (
    <DataGrid
      label="Points ledger"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={ledgerColumns}
      rowKey={(r) => r.id}
      searchable={false}
      initialSort={{ key: 'createdAt', dir: 'desc' }}
      emptyText="No points movements yet."
    />
  );
}

export function MembershipsPage() {
  const crm = useCrmApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const [tierCode, setTierCode] = useState<string | null>(null);
  const tiers = useQuery({ queryKey: ['crm', 'tiers'], queryFn: () => crm.tiers() });
  const filter = { status: status ?? undefined, tierCode: tierCode ?? undefined };
  const q = useQuery({ queryKey: ['crm', 'memberships', filter], queryFn: () => crm.memberships(filter) });
  const columns: Column<Membership>[] = [
    {
      key: 'memberNo',
      header: 'Member',
      render: (r) => <Code>{r.memberNo}</Code>,
      accessor: (r) => r.memberNo,
    },
    { key: 'customerNo', header: 'Customer', accessor: (r) => r.customerNo ?? '' },
    { key: 'tierCode', header: 'Tier' },
    {
      key: 'isFoundingMember',
      header: 'Founding',
      render: (r) =>
        r.isFoundingMember ? (
          <Badge size="sm" variant="light">
            #{r.foundingSeq}
          </Badge>
        ) : null,
      accessor: (r) => r.foundingSeq ?? 0,
    },
    { key: 'joinChannel', header: 'Joined via', render: (r) => humanize(r.joinChannel) },
    { key: 'joinedAt', header: 'Joined', render: (r) => formatDate(r.joinedAt), accessor: (r) => r.joinedAt },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Memberships"
      description="Loyalty members, tiers and points (spec §4.14)."
      label="Memberships"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/customers/membership/$id', params: { id: r.id } })}
      filters={
        <>
          <Select
            size="xs"
            label="Tier"
            placeholder="Any"
            clearable
            data={(tiers.data ?? []).map((t) => ({ value: t.code, label: t.name }))}
            value={tierCode}
            onChange={setTierCode}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(['active', 'suspended', 'closed'], humanize)}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    />
  );
}

const STATUS_FOR: Record<string, 'active' | 'suspended' | 'closed'> = {
  suspend: 'suspended',
  reactivate: 'active',
  close: 'closed',
};

export function MembershipDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const crm = useCrmApi();
  const q = useQuery({ queryKey: ['crm', 'membership', id], queryFn: () => crm.membership(id) });
  return <QueryState query={q}>{(m) => <MembershipView m={m} />}</QueryState>;
}

function MembershipView({ m }: { m: MembershipDetail }) {
  const crm = useCrmApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [adjusting, setAdjusting] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const tiers = useQuery({ queryKey: ['crm', 'tiers'], queryFn: () => crm.tiers() });
  return (
    <Stack>
      <PageHeader
        title={`Membership ${m.memberNo}`}
        description={`Tier ${m.tierCode}${m.customerNo ? ` · customer ${m.customerNo}` : ''}`}
        actions={
          <>
            <StatusBadge status={m.status} />
            {can('crm.points.adjust') && m.status === 'active' && (
              <Button size="xs" onClick={() => setAdjusting(true)}>
                Adjust points
              </Button>
            )}
            {can('crm.member.modify') &&
              m.allowedActions.map((a) => (
                <Button
                  key={a}
                  size="xs"
                  variant="light"
                  color={a === 'close' ? 'red' : undefined}
                  onClick={() => setChanging(a)}
                >
                  {humanize(a)}
                </Button>
              ))}
            {can('crm.member.modify') && m.status !== 'closed' && (
              <Button size="xs" variant="light" onClick={() => setChanging('tier')}>
                Change tier
              </Button>
            )}
            <Link to="/customers/list/$id" params={{ id: m.customerId }}>
              Customer
            </Link>
            <BackButton to="/customers/membership" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Balance', formatNumber(m.balance.points)],
          ['In live lots', formatNumber(m.balance.lotPoints)],
          ['Points debt', formatNumber(m.balance.debt)],
          ['Joined', `${formatDate(m.joinedAt)} · ${humanize(m.joinChannel)}`],
        ]}
      />
      <Section title="Points lots (FIFO)">
        <DataGrid
          label="Points lots"
          rows={m.lots}
          rowKey={(r) => r.id}
          searchable={false}
          columns={[
            { key: 'origin', header: 'Origin', render: (r) => humanize(r.origin) },
            {
              key: 'earnedAt',
              header: 'Earned',
              render: (r) => formatDate(r.earnedAt),
              accessor: (r) => r.earnedAt,
            },
            {
              key: 'expiresAt',
              header: 'Expires',
              render: (r) => formatDate(r.expiresAt),
              accessor: (r) => r.expiresAt,
            },
            { key: 'pointsEarned', header: 'Earned pts', align: 'right' },
            { key: 'pointsRemaining', header: 'Remaining', align: 'right' },
          ]}
        />
      </Section>
      <Section title="Points ledger">
        <MembershipLedger membershipId={m.id} />
      </Section>
      <FormDrawer
        opened={adjusting}
        onClose={() => setAdjusting(false)}
        title={`Adjust points for ${m.memberNo}`}
        intro={
          <Text fz="sm" c="dimmed">
            Manual adjustments need approval before they post. Use a negative number to deduct.
          </Text>
        }
        fields={[
          { name: 'points', label: 'Points', kind: 'number', required: true },
          { name: 'reasonNote', label: 'Reason', kind: 'textarea', required: true },
        ]}
        initialValues={{ points: '', reasonNote: '' }}
        submitLabel="Request adjustment"
        onSubmit={async (v) => {
          await crm.adjust({ membershipId: m.id, points: Number(v.points), reasonNote: v.reasonNote });
          notifySuccess('Adjustment sent for approval.');
          await invalidate(['crm'], ['approvals']);
        }}
      />
      <FormDrawer
        opened={changing !== null}
        onClose={() => setChanging(null)}
        title={changing === 'tier' ? 'Change tier' : `${humanize(changing)} membership`}
        fields={[
          {
            name: 'tierCode',
            label: 'Tier',
            kind: 'select',
            required: true,
            options: (tiers.data ?? []).map((t) => ({ value: t.code, label: t.name })),
            hidden: () => changing !== 'tier',
          },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ tierCode: m.tierCode, note: '' }}
        submitLabel="Save"
        onSubmit={async (v) => {
          const body =
            changing === 'tier'
              ? { tierCode: v.tierCode, note: v.note }
              : { status: STATUS_FOR[changing ?? ''], note: v.note };
          await crm.patchMembership(m.id, body, m.rowVersion);
          notifySuccess('Membership updated.');
          await invalidate(['crm']);
        }}
      />
    </Stack>
  );
}

/** Manual points adjustments and their approval status (CRM Manager requests, approver decides). */
export function AdjustmentsPage() {
  const crm = useCrmApi();
  const [status, setStatus] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['crm', 'adjustments', status],
    queryFn: () => crm.adjustments(status ?? undefined),
  });
  const columns: Column<Adjustment>[] = [
    {
      key: 'createdAt',
      header: 'Requested',
      render: (r) => formatDateTime(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    {
      key: 'membershipId',
      header: 'Membership',
      render: (r) => (
        <Link to="/customers/membership/$id" params={{ id: r.membershipId }}>
          Open
        </Link>
      ),
      sortable: false,
    },
    {
      key: 'points',
      header: 'Points',
      align: 'right',
      render: (r) => (r.points > 0 ? `+${formatNumber(r.points)}` : formatNumber(r.points)),
      accessor: (r) => r.points,
    },
    { key: 'reasonNote', header: 'Reason' },
    {
      key: 'decidedAt',
      header: 'Decided',
      render: (r) => formatDateTime(r.decidedAt),
      accessor: (r) => r.decidedAt,
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) =>
        r.status === 'requested' && r.approvalRequestId ? (
          <Link to="/approvals/$id" params={{ id: r.approvalRequestId }}>
            <StatusBadge status="pending_approval" label="Requested" />
          </Link>
        ) : (
          <StatusBadge status={r.status} />
        ),
      accessor: (r) => r.status,
    },
  ];
  return (
    <ListPage
      title="Points adjustments"
      description="Manual adjustments; each needs approval (spec §4.14). Request one from a membership."
      label="Points adjustments"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(['requested', 'approved', 'rejected'], humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}
