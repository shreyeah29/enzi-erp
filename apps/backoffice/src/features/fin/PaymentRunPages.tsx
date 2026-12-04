import {
  Alert,
  Anchor,
  Button,
  Checkbox,
  Code,
  Drawer,
  Group,
  Select,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { IconDownload, IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  describeError,
  FormDrawer,
  formatDate,
  formatMoney,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import {
  type BankFileExport,
  type PaymentRun,
  type PaymentRunDetail,
  type PaymentRunLine,
  useFinApi,
} from './api.js';
import { useEntityFilter } from './shared.js';

const RUN_STATUSES = ['draft', 'pending_approval', 'approved', 'exported', 'confirmed', 'cancelled'];

/** Payment runs (spec §6.5): prepare, approve, export the bank file, confirm with the bank reference. */
export function PaymentRunsPage() {
  const fin = useFinApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const { legalEntityId, currency, select } = useEntityFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const filter = { legalEntityId: legalEntityId ?? undefined, status: status ?? undefined };
  const q = useQuery({
    queryKey: ['fin', 'payment-runs', filter],
    queryFn: () => fin.paymentRuns(filter),
    enabled: !!legalEntityId,
  });
  const banks = useQuery({
    queryKey: ['fin', 'bank-accounts', legalEntityId],
    queryFn: () => fin.bankAccounts(legalEntityId!),
    enabled: !!legalEntityId && creating,
  });

  const columns: Column<PaymentRun>[] = [
    { key: 'runNo', header: 'Run', render: (r) => <Code>{r.runNo}</Code>, accessor: (r) => r.runNo },
    { key: 'runDate', header: 'Run date', render: (r) => formatDate(r.runDate), accessor: (r) => r.runDate },
    { key: 'dueBy', header: 'Invoices due by', render: (r) => formatDate(r.dueBy), accessor: (r) => r.dueBy },
    {
      key: 'totalFunctional',
      header: 'Total',
      align: 'right',
      render: (r) => formatMoney(r.totalFunctional, currency),
      accessor: (r) => Number(r.totalFunctional),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Payment runs"
      description="Supplier payment runs: approval, bank file export and payment confirmation."
      label="Payment runs"
      rows={legalEntityId ? q.data : []}
      loading={!!legalEntityId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/finance/payment-runs/$id', params: { id: r.id } })}
      actions={
        can('fin.ap.create') && legalEntityId ? (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            New payment run
          </Button>
        ) : undefined
      }
      filters={
        <>
          {select}
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={RUN_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New payment run"
        intro={
          <Text fz="sm" c="dimmed">
            Approved invoices due by the date below, not on hold and not in another run, are picked up.
          </Text>
        }
        fields={[
          {
            name: 'bankAccountId',
            label: 'Pay from bank account',
            kind: 'select',
            required: true,
            options: (banks.data ?? [])
              .filter((b) => b.status === 'active')
              .map((b) => ({
                value: b.id,
                label: `${b.code} · ${b.bankName} ${b.accountNoMasked} (${b.currency})`,
              })),
          },
          { name: 'runDate', label: 'Run date', kind: 'date', required: true },
          { name: 'dueBy', label: 'Invoices due by', kind: 'date', required: true },
        ]}
        initialValues={{ bankAccountId: null, runDate: isoToday(), dueBy: isoToday() }}
        submitLabel="Create run"
        onSubmit={async (v) => {
          const run = await fin.createPaymentRun({ ...v, legalEntityId });
          notifySuccess(`Payment run ${run.runNo} created with ${run.lines.length} line(s).`);
          await invalidate(['fin', 'payment-runs']);
          void navigate({ to: '/finance/payment-runs/$id', params: { id: run.id } });
        }}
      />
    </ListPage>
  );
}

export function PaymentRunDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const fin = useFinApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const [deciding, setDeciding] = useState<'approve' | 'reject' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [exported, setExported] = useState<BankFileExport | null>(null);
  const q = useQuery({ queryKey: ['fin', 'payment-run', id], queryFn: () => fin.paymentRun(id) });
  const opts = { invalidate: [['fin']] };
  const submit = useAction(() => fin.submitRun(id), { success: 'Payment run sent for approval.', ...opts });
  const cancel = useAction(() => fin.cancelRun(id), { success: 'Payment run cancelled.', ...opts });
  const exportFile = useAction(() => fin.exportBankFile(id), {
    success: (r) => `Bank file exported with ${r.lines} payment(s).`,
    ...opts,
  });

  return (
    <QueryState query={q}>
      {(run) => {
        const s = run.status;
        const create = can('fin.ap.create');
        const lineColumns: Column<PaymentRunLine>[] = [
          {
            key: 'supplierInvoiceNo',
            header: 'Invoice',
            render: (l) => (
              <Link to="/finance/supplier-invoices/$id" params={{ id: l.supplierInvoiceId }}>
                {l.supplierInvoiceNo}
              </Link>
            ),
            accessor: (l) => l.supplierInvoiceNo,
          },
          { key: 'dueDate', header: 'Due', render: (l) => formatDate(l.dueDate), accessor: (l) => l.dueDate },
          {
            key: 'amountTxn',
            header: 'Amount',
            align: 'right',
            render: (l) => formatMoney(l.amountTxn, l.currency),
            accessor: (l) => Number(l.amountTxn),
          },
          { key: 'payee', header: 'Payee bank', accessor: (l) => payee(l) },
          {
            key: 'paidOn',
            header: 'Paid on',
            render: (l) => formatDate(l.paidOn),
            accessor: (l) => l.paidOn,
          },
          { key: 'bankReference', header: 'Bank ref.', accessor: (l) => l.bankReference ?? '' },
          {
            key: 'realisedFxGainLoss',
            header: 'Realised FX',
            align: 'right',
            accessor: (l) => l.realisedFxGainLoss ?? '',
          },
          {
            key: 'status',
            header: 'Status',
            render: (l) => (
              <StatusBadge
                status={l.status}
                label={l.holdReason ? `${humanize(l.status)}: ${humanize(l.holdReason)}` : undefined}
              />
            ),
            accessor: (l) => l.status,
          },
        ];
        return (
          <Stack>
            <PageHeader
              title={`Payment run ${run.runNo}`}
              description={`Run date ${formatDate(run.runDate)} · invoices due by ${formatDate(run.dueBy)}`}
              actions={
                <>
                  <StatusBadge status={s} />
                  {s === 'draft' && create && (
                    <Button size="xs" loading={submit.isPending} onClick={() => submit.mutate(undefined)}>
                      Submit for approval
                    </Button>
                  )}
                  {s === 'pending_approval' && can('fin.payment.approve') && (
                    <>
                      <Button size="xs" onClick={() => setDeciding('approve')}>
                        Approve
                      </Button>
                      <Button size="xs" color="red" variant="light" onClick={() => setDeciding('reject')}>
                        Reject
                      </Button>
                    </>
                  )}
                  {(s === 'approved' || s === 'exported') && create && (
                    <Button
                      size="xs"
                      variant={s === 'exported' ? 'default' : 'filled'}
                      leftSection={<IconDownload size={14} />}
                      loading={exportFile.isPending}
                      onClick={() => exportFile.mutate(undefined, { onSuccess: setExported })}
                    >
                      {s === 'exported' ? 'Export bank file again' : 'Export bank file'}
                    </Button>
                  )}
                  {s === 'exported' && create && (
                    <Button size="xs" onClick={() => setConfirming(true)}>
                      Confirm payment
                    </Button>
                  )}
                  {(s === 'draft' || s === 'approved' || s === 'exported') && create && (
                    <Button
                      size="xs"
                      color="red"
                      variant="light"
                      loading={cancel.isPending}
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Cancel ${run.runNo}?`,
                            message: 'The invoices return to due and can be paid in another run.',
                            confirmLabel: 'Cancel run',
                            danger: true,
                          })
                        )
                          cancel.mutate(undefined);
                      }}
                    >
                      Cancel run
                    </Button>
                  )}
                  <BackButton to="/finance/payment-runs" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Total (functional)', formatMoney(run.totalFunctional)],
                ['Lines', String(run.lines.length)],
                ['Paid lines', String(run.lines.filter((l) => l.status === 'paid').length)],
                [
                  'Held / rejected',
                  String(run.lines.filter((l) => l.status === 'held' || l.status === 'rejected').length),
                ],
              ]}
            />
            {s === 'pending_approval' && run.approvalRequestId && (
              <Alert color="yellow">
                Waiting for approval.{' '}
                <Link to="/approvals/$id" params={{ id: run.approvalRequestId }}>
                  Open the approval request
                </Link>
              </Alert>
            )}
            {exported && (
              <Alert color="green" title="Bank file ready">
                <Anchor href={exported.file.url} download target="_blank" rel="noreferrer">
                  Download the bank file
                </Anchor>{' '}
                and upload it to the bank. After the bank confirms, record the payment here with the bank
                reference.
              </Alert>
            )}
            {s === 'approved' && create && !exported && (
              <Text fz="sm" c="dimmed">
                Export the bank file before confirming the payment.
              </Text>
            )}
            <DataGrid
              label="Payment run lines"
              rows={run.lines}
              columns={lineColumns}
              rowKey={(l) => l.id}
              searchable={false}
            />
            <FormDrawer
              opened={deciding !== null}
              onClose={() => setDeciding(null)}
              title={`${deciding === 'reject' ? 'Reject' : 'Approve'} ${run.runNo}`}
              fields={[{ name: 'comment', label: 'Comment', kind: 'textarea' }]}
              initialValues={{ comment: '' }}
              submitLabel={deciding === 'reject' ? 'Reject' : 'Approve'}
              onSubmit={async (v) => {
                const d = deciding ?? 'approve';
                await fin.decideRun(run.id, d, v.comment ? String(v.comment) : undefined);
                notifySuccess(`${run.runNo} ${d === 'approve' ? 'approved' : 'rejected'}.`);
                await q.refetch();
              }}
            />
            <ConfirmRunDrawer run={run} opened={confirming} onClose={() => setConfirming(false)} />
          </Stack>
        );
      }}
    </QueryState>
  );
}

function payee(l: PaymentRunLine): string {
  const b = (l.bankSnapshot ?? {}) as Record<string, string | null | undefined>;
  return [b.bankName, b.accountNoMasked ?? b.ibanMasked].filter(Boolean).join(' ');
}

/**
 * Confirm a run after the bank processed the file: payment date, bank reference, and the lines the bank rejected
 * (those return to due). Posts the payments and realised FX (spec §6.5, AC-22).
 */
function ConfirmRunDrawer({
  run,
  opened,
  onClose,
}: {
  run: PaymentRunDetail;
  opened: boolean;
  onClose: () => void;
}) {
  const fin = useFinApi();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [paidOn, setPaidOn] = useState(isoToday());
  const [bankReference, setBankReference] = useState('');
  const [rejected, setRejected] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const included = run.lines.filter((l) => l.status === 'included');
  const refMissing = !bankReference.trim();

  const submit = async () => {
    setTouched(true);
    setError(null);
    if (refMissing || !paidOn) return;
    const paying = included.length - rejected.length;
    const ok = await confirm({
      title: `Confirm payment of ${run.runNo}?`,
      message: `${paying} payment(s) are posted as paid on ${formatDate(paidOn)} with bank reference ${bankReference.trim()}${
        rejected.length ? `; ${rejected.length} rejected line(s) return to due` : ''
      }. This cannot be undone.`,
      confirmLabel: 'Confirm payment',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await fin.confirmRun(run.id, {
        paidOn,
        bankReference: bankReference.trim(),
        rejectedLineIds: rejected,
      });
      notifySuccess(`${run.runNo} confirmed. Realised FX ${r.realisedFxGainLoss}.`);
      await invalidate(['fin']);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const d = error ? describeError(error) : null;
  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      title={`Confirm payment ${run.runNo}`}
      position="right"
      size="md"
    >
      <Stack gap="sm">
        {d && (
          <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
            {d.message || 'The payment was not confirmed.'}
          </Alert>
        )}
        <TextInput
          label="Paid on"
          type="date"
          withAsterisk
          value={paidOn}
          onChange={(e) => setPaidOn(e.currentTarget.value)}
        />
        <TextInput
          label="Bank reference"
          withAsterisk
          value={bankReference}
          onChange={(e) => setBankReference(e.currentTarget.value)}
          error={touched && refMissing ? 'Bank reference is required' : undefined}
        />
        <Text fz="sm" fw={600}>
          Lines rejected by the bank
        </Text>
        {included.map((l) => (
          <Checkbox
            key={l.id}
            label={`${l.supplierInvoiceNo} · ${formatMoney(l.amountTxn, l.currency)}`}
            checked={rejected.includes(l.id)}
            onChange={(e) => {
              const on = e.currentTarget.checked;
              setRejected((r) => (on ? [...r, l.id] : r.filter((x) => x !== l.id)));
            }}
          />
        ))}
        <Group justify="flex-end" mt="sm">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void submit()}>
            Confirm payment
          </Button>
        </Group>
      </Stack>
    </Drawer>
  );
}
