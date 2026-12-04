import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Code,
  Drawer,
  Group,
  Select,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';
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
  formatDateTime,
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
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type Account, type Journal, type JournalLine, useFinApi } from './api.js';
import { useEntityFilter } from './shared.js';

const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'];

/** Chart of accounts per legal entity (spec §4.16): view, add accounts, seed the standard chart. */
export function AccountsPage() {
  const fin = useFinApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const { legalEntityId, select } = useEntityFilter();
  const [creating, setCreating] = useState(false);
  const q = useQuery({
    queryKey: ['fin', 'accounts', legalEntityId],
    queryFn: () => fin.accounts(legalEntityId!),
    enabled: !!legalEntityId,
  });
  const seed = useAction(() => fin.seedAccounts(legalEntityId!), {
    success: 'Standard chart of accounts seeded.',
    invalidate: [['fin', 'accounts']],
  });
  const setup = can('fin.gl.setup');

  const columns: Column<Account>[] = [
    { key: 'code', header: 'Code', render: (a) => <Code>{a.code}</Code>, accessor: (a) => a.code },
    { key: 'name', header: 'Name' },
    {
      key: 'accountType',
      header: 'Type',
      render: (a) => humanize(a.accountType),
      accessor: (a) => a.accountType,
    },
    {
      key: 'isControl',
      header: 'Control',
      render: (a) =>
        a.isControl ? (
          <Badge size="sm" variant="light">
            Control
          </Badge>
        ) : (
          ''
        ),
      accessor: (a) => (a.isControl ? 'control' : ''),
    },
    { key: 'currency', header: 'Currency', accessor: (a) => a.currency ?? 'Any' },
    { key: 'systemRole', header: 'System role', accessor: (a) => a.systemRole ?? '' },
    { key: 'status', header: 'Status', render: (a) => <StatusBadge status={a.status} /> },
  ];

  return (
    <ListPage
      title="Chart of accounts"
      description="General-ledger accounts per legal entity. Control accounts are posted only by the system."
      label="Accounts"
      rows={legalEntityId ? q.data : []}
      loading={!!legalEntityId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(a) => a.id}
      filters={select}
      emptyText="No accounts yet."
      actions={
        setup && legalEntityId ? (
          <>
            {q.data && q.data.length === 0 && (
              <Button
                size="xs"
                variant="default"
                loading={seed.isPending}
                onClick={() => seed.mutate(undefined)}
              >
                Seed standard chart
              </Button>
            )}
            <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
              New account
            </Button>
          </>
        ) : undefined
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New account"
        fields={[
          { name: 'code', label: 'Code', required: true, uppercase: true },
          { name: 'name', label: 'Name', required: true },
          {
            name: 'accountType',
            label: 'Type',
            kind: 'select',
            required: true,
            options: ACCOUNT_TYPES.map((t) => ({ value: t, label: humanize(t) })),
          },
          { name: 'isControl', label: 'Control account (system postings only)', kind: 'checkbox' },
          {
            name: 'currency',
            label: 'Currency',
            uppercase: true,
            description: 'Leave blank for any currency',
          },
        ]}
        initialValues={{ code: '', name: '', accountType: null, isControl: false, currency: '' }}
        submitLabel="Create"
        onSubmit={async (v) => {
          await fin.createAccount({ ...v, legalEntityId });
          notifySuccess(`Account ${String(v.code)} created.`);
          await invalidate(['fin', 'accounts']);
        }}
      />
    </ListPage>
  );
}

const JOURNAL_STATUSES = ['pending_approval', 'posted', 'reversed', 'rejected'];

/** Journals of an entity, newest first; manual journal entry goes to approval (spec §6.16). */
export function JournalsPage() {
  const fin = useFinApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const { legalEntityId, currency, select } = useEntityFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [entering, setEntering] = useState(false);
  const filter = {
    legalEntityId: legalEntityId ?? undefined,
    status: status ?? undefined,
    from: from || undefined,
    to: to || undefined,
  };
  const q = useQuery({
    queryKey: ['fin', 'journals', filter],
    queryFn: () => fin.journals(filter),
    enabled: !!legalEntityId,
  });

  const columns: Column<Journal>[] = [
    {
      key: 'journalNo',
      header: 'Journal',
      render: (j) => <Code>{j.journalNo}</Code>,
      accessor: (j) => j.journalNo,
    },
    {
      key: 'journalDate',
      header: 'Date',
      render: (j) => formatDate(j.journalDate),
      accessor: (j) => j.journalDate,
    },
    { key: 'kind', header: 'Kind', render: (j) => humanize(j.kind), accessor: (j) => j.kind },
    { key: 'source', header: 'Source', accessor: (j) => j.eventType ?? j.sourceType ?? '' },
    { key: 'narration', header: 'Narration', accessor: (j) => j.narration ?? '' },
    {
      key: 'total',
      header: 'Amount',
      align: 'right',
      render: (j) => formatMoney(j.total ?? '0', j.currency),
      accessor: (j) => Number(j.total ?? 0),
    },
    { key: 'status', header: 'Status', render: (j) => <StatusBadge status={j.status} /> },
  ];

  return (
    <ListPage
      title="Journals"
      description="Automatic postings, manual journals, reversals and revaluations."
      label="Journals"
      rows={legalEntityId ? q.data : []}
      loading={!!legalEntityId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(j) => j.id}
      onRowClick={(j) => void navigate({ to: '/finance/journals/$id', params: { id: j.id } })}
      actions={
        can('fin.gl.manual') && legalEntityId ? (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEntering(true)}>
            Manual journal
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
            data={JOURNAL_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
          <TextInput
            size="xs"
            type="date"
            label="From"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
          />
          <TextInput
            size="xs"
            type="date"
            label="To"
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
          />
        </>
      }
    >
      {legalEntityId && (
        <ManualJournalDrawer
          opened={entering}
          onClose={() => setEntering(false)}
          legalEntityId={legalEntityId}
          currency={currency}
        />
      )}
    </ListPage>
  );
}

interface DraftLine {
  key: number;
  accountId: string | null;
  debit: string;
  credit: string;
  memo: string;
}

const AMOUNT = /^\d+(\.\d{1,4})?$/;
const num = (s: string) => (AMOUNT.test(s.trim()) ? Number(s) : 0);

/** Validation of a manual journal draft; returns the problems to show (empty when it can be submitted). */
export function journalProblems(narration: string, lines: DraftLine[]): string[] {
  const out: string[] = [];
  if (narration.trim().length < 3) out.push('Enter a narration (at least 3 characters).');
  if (lines.length < 2) out.push('A journal needs at least two lines.');
  lines.forEach((l, i) => {
    const d = l.debit.trim();
    const c = l.credit.trim();
    if (!l.accountId) out.push(`Line ${i + 1}: choose an account.`);
    if ((d && !AMOUNT.test(d)) || (c && !AMOUNT.test(c))) out.push(`Line ${i + 1}: amounts must be numbers.`);
    else if (num(d) > 0 === num(c) > 0) out.push(`Line ${i + 1}: enter either a debit or a credit.`);
  });
  const dr = lines.reduce((s, l) => s + num(l.debit), 0);
  const cr = lines.reduce((s, l) => s + num(l.credit), 0);
  if (Math.abs(dr - cr) > 0.00005) out.push('Debits and credits must balance.');
  return out;
}

let lineKey = 0;
const blankLine = (): DraftLine => ({ key: ++lineKey, accountId: null, debit: '', credit: '', memo: '' });

/** Manual journal entry: balanced debit/credit lines on non-control accounts; submitted for approval. */
function ManualJournalDrawer({
  opened,
  onClose,
  legalEntityId,
  currency,
}: {
  opened: boolean;
  onClose: () => void;
  legalEntityId: string;
  currency: string | undefined;
}) {
  const fin = useFinApi();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [journalDate, setJournalDate] = useState(isoToday());
  const [narration, setNarration] = useState('');
  const [lines, setLines] = useState<DraftLine[]>(() => [blankLine(), blankLine()]);
  const [showProblems, setShowProblems] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const accounts = useQuery({
    queryKey: ['fin', 'accounts', legalEntityId],
    queryFn: () => fin.accounts(legalEntityId),
    enabled: opened,
  });
  const options = (accounts.data ?? [])
    .filter((a) => !a.isControl && a.status === 'active')
    .map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` }));

  const problems = journalProblems(narration, lines);
  const dr = lines.reduce((s, l) => s + num(l.debit), 0);
  const cr = lines.reduce((s, l) => s + num(l.credit), 0);
  const update = (key: number, patch: Partial<DraftLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const reset = () => {
    setNarration('');
    setLines([blankLine(), blankLine()]);
    setShowProblems(false);
    setError(null);
  };

  const submit = async () => {
    setShowProblems(true);
    setError(null);
    if (problems.length) return;
    setBusy(true);
    try {
      const j = await fin.createManualJournal({
        legalEntityId,
        journalDate,
        narration: narration.trim(),
        lines: lines.map((l) => ({
          accountId: l.accountId,
          debit: l.debit.trim() || '0',
          credit: l.credit.trim() || '0',
          ...(l.memo.trim() ? { memo: l.memo.trim() } : {}),
        })),
      });
      notifySuccess(`Journal ${j.journalNo} sent for approval.`);
      await invalidate(['fin', 'journals']);
      reset();
      onClose();
      void navigate({ to: '/finance/journals/$id', params: { id: j.id } });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const d = error ? describeError(error) : null;
  return (
    <Drawer opened={opened} onClose={onClose} title="Manual journal" position="right" size="xl">
      <Stack gap="sm">
        {d && (
          <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
            {d.message || 'The journal was not saved.'}
          </Alert>
        )}
        <Group grow>
          <TextInput
            label="Journal date"
            type="date"
            withAsterisk
            value={journalDate}
            onChange={(e) => setJournalDate(e.currentTarget.value)}
          />
          <TextInput label="Currency" value={currency ?? ''} disabled description="Functional currency" />
        </Group>
        <Textarea
          label="Narration"
          withAsterisk
          autosize
          minRows={2}
          value={narration}
          onChange={(e) => setNarration(e.currentTarget.value)}
        />
        <Table fz="sm" aria-label="Journal lines" withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Account</Table.Th>
              <Table.Th w={130}>Debit</Table.Th>
              <Table.Th w={130}>Credit</Table.Th>
              <Table.Th>Memo</Table.Th>
              <Table.Th w={40} />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {lines.map((l, i) => (
              <Table.Tr key={l.key}>
                <Table.Td>
                  <Select
                    size="xs"
                    aria-label={`Line ${i + 1} account`}
                    data={options}
                    searchable
                    value={l.accountId}
                    onChange={(v) => update(l.key, { accountId: v })}
                    comboboxProps={{ withinPortal: true }}
                  />
                </Table.Td>
                <Table.Td>
                  <TextInput
                    size="xs"
                    aria-label={`Line ${i + 1} debit`}
                    value={l.debit}
                    onChange={(e) => update(l.key, { debit: e.currentTarget.value })}
                  />
                </Table.Td>
                <Table.Td>
                  <TextInput
                    size="xs"
                    aria-label={`Line ${i + 1} credit`}
                    value={l.credit}
                    onChange={(e) => update(l.key, { credit: e.currentTarget.value })}
                  />
                </Table.Td>
                <Table.Td>
                  <TextInput
                    size="xs"
                    aria-label={`Line ${i + 1} memo`}
                    value={l.memo}
                    onChange={(e) => update(l.key, { memo: e.currentTarget.value })}
                  />
                </Table.Td>
                <Table.Td>
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    aria-label={`Remove line ${i + 1}`}
                    disabled={lines.length <= 2}
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                  >
                    <IconTrash size={14} />
                  </ActionIcon>
                </Table.Td>
              </Table.Tr>
            ))}
            <Table.Tr>
              <Table.Th>Total</Table.Th>
              <Table.Td>{formatMoney(dr, currency)}</Table.Td>
              <Table.Td>{formatMoney(cr, currency)}</Table.Td>
              <Table.Td colSpan={2}>
                {Math.abs(dr - cr) > 0.00005 ? (
                  <Text c="red" fz="xs">
                    Out of balance by {formatMoney(Math.abs(dr - cr), currency)}
                  </Text>
                ) : (
                  <Text c="green" fz="xs">
                    Balanced
                  </Text>
                )}
              </Table.Td>
            </Table.Tr>
          </Table.Tbody>
        </Table>
        <Group>
          <Button
            size="xs"
            variant="default"
            leftSection={<IconPlus size={14} />}
            onClick={() => setLines((ls) => [...ls, blankLine()])}
          >
            Add line
          </Button>
        </Group>
        {showProblems && problems.length > 0 && (
          <Alert color="orange" title="Fix these before submitting">
            <Stack gap={2}>
              {problems.map((p) => (
                <Text key={p} fz="sm">
                  {p}
                </Text>
              ))}
            </Stack>
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void submit()}>
            Submit for approval
          </Button>
        </Group>
      </Stack>
    </Drawer>
  );
}

export function JournalDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const fin = useFinApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [reversing, setReversing] = useState(false);
  const q = useQuery({ queryKey: ['fin', 'journal', id], queryFn: () => fin.journal(id) });

  return (
    <QueryState query={q}>
      {(j) => {
        const lineColumns: Column<JournalLine>[] = [
          { key: 'lineNo', header: '#', align: 'right' },
          { key: 'account', header: 'Account', accessor: (l) => `${l.accountCode} · ${l.accountName}` },
          { key: 'lineRole', header: 'Role', accessor: (l) => humanize(l.lineRole) },
          {
            key: 'debit',
            header: 'Debit',
            align: 'right',
            render: (l) => (Number(l.debit) ? formatMoney(l.debit, j.currency) : ''),
            accessor: (l) => Number(l.debit),
          },
          {
            key: 'credit',
            header: 'Credit',
            align: 'right',
            render: (l) => (Number(l.credit) ? formatMoney(l.credit, j.currency) : ''),
            accessor: (l) => Number(l.credit),
          },
          {
            key: 'txn',
            header: 'Transaction amount',
            align: 'right',
            render: (l) =>
              l.txnCurrency !== j.currency ? `${formatMoney(l.txnAmount, l.txnCurrency)} @ ${l.fxRate}` : '',
            accessor: (l) => Number(l.txnAmount),
          },
          { key: 'memo', header: 'Memo', accessor: (l) => l.memo ?? '' },
        ];
        const dr = j.lines.reduce((s, l) => s + Number(l.debit), 0);
        const canReverse = j.status === 'posted' && j.kind !== 'reversal' && can('fin.gl.reverse');
        return (
          <Stack>
            <PageHeader
              title={`Journal ${j.journalNo}`}
              description={j.narration ?? undefined}
              actions={
                <>
                  <StatusBadge status={j.status} />
                  {canReverse && (
                    <Button size="xs" color="red" variant="light" onClick={() => setReversing(true)}>
                      Reverse
                    </Button>
                  )}
                  <BackButton to="/finance/journals" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Date', formatDate(j.journalDate)],
                ['Kind', humanize(j.kind)],
                ['Source', j.eventType ?? j.sourceType ?? 'Manual'],
                ['Total', formatMoney(dr, j.currency)],
                ['Posted at', formatDateTime(j.postedAt)],
                [
                  'Reversal of',
                  j.reversalOfId ? (
                    <Link to="/finance/journals/$id" params={{ id: j.reversalOfId }}>
                      Original journal
                    </Link>
                  ) : null,
                ],
              ]}
            />
            {j.status === 'pending_approval' && j.approvalRequestId && (
              <Alert color="yellow">
                Waiting for approval.{' '}
                <Link to="/approvals/$id" params={{ id: j.approvalRequestId }}>
                  Open the approval request
                </Link>
              </Alert>
            )}
            <DataGrid
              label="Journal lines"
              rows={j.lines}
              columns={lineColumns}
              rowKey={(l) => l.id}
              searchable={false}
            />
            <FormDrawer
              opened={reversing}
              onClose={() => setReversing(false)}
              title={`Reverse ${j.journalNo}`}
              intro={
                <Text fz="sm" c="dimmed">
                  A mirror-image journal is posted and this journal is marked reversed. This cannot be undone.
                </Text>
              }
              fields={[
                { name: 'reason', label: 'Reason', kind: 'textarea', required: true },
                {
                  name: 'reversalDate',
                  label: 'Reversal date',
                  kind: 'date',
                  description: 'Defaults to the journal date',
                },
              ]}
              initialValues={{ reason: '', reversalDate: '' }}
              submitLabel="Reverse journal"
              onSubmit={async (v) => {
                const r = await fin.reverseJournal(j.id, {
                  reason: String(v.reason),
                  ...(v.reversalDate ? { reversalDate: String(v.reversalDate) } : {}),
                });
                notifySuccess(`${j.journalNo} reversed by ${r.reversal.journalNo}.`);
                await invalidate(['fin']);
                void navigate({ to: '/finance/journals/$id', params: { id: r.reversal.id } });
              }}
            />
          </Stack>
        );
      }}
    </QueryState>
  );
}
