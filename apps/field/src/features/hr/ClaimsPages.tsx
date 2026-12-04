import {
  ActionIcon,
  Button,
  Card,
  Drawer,
  Group,
  NativeSelect,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { ClaimDetail, ExpenseCategory, LineIn } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { PhotoCapture } from '../../components/PhotoCapture.js';
import {
  ActionError,
  fmtDate,
  fmtMoney,
  PageTitle,
  QueryState,
  StatusBadge,
  today,
} from '../../components/ui.js';

const CATEGORIES: { value: ExpenseCategory; label: string }[] = [
  { value: 'travel', label: 'Travel' },
  { value: 'hotel', label: 'Hotel' },
  { value: 'meals', label: 'Meals' },
  { value: 'local_conveyance', label: 'Local conveyance' },
];

/** UI-25 Expense claims (spec §4.17, §6.14): my claims and a new claim, optionally against a trip. */
export function ClaimsPage() {
  const api = useApi();
  const q = useQuery({ queryKey: ['me', 'claims'], queryFn: () => api.me.claims() });
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageTitle
        title="My claims"
        action={
          <Button leftSection={<IconPlus size={16} />} onClick={() => setOpen(true)}>
            New claim
          </Button>
        }
      />
      <QueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <Text c="dimmed">No expense claims yet.</Text>
          ) : (
            <Stack gap="xs">
              {rows.map((c) => (
                <Card key={c.id} withBorder padding="sm" component={Link} to={`/claims/${c.id}`}>
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={600}>{c.claimNo}</Text>
                    <StatusBadge status={c.status} />
                  </Group>
                  <Text fz="sm">{c.description ?? 'Expense claim'}</Text>
                  <Text fz="sm" c="dimmed">
                    {fmtDate(c.claimDate)} · {fmtMoney(c.totalBase, c.baseCurrency)}
                  </Text>
                </Card>
              ))}
            </Stack>
          )
        }
      </QueryState>
      <Drawer opened={open} onClose={() => setOpen(false)} position="bottom" size="70%" title="New claim">
        <NewClaimForm onDone={() => setOpen(false)} />
      </Drawer>
    </>
  );
}

function NewClaimForm({ onDone }: { onDone: () => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const trips = useQuery({ queryKey: ['me', 'trips'], queryFn: () => api.me.trips() });
  const [tripId, setTripId] = useState('');
  const [description, setDescription] = useState('');
  const create = useIdempotentAction((key: string) =>
    api.me.createClaim(
      { tripId: tripId || null, ...(description.trim() ? { description: description.trim() } : {}) },
      key,
    ),
  );
  const save = async () => {
    try {
      const c = await create.run();
      await qc.invalidateQueries({ queryKey: ['me', 'claims'] });
      onDone();
      void navigate({ to: '/claims/$id', params: { id: c.id } });
    } catch {
      // shown inline
    }
  };
  const tripOptions = (trips.data ?? []).filter((t) => t.status === 'approved' || t.status === 'closed');
  return (
    <Stack gap="sm">
      <NativeSelect
        label="Trip"
        value={tripId}
        onChange={(e) => {
          setTripId(e.currentTarget.value);
          create.reset();
        }}
        data={[
          { value: '', label: 'Not for a trip' },
          ...tripOptions.map((t) => ({ value: t.id, label: `${t.tripNo} · ${t.destinationCity}` })),
        ]}
      />
      <TextInput
        label="Description"
        value={description}
        onChange={(e) => {
          setDescription(e.currentTarget.value);
          create.reset();
        }}
      />
      <ActionError error={create.error} />
      <Button size="md" loading={create.busy} onClick={() => void save()}>
        Create claim
      </Button>
    </Stack>
  );
}

export function ClaimDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const q = useQuery({ queryKey: ['me', 'claim', id], queryFn: () => api.me.claim(id) });
  return <QueryState q={q}>{(c) => <ClaimDetailView claim={c} />}</QueryState>;
}

