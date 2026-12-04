import { Button, Code, Select, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { Contract } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  FormDrawer,
  formatDate,
  formatNumber,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';

const CONTRACT_STATUSES = ['draft', 'active', 'expired', 'terminated'];
const PENALTY_BASES = ['none', 'per_day', 'per_week'];

/** Users as owner options when the user can list them; otherwise the owner defaults to the current user. */
function useOwnerOptions() {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['access', 'users'],
    queryFn: () => api.access.users(),
    enabled: can('iam.user.view'),
  });
  return (q.data ?? [])
    .filter((u) => u.status === 'active')
    .map((u) => ({ value: u.id, label: u.displayName }));
}

/** Supplier contracts with penalty terms and expiry (spec §4.4). */
export function ContractsPage() {
  const api = useApi();
  const { can, me } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [status, setStatus] = useState<string | null>(null);
  const [expiring, setExpiring] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const filter = { status: status ?? undefined, expiringWithinDays: expiring ?? undefined };
  const q = useQuery({ queryKey: ['src', 'contracts', filter], queryFn: () => api.src.contracts(filter) });
  const suppliers = useQuery({
    queryKey: ['src', 'suppliers', {}],
    queryFn: () => api.src.suppliers(),
    enabled: creating,
  });
  const owners = useOwnerOptions();

  const columns: Column<Contract>[] = [
    {
      key: 'contractNo',
      header: 'Contract',
      render: (r) => <Code>{r.contractNo}</Code>,
      accessor: (r) => r.contractNo,
    },
    { key: 'supplierName', header: 'Supplier', accessor: (r) => r.supplierName ?? r.supplierCode ?? '' },
    {
      key: 'startDate',
      header: 'Start',
      render: (r) => formatDate(r.startDate),
      accessor: (r) => r.startDate,
    },
    { key: 'endDate', header: 'End', render: (r) => formatDate(r.endDate), accessor: (r) => r.endDate },
    {
      key: 'daysToEnd',
      header: 'Days left',
      align: 'right',
      accessor: (r) => (r.status === 'active' ? (r.daysToEnd ?? null) : null),
    },
    {
      key: 'penaltyBasis',
      header: 'Penalty',
      accessor: (r) =>
        r.penaltyBasis === 'none' ? 'None' : `${formatNumber(r.penaltyRatePct)}% ${humanize(r.penaltyBasis)}`,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Contracts"
      description="Supplier contracts: dates, penalty terms and grace days."
      label="Contracts"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/sourcing/contracts/$id', params: { id: r.id } })}
      actions={
        can('src.supplier.manage') && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New contract
          </Button>
        )
      }
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(CONTRACT_STATUSES, humanize)}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Expiring within"
            placeholder="Any time"
            clearable
            data={[
              { value: '30', label: '30 days' },
              { value: '60', label: '60 days' },
              { value: '90', label: '90 days' },
            ]}
            value={expiring}
            onChange={setExpiring}
          />
        </>
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New contract"
        fields={[
          {
            name: 'supplierId',
            label: 'Supplier',
            kind: 'select',
            required: true,
            searchable: true,
            options: (suppliers.data ?? []).map((s) => ({
              value: s.id,
              label: `${s.supplierCode} · ${s.legalName}`,
            })),
          },
          { name: 'contractNo', label: 'Contract number', required: true, uppercase: true },
          { name: 'startDate', label: 'Start date', kind: 'date', required: true },
          { name: 'endDate', label: 'End date', kind: 'date', required: true },
          {
            name: 'ownerUserId',
            label: 'Owner',
            kind: 'select',
            required: true,
            options: owners.length ? owners : me ? [{ value: me.id, label: me.displayName }] : [],
          },
          {
            name: 'penaltyBasis',
            label: 'Penalty basis',
            kind: 'select',
            required: true,
            options: options(PENALTY_BASES, humanize),
          },
          {
            name: 'penaltyRatePct',
            label: 'Penalty rate %',
            kind: 'number',
            min: 0,
            hidden: (v) => v.penaltyBasis === 'none',
            required: true,
          },
          {
            name: 'penaltyCapPct',
            label: 'Penalty cap %',
            kind: 'number',
            min: 0,
            hidden: (v) => v.penaltyBasis === 'none',
          },
          { name: 'graceDays', label: 'Grace days', kind: 'number', min: 0, max: 365 },
          { name: 'qualityClauses', label: 'Quality clauses', kind: 'textarea' },
        ]}
        initialValues={{
          supplierId: null,
          contractNo: '',
          startDate: isoToday(),
          endDate: '',
          ownerUserId: me?.id ?? null,
          penaltyBasis: 'none',
          penaltyRatePct: '',
          penaltyCapPct: '',
          graceDays: 0,
          qualityClauses: '',
        }}
        submitLabel="Create"
        onSubmit={async (v) => {
          const c = await api.src.createContract({
            ...v,
            ...(v.penaltyRatePct !== undefined ? { penaltyRatePct: String(v.penaltyRatePct) } : {}),
            ...(v.penaltyCapPct !== undefined ? { penaltyCapPct: String(v.penaltyCapPct) } : {}),
          });
          notifySuccess(`Contract ${c.contractNo} created as a draft.`);
          await invalidate(['src', 'contracts']);
        }}
      />
    </ListPage>
  );
}

