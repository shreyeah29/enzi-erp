import {
  Alert,
  Button,
  Card,
  Code,
  Loader,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
} from '@mantine/core';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { PoLine, PurchaseOrder } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  DataGrid,
  describeError,
  FormDrawer,
  formatDate,
  formatMoney,
  formatNumber,
  humanize,
  ListPage,
  notifyError,
  notifySuccess,
  PageHeader,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { SizeColourMatrix } from '../../components/SizeColourMatrix.js';
import { useInvalidate } from '../org/hooks.js';

/** Statuses in which the price of an approved PO line may still change (po.service AMENDABLE). */
const AMENDABLE = ['approved', 'issued', 'in_production', 'partially_shipped'];

const PO_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'issued',
  'in_production',
  'partially_shipped',
  'shipped',
  'closed',
  'cancelled',
];

export function PurchaseOrdersPage() {
  const api = useApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const [poType, setPoType] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const filter = { status: status ?? undefined, poType: poType ?? undefined, search: search || undefined };
  const q = useQuery({ queryKey: ['src', 'pos', filter], queryFn: () => api.src.purchaseOrders(filter) });

  const columns: Column<PurchaseOrder>[] = [
    { key: 'poNo', header: 'PO', render: (r) => <Code>{r.poNo}</Code>, accessor: (r) => r.poNo },
    { key: 'supplierName', header: 'Supplier', accessor: (r) => r.supplierName ?? r.supplierCode ?? '' },
    { key: 'poType', header: 'Type', render: (r) => humanize(r.poType), accessor: (r) => r.poType },
    { key: 'poDate', header: 'Date', render: (r) => formatDate(r.poDate), accessor: (r) => r.poDate },
    {
      key: 'exFactoryDate',
      header: 'Ex-factory',
      render: (r) => formatDate(r.exFactoryDate),
      accessor: (r) => r.exFactoryDate,
    },
    { key: 'lineCount', header: 'Lines', align: 'right', accessor: (r) => r.lineCount ?? 0 },
    {
      key: 'totalAmount',
      header: 'Total',
      align: 'right',
      render: (r) => formatMoney(r.totalAmount, r.currency),
      accessor: (r) => Number(r.totalAmount),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Purchase orders"
      description="Finished-goods, material and service POs (spec UI-07, UI-08)."
      label="Purchase orders"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/sourcing/purchase-orders/$id', params: { id: r.id } })}
      actions={
        can('src.po.create') && (
          <Button size="xs" component={Link} to="/sourcing/purchase-orders/new">
            New PO
          </Button>
        )
      }
      filters={
        <>
          <TextInput
            size="xs"
            label="PO number"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={PO_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Type"
            placeholder="Any"
            clearable
            data={['finished_goods', 'material', 'service'].map((s) => ({ value: s, label: humanize(s) }))}
            value={poType}
            onChange={setPoType}
          />
        </>
      }
    />
  );
}

/** Finished-goods lines as a colourway × size quantity matrix. */
function PoMatrix({ lines }: { lines: PoLine[] }) {
  const fg = lines.filter((l) => l.styleColourCode && l.sizeCode);
  if (!fg.length) return null;
  const sizes = new Map<string, number>();
  for (const l of fg) sizes.set(l.sizeCode!, l.sizeSort ?? 0);
  const cols = [...sizes.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => ({ key: k, label: k }));
  const rows = [...new Set(fg.map((l) => l.styleColourCode!))].map((k) => ({ key: k, label: k }));
  const qty = new Map(fg.map((l) => [`${l.styleColourCode}|${l.sizeCode}`, Number(l.qtyOrdered)]));
  return (
    <SizeColourMatrix
      label="Order quantities by colour and size"
      rows={rows}
      cols={cols}
      cell={(r, c) => formatNumber(qty.get(`${r}|${c}`) ?? null)}
      rowTotal={(r) =>
        formatNumber(fg.filter((l) => l.styleColourCode === r).reduce((s, l) => s + Number(l.qtyOrdered), 0))
      }
    />
  );
}

export function PurchaseOrderDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [cancelling, setCancelling] = useState(false);
  const [editLine, setEditLine] = useState<PoLine | null>(null);
  const q = useQuery({ queryKey: ['src', 'po', id], queryFn: () => api.src.purchaseOrder(id) });
  const action = useMutation({
    mutationFn: (a: 'submit' | 'issue') => api.src.poAction(id, a),
    onSuccess: (po) => notifySuccess(`PO ${po.poNo} is now ${humanize(po.status).toLowerCase()}.`),
    onSettled: () => invalidate(['src'], ['approvals']),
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
  const po = q.data;
  const allowed = new Set(po.allowedActions);
  // Draft lines are edited directly (src.po.create); after approval only the unit price changes here, which
  // needs src.po.price.change (AC-08). Quantities and dates of approved POs change through an amendment.
  const isDraft = po.status === 'draft';
  const canEditQty = isDraft && can('src.po.create');
  const canEditPrice = (isDraft || AMENDABLE.includes(po.status)) && can('src.po.price.change');
  const lineActions =
    canEditQty || canEditPrice
      ? (l: PoLine) => (
          <>
            <Button size="compact-xs" variant="subtle" onClick={() => setEditLine(l)}>
              Edit
            </Button>
            {canEditQty && (
              <Button
                size="compact-xs"
                variant="subtle"
                color="red"
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Delete line ${l.lineNo}?`,
                      message: 'The line is removed from the draft PO.',
                      confirmLabel: 'Delete',
                      danger: true,
                    })
                  ) {
                    try {
                      await api.src.deletePoLine(po.id, l.id);
                      notifySuccess(`Line ${l.lineNo} deleted.`);
                    } catch (e) {
                      notifyError(e);
                    }
                    await invalidate(['src']);
                  }
                }}
              >
                Delete
              </Button>
            )}
          </>
        )
      : undefined;
  const lineColumns: Column<PoLine>[] = [
    { key: 'lineNo', header: '#', align: 'right' },
    {
      key: 'item',
      header: 'Item',
      accessor: (l) => l.skuCode ?? l.materialCode ?? l.styleColourCode ?? l.description ?? '',
    },
    { key: 'description', header: 'Description', accessor: (l) => l.materialName ?? l.description ?? '' },
    {
      key: 'qtyOrdered',
      header: 'Ordered',
      align: 'right',
      render: (l) => `${formatNumber(l.qtyOrdered)} ${l.uom}`,
    },
    { key: 'qtyShipped', header: 'Shipped', align: 'right', render: (l) => formatNumber(l.qtyShipped) },
    { key: 'qtyOpen', header: 'Open', align: 'right', render: (l) => formatNumber(l.qtyOpen) },
    {
      key: 'unitPrice',
      header: 'Unit price',
      align: 'right',
      render: (l) => formatMoney(l.unitPrice, po.currency),
      accessor: (l) => Number(l.unitPrice),
    },
    { key: 'exFactoryDate', header: 'Ex-factory', render: (l) => formatDate(l.exFactoryDate) },
    { key: 'status', header: 'Status', render: (l) => <StatusBadge status={l.status} /> },
  ];

  return (
    <Stack>
      <PageHeader
        title={`PO ${po.poNo}`}
        description={`${po.supplierName ?? ''} ${humanize(po.poType)} · ${po.currency}`}
        actions={
          <>
            <StatusBadge status={po.status} />
            {allowed.has('submit') && can('src.po.submit') && (
              <Button size="xs" loading={action.isPending} onClick={() => action.mutate('submit')}>
                Submit for approval
              </Button>
            )}
            {allowed.has('issue') && can('src.po.submit') && (
              <Button
                size="xs"
                loading={action.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Issue ${po.poNo}?`,
                      message: 'The PO document is generated and sent to the supplier.',
                      confirmLabel: 'Issue',
                    })
                  )
                    action.mutate('issue');
                }}
              >
                Issue to supplier
              </Button>
            )}
            {allowed.has('cancel') && can('src.po.cancel') && (
              <Button size="xs" color="red" variant="light" onClick={() => setCancelling(true)}>
                Cancel PO
              </Button>
            )}
            <Button size="xs" variant="subtle" component={Link} to="/sourcing/purchase-orders">
              Back
            </Button>
          </>
        }
      />
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        {(
          [
            ['PO date', formatDate(po.poDate)],
            ['Ex-factory', formatDate(po.exFactoryDate)],
            ['Incoterm', po.incoterm ?? '–'],
            ['Total', formatMoney(po.totalAmount, po.currency)],
          ] as const
        ).map(([k, v]) => (
          <Card key={k} withBorder padding="xs">
            <Text fz="xs" c="dimmed">
              {k}
            </Text>
            <Text fw={600}>{v}</Text>
          </Card>
        ))}
      </SimpleGrid>
      {po.approvalRequestId && po.status === 'pending_approval' && (
        <Alert color="yellow">
          Waiting for approval.{' '}
          <Link to="/approvals/$id" params={{ id: po.approvalRequestId }}>
            Open the approval request
          </Link>
        </Alert>
      )}
      <Card withBorder padding="sm">
        <Text fw={600} mb="xs">
          Size matrix
        </Text>
        <PoMatrix lines={po.lines} />
      </Card>
      <DataGrid
        label="PO lines"
        rows={po.lines}
        columns={lineColumns}
        rowKey={(l) => l.id}
        searchable={false}
        rowActions={lineActions}
      />
      <FormDrawer
        opened={editLine !== null}
        onClose={() => setEditLine(null)}
        title={`Edit line ${editLine?.lineNo ?? ''}`}
        fields={[
          { name: 'qtyOrdered', label: 'Quantity', kind: 'number', min: 0, hidden: () => !canEditQty },
          { name: 'exFactoryDate', label: 'Ex-factory date', kind: 'date', hidden: () => !canEditQty },
          { name: 'unitPrice', label: 'Unit price', kind: 'number', min: 0, hidden: () => !canEditPrice },
        ]}
        initialValues={{
          qtyOrdered: editLine ? Number(editLine.qtyOrdered) : '',
          exFactoryDate: editLine?.exFactoryDate ?? '',
          unitPrice: editLine ? Number(editLine.unitPrice) : '',
        }}
        onSubmit={async (v) => {
          if (!editLine) return;
          const body: Record<string, string> = {};
          if (v.qtyOrdered !== undefined && Number(v.qtyOrdered) !== Number(editLine.qtyOrdered))
            body.qtyOrdered = String(v.qtyOrdered);
          if (v.exFactoryDate && v.exFactoryDate !== editLine.exFactoryDate)
            body.exFactoryDate = String(v.exFactoryDate);
          if (v.unitPrice !== undefined && Number(v.unitPrice) !== Number(editLine.unitPrice))
            body.unitPrice = String(v.unitPrice);
          if (!Object.keys(body).length) return;
          await api.src.updatePoLine(po.id, editLine.id, body);
          notifySuccess(`Line ${editLine.lineNo} saved.`);
          await invalidate(['src']);
        }}
      />
      {po.notes && (
        <Text fz="sm" c="dimmed">
          Notes: {po.notes}
        </Text>
      )}
      <FormDrawer
        opened={cancelling}
        onClose={() => setCancelling(false)}
        title={`Cancel ${po.poNo}`}
        fields={[
          { name: 'reasonCode', label: 'Reason code', required: true, uppercase: true },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ reasonCode: '', note: '' }}
        submitLabel="Cancel PO"
        onSubmit={async (v) => {
          await api.src.cancelPo(po.id, {
            reasonCode: String(v.reasonCode),
            ...(v.note ? { note: String(v.note) } : {}),
          });
          notifySuccess(`PO ${po.poNo} cancelled.`);
          await invalidate(['src']);
        }}
      />
      {po.revisions.length > 0 && (
        <Card withBorder padding="sm">
          <Text fw={600} mb="xs">
            Revisions
          </Text>
          <Table fz="sm">
            <Table.Tbody>
              {po.revisions.map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>Revision {r.revisionNo}</Table.Td>
                  <Table.Td>
                    <StatusBadge status={r.status} />
                  </Table.Td>
                  <Table.Td>{formatDate(r.createdAt)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      )}
    </Stack>
  );
}
