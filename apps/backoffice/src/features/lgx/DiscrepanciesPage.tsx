import { Button, Code, Drawer, Group, Select, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  formatDateTime,
  formatMoney,
  FormDrawer,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  QueryState,
  StatusBadge,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type Discrepancy, type DiscrepancyDetail, useLgxApi } from './api.js';

type Act = 'claim' | 'settle' | 'write_off' | 'supplier_credit';

/** Shipment discrepancies (short, damaged, excess) with carrier claims and resolutions (spec §4.7 (c)). */
export function DiscrepanciesPage() {
  const api = useLgxApi();
  const [status, setStatus] = useState<string | null>('active');
  const [openId, setOpenId] = useState<string | null>(null);
  const filter = { status: status ?? undefined };
  const q = useQuery({
    queryKey: ['lgx', 'discrepancies', filter],
    queryFn: () => api.discrepancies(filter),
  });

  const columns: Column<Discrepancy>[] = [
    {
      key: 'shipmentNo',
      header: 'Shipment',
      render: (r) => <Code>{r.shipmentNo}</Code>,
      accessor: (r) => r.shipmentNo ?? '',
    },
    {
      key: 'discrepancyType',
      header: 'Type',
      render: (r) => humanize(r.discrepancyType),
      accessor: (r) => r.discrepancyType,
    },
    { key: 'qty', header: 'Qty', align: 'right' },
    { key: 'carrierClaimNo', header: 'Claim no.', accessor: (r) => r.carrierClaimNo ?? '' },
    {
      key: 'claimAmount',
      header: 'Claimed',
      align: 'right',
      render: (r) => formatMoney(r.claimAmount, r.claimCurrency ?? 'INR'),
      accessor: (r) => Number(r.claimAmount ?? 0),
    },
    { key: 'createdAt', header: 'Raised', render: (r) => formatDateTime(r.createdAt) },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Shipment discrepancies"
      description="Each discrepancy closes only with a settled claim, a write-off or a supplier credit."
      label="Discrepancies"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setOpenId(r.id)}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={['active', 'open', 'claimed', 'settled', 'written_off', 'supplier_credit'].map((s) => ({
            value: s,
            label: s === 'active' ? 'Open or claimed' : humanize(s),
          }))}
          value={status}
          onChange={setStatus}
        />
      }
    >
      <Drawer
        opened={openId !== null}
        onClose={() => setOpenId(null)}
        title="Discrepancy"
        position="right"
        size="md"
      >
        {openId && <DiscrepancyPanel id={openId} />}
      </Drawer>
    </ListPage>
  );
}

function DiscrepancyPanel({ id }: { id: string }) {
  const api = useLgxApi();
  const q = useQuery({ queryKey: ['lgx', 'discrepancy', id], queryFn: () => api.discrepancy(id) });
  return <QueryState query={q}>{(d) => <DiscrepancyView d={d} />}</QueryState>;
}

function DiscrepancyView({ d }: { d: DiscrepancyDetail }) {
  const api = useLgxApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [act, setAct] = useState<Act | null>(null);
  const allowed = new Set(d.allowedActions);
  const manage = can('lgx.discrepancy.manage');
  const show = (a: Act) => allowed.has(a) && (a === 'write_off' ? can('lgx.discrepancy.write_off') : manage);
  const done = async (msg: string) => {
    notifySuccess(msg);
    await invalidate(['lgx']);
  };

  return (
    <Stack gap="sm">
      <Group gap="xs">
        <StatusBadge status={d.status} />
        <Text fz="sm">
          {humanize(d.discrepancyType)} · {d.qty} unit(s)
        </Text>
      </Group>
      <InfoGrid
        cols={2}
        items={[
          ['Carrier claim', d.carrierClaimNo],
          ['Claimed', d.claimAmount ? formatMoney(d.claimAmount, d.claimCurrency ?? 'INR') : null],
          ['Settled', d.settledAmount ? formatMoney(d.settledAmount, d.claimCurrency ?? 'INR') : null],
          ['Resolved', formatDateTime(d.resolvedAt)],
        ]}
      />
      {d.note && <Text fz="sm">Note: {d.note}</Text>}
      {d.resolutionNote && <Text fz="sm">Resolution: {d.resolutionNote}</Text>}
      <Link to="/logistics/shipments/$id" params={{ id: d.shipmentId }}>
        Open shipment
      </Link>
      <Group gap="xs">
        {show('claim') && (
          <Button size="xs" onClick={() => setAct('claim')}>
            Raise carrier claim
          </Button>
        )}
        {show('settle') && (
          <Button size="xs" onClick={() => setAct('settle')}>
            Settle claim
          </Button>
        )}
        {show('supplier_credit') && (
          <Button size="xs" variant="light" onClick={() => setAct('supplier_credit')}>
            Supplier credit
          </Button>
        )}
        {show('write_off') && (
          <Button size="xs" color="red" variant="light" onClick={() => setAct('write_off')}>
            Write off
          </Button>
        )}
      </Group>
      <FormDrawer
        opened={act === 'claim'}
        onClose={() => setAct(null)}
        title="Carrier claim"
        fields={[
          { name: 'carrierClaimNo', label: 'Claim number', required: true },
          { name: 'claimAmount', label: 'Claim amount', required: true },
          { name: 'claimCurrency', label: 'Currency', required: true, uppercase: true },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ carrierClaimNo: '', claimAmount: '', claimCurrency: 'INR', note: '' }}
        submitLabel="Raise claim"
        onSubmit={async (v) => {
          await api.claim(d.id, v);
          await done('Carrier claim recorded.');
        }}
      />
      <FormDrawer
        opened={act === 'settle'}
        onClose={() => setAct(null)}
        title="Settle claim"
        fields={[
          { name: 'settledAmount', label: 'Settled amount', required: true },
          { name: 'note', label: 'Resolution note', kind: 'textarea', required: true },
        ]}
        initialValues={{ settledAmount: '', note: '' }}
        submitLabel="Settle"
        onSubmit={async (v) => {
          await api.settle(d.id, v);
          await done('Claim settled.');
        }}
      />
      <FormDrawer
        opened={act === 'write_off' || act === 'supplier_credit'}
        onClose={() => setAct(null)}
        title={act === 'write_off' ? 'Write off discrepancy' : 'Resolve by supplier credit'}
        fields={[{ name: 'note', label: 'Resolution note', kind: 'textarea', required: true }]}
        initialValues={{ note: '' }}
        submitLabel={act === 'write_off' ? 'Write off' : 'Record supplier credit'}
        onSubmit={async (v) => {
          if (act === 'write_off') await api.writeOff(d.id, String(v.note));
          else await api.supplierCredit(d.id, String(v.note));
          await done('Discrepancy resolved.');
        }}
      />
    </Stack>
  );
}