export function ContractDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [editing, setEditing] = useState(false);
  const owners = useOwnerOptions();
  const q = useQuery({ queryKey: ['src', 'contract', id], queryFn: () => api.src.contract(id) });
  const act = useAction((a: 'activate' | 'terminate') => api.src.contractAction(id, a), {
    success: (c) => `Contract ${c.contractNo} is now ${humanize(c.status).toLowerCase()}.`,
    invalidate: [['src']],
  });
  const manage = can('src.supplier.manage');

  return (
    <QueryState query={q}>
      {(c) => {
        const allowed = new Set(c.allowedActions);
        return (
          <Stack>
            <PageHeader
              title={`Contract ${c.contractNo}`}
              description={c.supplierName ?? c.supplierCode}
              actions={
                <>
                  <StatusBadge status={c.status} />
                  {manage && allowed.has('activate') && (
                    <Button size="xs" loading={act.isPending} onClick={() => act.mutate('activate')}>
                      Activate
                    </Button>
                  )}
                  {manage && allowed.has('terminate') && (
                    <Button
                      size="xs"
                      color="red"
                      variant="light"
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Terminate ${c.contractNo}?`,
                            message: 'New POs can no longer reference this contract.',
                            confirmLabel: 'Terminate',
                            danger: true,
                          })
                        )
                          act.mutate('terminate');
                      }}
                    >
                      Terminate
                    </Button>
                  )}
                  {manage && (c.status === 'draft' || c.status === 'active') && (
                    <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                      Edit
                    </Button>
                  )}
                  <BackButton to="/sourcing/contracts" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Start', formatDate(c.startDate)],
                ['End', formatDate(c.endDate)],
                ['Penalty basis', humanize(c.penaltyBasis)],
                ['Penalty rate', c.penaltyRatePct ? `${formatNumber(c.penaltyRatePct)}%` : null],
                ['Penalty cap', c.penaltyCapPct ? `${formatNumber(c.penaltyCapPct)}%` : null],
                ['Grace days', String(c.graceDays)],
                ['Expiry reminder', c.reminderSentAt ? formatDate(c.reminderSentAt) : 'Not sent'],
              ]}
            />
            <Section title="Quality clauses">
              <Text fz="sm" style={{ whiteSpace: 'pre-wrap' }}>
                {c.qualityClauses || '–'}
              </Text>
            </Section>
            <FormDrawer
              opened={editing}
              onClose={() => setEditing(false)}
              title={`Edit ${c.contractNo}`}
              fields={[
                { name: 'endDate', label: 'End date', kind: 'date', required: true },
                ...(owners.length
                  ? [{ name: 'ownerUserId', label: 'Owner', kind: 'select' as const, options: owners }]
                  : []),
                {
                  name: 'penaltyBasis',
                  label: 'Penalty basis',
                  kind: 'select',
                  required: true,
                  options: options(PENALTY_BASES, humanize),
                },
                {
                  name: 'penaltyRatePct',
                  label: 'Penalty rate %',
                  kind: 'number',
                  min: 0,
                  hidden: (v) => v.penaltyBasis === 'none',
                },
                {
                  name: 'penaltyCapPct',
                  label: 'Penalty cap %',
                  kind: 'number',
                  min: 0,
                  hidden: (v) => v.penaltyBasis === 'none',
                },
                { name: 'graceDays', label: 'Grace days', kind: 'number', min: 0, max: 365 },
                { name: 'qualityClauses', label: 'Quality clauses', kind: 'textarea' },
              ]}
              initialValues={{
                endDate: c.endDate,
                ownerUserId: c.ownerUserId,
                penaltyBasis: c.penaltyBasis,
                penaltyRatePct: c.penaltyRatePct ?? '',
                penaltyCapPct: c.penaltyCapPct ?? '',
                graceDays: c.graceDays,
                qualityClauses: c.qualityClauses ?? '',
              }}
              onSubmit={async (v) => {
                await api.src.updateContract(
                  c.id,
                  {
                    ...v,
                    ...(v.penaltyRatePct !== undefined ? { penaltyRatePct: String(v.penaltyRatePct) } : {}),
                    ...(v.penaltyCapPct !== undefined ? { penaltyCapPct: String(v.penaltyCapPct) } : {}),
                  },
                  c.rowVersion,
                );
                notifySuccess('Contract saved.');
                await invalidate(['src']);
              }}
            />
          </Stack>
        );
      }}
    </QueryState>
  );
}
