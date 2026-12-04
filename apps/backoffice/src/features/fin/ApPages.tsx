import { Alert, Badge, Button, Code, Select, Stack, Text } from '@mantine/core';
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
  formatMoney,
  formatNumber,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type SupplierInvoice, type SupplierInvoiceLine, useFinApi } from './api.js';
import { useEntityFilter } from './shared.js';

const INVOICE_STATUSES = ['draft', 'approved', 'partially_paid', 'paid', 'cancelled'];

const MATCH_COLOR = { unmatched: 'gray', matched: 'green', variance: 'orange' } as const;

export function MatchBadge({ status }: { status: SupplierInvoice['matchStatus'] }) {
  return (
    <Badge size="sm" variant="light" radius="sm" color={MATCH_COLOR[status]}>
      {humanize(status)}
    </Badge>
  );
}

/** Supplier invoices (AP): 3-way match status, hold, open amount. */
export function SupplierInvoicesPage() {
  const fin = useFinApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const { legalEntityId, select } = useEntityFilter();
  const [status, setStatus] = useState<string | null>(null);
  const filter = { legalEntityId: legalEntityId ?? undefined, status: status ?? undefined };
  const q = useQuery({
    queryKey: ['fin', 'invoices', filter],
    queryFn: () => fin.invoices(filter),
    enabled: !!legalEntityId,
  });

  const columns: Column<SupplierInvoice>[] = [
    {
      key: 'supplierInvoiceNo',
      header: 'Invoice',
      render: (i) => <Code>{i.supplierInvoiceNo}</Code>,
      accessor: (i) => i.supplierInvoiceNo,
    },
    { key: 'supplierName', header: 'Supplier', accessor: (i) => i.supplierName ?? '' },
    {
      key: 'invoiceType',
      header: 'Type',
      render: (i) => humanize(i.invoiceType),
      accessor: (i) => i.invoiceType,
    },
    {
      key: 'invoiceDate',
      header: 'Date',
      render: (i) => formatDate(i.invoiceDate),
      accessor: (i) => i.invoiceDate,
    },
    { key: 'dueDate', header: 'Due', render: (i) => formatDate(i.dueDate), accessor: (i) => i.dueDate },
    {
      key: 'amountTotal',
      header: 'Total',
      align: 'right',
      render: (i) => formatMoney(i.amountTotal, i.currency),
      accessor: (i) => Number(i.amountTotal),
    },
    {
      key: 'amountOpen',
      header: 'Open',
      align: 'right',
      render: (i) => formatMoney(i.amountOpen, i.currency),
      accessor: (i) => Number(i.amountOpen),
    },
    { key: 'matchStatus', header: 'Match', render: (i) => <MatchBadge status={i.matchStatus} /> },
    {
      key: 'status',
      header: 'Status',
      render: (i) => (
        <>
          <StatusBadge status={i.status} /> {i.hold && <StatusBadge status="locked" label="On hold" />}
        </>
      ),
      accessor: (i) => `${i.status}${i.hold ? ' hold' : ''}`,
    },
  ];

  return (
    <ListPage
      title="Supplier invoices"
      actions={
        can('fin.ap.create') && (
          <Button size="xs" onClick={() => void navigate({ to: '/finance/supplier-invoices/new' })}>
            New supplier invoice
          </Button>
        )
      }
      description="Accounts payable invoices with their 3-way match status."
      label="Supplier invoices"
      rows={legalEntityId ? q.data : []}
      loading={!!legalEntityId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(i) => i.id}
      onRowClick={(i) => void navigate({ to: '/finance/supplier-invoices/$id', params: { id: i.id } })}
      filters={
        <>
          {select}
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={INVOICE_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    />
  );
}

export function SupplierInvoiceDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const fin = useFinApi();
  const { can, me } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [holding, setHolding] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const q = useQuery({ queryKey: ['fin', 'invoice', id], queryFn: () => fin.invoice(id) });
  const inv = { invalidate: [['fin']] };
  const approve = useAction(() => fin.approveInvoice(id), {
    success: 'Invoice approved and posted.',
    ...inv,
  });
  const release = useAction(() => fin.holdInvoice(id, { hold: false }), {
    success: 'Hold released.',
    ...inv,
  });

  return (
    <QueryState query={q}>
      {(i) => {
        const closed = i.status === 'paid' || i.status === 'cancelled';
        const settledSomething = Number(i.amountOpen) !== Number(i.amountTotal);
        // Maker-checker: the API refuses approval by the user who entered the invoice.
        const enteredByMe = !!i.createdBy && i.createdBy === me?.id;
        const canApprove = i.status === 'draft' && can('fin.ap.approve') && !enteredByMe;
        const canHold = !closed && !i.hold && (can('fin.ap.create') || can('fin.ap.approve'));
        const canRelease = !closed && i.hold && can('fin.ap.approve');
        const canCancel =
          !settledSomething &&
          ((i.status === 'draft' && can('fin.ap.create')) ||
            (i.status === 'approved' && can('fin.ap.approve')));
        const lineColumns: Column<SupplierInvoiceLine>[] = [
          { key: 'lineNo', header: '#', align: 'right' },
          { key: 'description', header: 'Description' },
          {
            key: 'qty',
            header: 'Qty',
            align: 'right',
            render: (l) => formatNumber(l.qty),
            accessor: (l) => Number(l.qty),
          },
          {
            key: 'receivedQty',
            header: 'Received',
            align: 'right',
            render: (l) => formatNumber(l.receivedQty),
            accessor: (l) => Number(l.receivedQty ?? 0),
          },
          {
            key: 'unitPrice',
            header: 'Unit price',
            align: 'right',
            render: (l) => formatMoney(l.unitPrice, i.currency),
            accessor: (l) => Number(l.unitPrice),
          },
          {
            key: 'expectedUnitPrice',
            header: 'PO price',
            align: 'right',
            render: (l) => formatMoney(l.expectedUnitPrice, i.currency),
            accessor: (l) => Number(l.expectedUnitPrice ?? 0),
          },
          {
            key: 'amount',
            header: 'Amount',
            align: 'right',
            render: (l) => formatMoney(l.amount, i.currency),
            accessor: (l) => Number(l.amount),
          },
          { key: 'matchStatus', header: 'Match', render: (l) => <MatchBadge status={l.matchStatus} /> },
        ];
        return (
          <Stack>
            <PageHeader
              title={`Supplier invoice ${i.supplierInvoiceNo}`}
              description={`${humanize(i.invoiceType)} · ${i.currency}`}
              actions={
                <>
                  <StatusBadge status={i.status} />
                  {i.hold && <StatusBadge status="locked" label="On hold" />}
                  {canApprove && (
                    <Button
                      size="xs"
                      loading={approve.isPending}
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Approve ${i.supplierInvoiceNo}?`,
                            message: 'The invoice is posted to the ledger and becomes payable.',
                            confirmLabel: 'Approve',
                          })
                        )
                          approve.mutate(undefined);
                      }}
                    >
                      Approve
                    </Button>
                  )}
                  {canHold && (
                    <Button size="xs" variant="default" onClick={() => setHolding(true)}>
                      Put on hold
                    </Button>
                  )}
                  {canRelease && (
                    <Button
                      size="xs"
                      variant="default"
                      loading={release.isPending}
                      onClick={() => release.mutate(undefined)}
                    >
                      Release hold
                    </Button>
                  )}
                  {canCancel && (
                    <Button size="xs" color="red" variant="light" onClick={() => setCancelling(true)}>
                      Cancel invoice
                    </Button>
                  )}
                  <BackButton to="/finance/supplier-invoices" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Invoice date', formatDate(i.invoiceDate)],
                ['Due date', formatDate(i.dueDate)],
                ['Net', formatMoney(i.amountNet, i.currency)],
                ['Tax', formatMoney(i.amountTax, i.currency)],
                ['Total', formatMoney(i.amountTotal, i.currency)],
                ['Paid', formatMoney(i.amountPaid, i.currency)],
                [
                  'Credited / written off',
                  formatMoney(Number(i.amountCredited) + Number(i.amountWrittenOff), i.currency),
                ],
                ['Open', formatMoney(i.amountOpen, i.currency)],
                ['Match', <MatchBadge key="m" status={i.matchStatus} />],
                ['FX rate', i.fxRate],
                ['Approved at', formatDateTime(i.approvedAt)],
                [
                  'Journal',
                  i.journalId ? (
                    <Link to="/finance/journals/$id" params={{ id: i.journalId }}>
                      Open journal
                    </Link>
                  ) : null,
                ],
              ]}
            />
            {i.hold && (
              <Alert color="orange" title="On hold">
                {i.holdReason ?? 'This invoice is excluded from payment runs until the hold is released.'}
              </Alert>
            )}
            {i.status === 'draft' && enteredByMe && can('fin.ap.approve') && (
              <Text fz="sm" c="dimmed">
                You entered this invoice, so another approver must approve it.
              </Text>
            )}
            <DataGrid
              label="Invoice lines"
              rows={i.lines}
              columns={lineColumns}
              rowKey={(l) => l.id}
              searchable={false}
            />
            {i.notes && (
              <Text fz="sm" c="dimmed">
                Notes: {i.notes}
              </Text>
            )}
            <FormDrawer
              opened={holding}
              onClose={() => setHolding(false)}
              title={`Hold ${i.supplierInvoiceNo}`}
              fields={[{ name: 'reason', label: 'Reason', required: true }]}
              initialValues={{ reason: '' }}
              submitLabel="Put on hold"
              onSubmit={async (v) => {
                await fin.holdInvoice(i.id, { hold: true, reason: String(v.reason) });
                notifySuccess(`${i.supplierInvoiceNo} is on hold.`);
                await invalidate(['fin']);
              }}
            />
            <FormDrawer
              opened={cancelling}
              onClose={() => setCancelling(false)}
              title={`Cancel ${i.supplierInvoiceNo}`}
              intro={
                i.journalId ? (
                  <Text fz="sm" c="dimmed">
                    The invoice journal is reversed.
                  </Text>
                ) : undefined
              }
              fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
              initialValues={{ reason: '' }}
              submitLabel="Cancel invoice"
              onSubmit={async (v) => {
                await fin.cancelInvoice(i.id, String(v.reason));
                notifySuccess(`${i.supplierInvoiceNo} cancelled.`);
                await invalidate(['fin']);
              }}
            />
          </Stack>
        );
      }}
    </QueryState>
  );
}