function ClaimDetailView({ claim: c }: { claim: ClaimDetail }) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['me'] });
  const act = useIdempotentAction((key: string, action: 'submit' | 'withdraw') =>
    api.me.claimAction(c.id, action, key),
  );
  const [removeError, setRemoveError] = useState<unknown>(null);
  const draft = c.status === 'draft';

  return (
    <Stack>
      <Card withBorder padding="sm">
        <Group justify="space-between" wrap="nowrap">
          <Title order={1} fz="h3">
            {c.claimNo}
          </Title>
          <StatusBadge status={c.status} />
        </Group>
        <Text fz="sm">{c.description ?? 'Expense claim'}</Text>
        <Text fz="sm" c="dimmed">
          {fmtDate(c.claimDate)} · total {fmtMoney(c.totalBase, c.baseCurrency)}
        </Text>
        {Number(c.overAllowanceBase) > 0 && (
          <Text fz="sm" c="orange.8">
            {fmtMoney(c.overAllowanceBase, c.baseCurrency)} over the trip allowance: the Founder approves it
            too.
          </Text>
        )}
      </Card>

      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Lines
        </Title>
        {c.lines.length === 0 && (
          <Text fz="sm" c="dimmed">
            No lines yet.
          </Text>
        )}
        <Stack gap={6}>
          {c.lines.map((l) => (
            <Group key={l.id} justify="space-between" wrap="nowrap">
              <div>
                <Text fz="sm" fw={500}>
                  {CATEGORIES.find((x) => x.value === l.category)?.label} · {fmtMoney(l.amount, l.currency)}
                </Text>
                <Text fz="xs" c="dimmed">
                  {fmtDate(l.spendDate)}
                  {l.currency !== c.baseCurrency
                    ? ` · ${fmtMoney(l.amountBase, c.baseCurrency)} at ${Number(l.fxRateClaimDate)}`
                    : ''}
                  {l.receiptFileId ? ' · receipt' : ' · no receipt'}
                  {l.description ? ` · ${l.description}` : ''}
                </Text>
              </div>
              {draft && (
                <ActionIcon
                  size={44}
                  variant="subtle"
                  color="red"
                  aria-label="Remove line"
                  onClick={() =>
                    void api.me
                      .removeLine(c.id, l.id)
                      .then(() => {
                        setRemoveError(null);
                        return refresh();
                      })
                      .catch(setRemoveError)
                  }
                >
                  <IconTrash size={18} />
                </ActionIcon>
              )}
            </Group>
          ))}
        </Stack>
        <ActionError error={removeError} />
      </Card>

      {draft && <AddLineForm claim={c} onAdded={() => void refresh()} />}

      <Group>
        {c.allowedActions.includes('submit') && (
          <Button
            loading={act.busy}
            disabled={c.lines.length === 0}
            onClick={() =>
              void act
                .run('submit')
                .then(() => {
                  notifySuccess('Claim submitted for approval');
                  return refresh();
                })
                .catch(() => undefined)
            }
          >
            Submit claim
          </Button>
        )}
        {c.allowedActions.includes('withdraw') && (
          <Button
            variant="light"
            color="red"
            loading={act.busy}
            onClick={() =>
              void act
                .run('withdraw')
                .then(refresh)
                .catch(() => undefined)
            }
          >
            Withdraw
          </Button>
        )}
      </Group>
      <ActionError error={act.error} />
    </Stack>
  );
}

/** Claim line with a receipt photo (spec UI-25 "claim lines with receipt camera"; FX at claim date by the API). */
function AddLineForm({ claim: c, onAdded }: { claim: ClaimDetail; onAdded: () => void }) {
  const api = useApi();
  const [f, setF] = useState({
    category: 'meals' as ExpenseCategory,
    spendDate: today(),
    amount: '',
    currency: c.baseCurrency,
    description: '',
  });
  const [receipt, setReceipt] = useState<{ id: string; name: string } | null>(null);
  const add = useIdempotentAction((key: string) => {
    const body: LineIn = {
      category: f.category,
      spendDate: f.spendDate,
      amount: f.amount,
      currency: f.currency.trim().toUpperCase(),
      ...(f.description.trim() ? { description: f.description.trim() } : {}),
      ...(receipt ? { receiptFileId: receipt.id } : {}),
    };
    return api.me.addLine(c.id, body, key);
  });
  const set = (k: keyof typeof f, v: string) => {
    setF((x) => ({ ...x, [k]: v }));
    add.reset();
  };
  const save = async () => {
    try {
      await add.run();
      setF((x) => ({ ...x, amount: '', description: '' }));
      setReceipt(null);
      onAdded();
    } catch {
      // shown inline
    }
  };
  return (
    <Card withBorder padding="sm">
      <Title order={2} fz="h4" mb="xs">
        Add a line
      </Title>
      <Stack gap="sm">
        <NativeSelect
          label="Category"
          value={f.category}
          onChange={(e) => set('category', e.currentTarget.value)}
          data={CATEGORIES}
        />
        <TextInput
          label="Date"
          type="date"
          value={f.spendDate}
          onChange={(e) => set('spendDate', e.currentTarget.value)}
        />
        <Group grow>
          <TextInput
            label="Amount"
            inputMode="decimal"
            value={f.amount}
            onChange={(e) => set('amount', e.currentTarget.value.replace(/[^\d.]/g, ''))}
          />
          <TextInput
            label="Currency"
            maxLength={3}
            value={f.currency}
            onChange={(e) => set('currency', e.currentTarget.value)}
          />
        </Group>
        <TextInput
          label="Description"
          value={f.description}
          onChange={(e) => set('description', e.currentTarget.value)}
        />
        {receipt && <Text fz="sm">Receipt ready: {receipt.name}</Text>}
        <PhotoCapture
          owner={`claim:${c.id}`}
          channel="files"
          retentionClass="hr_record"
          label={receipt ? 'Retake receipt' : 'Photo of receipt'}
          onUploaded={async (file) => {
            setReceipt({ id: file.id, name: file.originalName });
            add.reset();
          }}
        />
        <ActionError error={add.error} />
        <Button
          loading={add.busy}
          disabled={!f.amount || f.currency.length !== 3}
          onClick={() => void save()}
        >
          Add line
        </Button>
      </Stack>
    </Card>
  );
}
