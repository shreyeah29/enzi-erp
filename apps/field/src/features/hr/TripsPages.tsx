import { Button, Card, Drawer, Group, Stack, Text, TextInput, Title } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { TripDetail } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import {
  ActionError,
  fmtDate,
  fmtMoney,
  PageTitle,
  QueryState,
  StatusBadge,
  today,
} from '../../components/ui.js';

/** UI-25 Trips (spec §4.17, §6.14): my trips and a new trip request. */
export function TripsPage() {
  const api = useApi();
  const q = useQuery({ queryKey: ['me', 'trips'], queryFn: () => api.me.trips() });
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageTitle
        title="My trips"
        action={
          <Button leftSection={<IconPlus size={16} />} onClick={() => setOpen(true)}>
            New trip
          </Button>
        }
      />
      <QueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <Text c="dimmed">No trips yet.</Text>
          ) : (
            <Stack gap="xs">
              {rows.map((t) => (
                <Card key={t.id} withBorder padding="sm" component={Link} to={`/trips/${t.id}`}>
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={600}>{t.tripNo}</Text>
                    <StatusBadge status={t.status} />
                  </Group>
                  <Text fz="sm">
                    {t.destinationCity}, {t.destinationCountry} · {t.purpose}
                  </Text>
                  <Text fz="sm" c="dimmed">
                    {fmtDate(t.startDate)} – {fmtDate(t.endDate)} · allowance{' '}
                    {fmtMoney(t.allowanceAmount, t.currency)}
                  </Text>
                </Card>
              ))}
            </Stack>
          )
        }
      </QueryState>
      <Drawer opened={open} onClose={() => setOpen(false)} position="bottom" size="90%" title="New trip">
        <NewTripForm onDone={() => setOpen(false)} />
      </Drawer>
    </>
  );
}

function NewTripForm({ onDone }: { onDone: () => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [f, setF] = useState({
    purpose: '',
    destinationCountry: '',
    destinationCity: '',
    startDate: today(),
    endDate: today(),
    allowanceAmount: '',
    currency: '',
  });
  const create = useIdempotentAction((key: string) =>
    api.me.createTrip(
      {
        purpose: f.purpose.trim(),
        destinationCountry: f.destinationCountry.trim().toUpperCase(),
        destinationCity: f.destinationCity.trim(),
        startDate: f.startDate,
        endDate: f.endDate,
        allowanceAmount: f.allowanceAmount || '0',
        ...(f.currency.trim() ? { currency: f.currency.trim().toUpperCase() } : {}),
      },
      key,
    ),
  );
  const set = (k: keyof typeof f, v: string) => {
    setF((x) => ({ ...x, [k]: v }));
    create.reset();
  };
  const save = async () => {
    try {
      const t = await create.run();
      await qc.invalidateQueries({ queryKey: ['me', 'trips'] });
      onDone();
      void navigate({ to: '/trips/$id', params: { id: t.id } });
    } catch {
      // shown inline
    }
  };
  return (
    <Stack gap="sm">
      <TextInput
        label="Purpose"
        required
        value={f.purpose}
        onChange={(e) => set('purpose', e.currentTarget.value)}
      />
      <Group grow>
        <TextInput
          label="Country (ISO code)"
          maxLength={2}
          required
          value={f.destinationCountry}
          onChange={(e) => set('destinationCountry', e.currentTarget.value)}
        />
        <TextInput
          label="City"
          required
          value={f.destinationCity}
          onChange={(e) => set('destinationCity', e.currentTarget.value)}
        />
      </Group>
      <Group grow>
        <TextInput
          label="Start"
          type="date"
          value={f.startDate}
          onChange={(e) => set('startDate', e.currentTarget.value)}
        />
        <TextInput
          label="End"
          type="date"
          value={f.endDate}
          onChange={(e) => set('endDate', e.currentTarget.value)}
        />
      </Group>
      <Group grow>
        <TextInput
          label="Allowance"
          inputMode="decimal"
          value={f.allowanceAmount}
          onChange={(e) => set('allowanceAmount', e.currentTarget.value.replace(/[^\d.]/g, ''))}
        />
        <TextInput
          label="Currency"
          description="Blank: your entity's currency"
          maxLength={3}
          value={f.currency}
          onChange={(e) => set('currency', e.currentTarget.value)}
        />
      </Group>
      <ActionError error={create.error} />
      <Button size="md" loading={create.busy} onClick={() => void save()}>
        Save draft trip
      </Button>
    </Stack>
  );
}

export function TripDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const q = useQuery({ queryKey: ['me', 'trip', id], queryFn: () => api.me.trip(id) });
  return <QueryState q={q}>{(t) => <TripDetailView trip={t} />}</QueryState>;
}

const TRIP_ACTIONS: { action: 'submit' | 'cancel' | 'close'; label: string; color?: string }[] = [
  { action: 'submit', label: 'Submit for approval' },
  { action: 'close', label: 'Close trip', color: 'gray' },
  { action: 'cancel', label: 'Cancel trip', color: 'red' },
];

function TripDetailView({ trip: t }: { trip: TripDetail }) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['me'] });
  const act = useIdempotentAction((key: string, action: 'submit' | 'cancel' | 'close') =>
    api.me.tripAction(t.id, action, key),
  );
  const cancelTopup = useIdempotentAction((key: string, topupId: string) => api.me.cancelTopup(topupId, key));
  const [topup, setTopup] = useState({ amount: '', reason: '' });
  const request = useIdempotentAction((key: string) => api.me.requestTopup(t.id, topup, key));

  const canTopup = t.status === 'approved';
  return (
    <Stack>
      <Card withBorder padding="sm">
        <Group justify="space-between" wrap="nowrap">
          <Title order={1} fz="h3">
            {t.tripNo}
          </Title>
          <StatusBadge status={t.status} />
        </Group>
        <Text fz="sm">
          {t.destinationCity}, {t.destinationCountry} · {t.purpose}
        </Text>
        <Text fz="sm" c="dimmed">
          {fmtDate(t.startDate)} – {fmtDate(t.endDate)}
        </Text>
        <Text fz="sm" mt="xs">
          Allowance {fmtMoney(t.allowanceAmount, t.currency)} · approved top-ups{' '}
          {fmtMoney(t.approvedTopups, t.currency)} · cap {fmtMoney(t.cap, t.currency)}
        </Text>
        {t.claimed.map((c) => (
          <Text key={c.currency} fz="sm" c="dimmed">
            Claimed {fmtMoney(c.total, c.currency)} in {c.claims} claim(s)
          </Text>
        ))}
      </Card>
      <Group>
        {TRIP_ACTIONS.filter((a) => t.allowedActions.includes(a.action)).map((a) => (
          <Button
            key={a.action}
            color={a.color}
            variant={a.action === 'submit' ? 'filled' : 'light'}
            loading={act.busy}
            onClick={() =>
              void act
                .run(a.action)
                .then(() => {
                  notifySuccess(
                    `Trip ${a.action === 'submit' ? 'submitted' : a.action === 'close' ? 'closed' : 'cancelled'}`,
                  );
                  return refresh();
                })
                .catch(() => undefined)
            }
          >
            {a.label}
          </Button>
        ))}
      </Group>
      <ActionError error={act.error} />

      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Allowance top-ups
        </Title>
        <Stack gap={4}>
          {t.topups.length === 0 && (
            <Text fz="sm" c="dimmed">
              None requested.
            </Text>
          )}
          {t.topups.map((x) => (
            <Group key={x.id} justify="space-between" wrap="nowrap">
              <div>
                <Text fz="sm">{fmtMoney(x.amount, t.currency)}</Text>
                <Text fz="xs" c="dimmed">
                  {x.reason}
                </Text>
              </div>
              <Group gap={4}>
                <StatusBadge status={x.status} />
                {x.status === 'pending' && (
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    onClick={() =>
                      void cancelTopup
                        .run(x.id)
                        .then(refresh)
                        .catch(() => undefined)
                    }
                  >
                    Cancel
                  </Button>
                )}
              </Group>
            </Group>
          ))}
        </Stack>
        <ActionError error={cancelTopup.error} />
        {canTopup && (
          <Stack gap="xs" mt="sm">
            <Text fz="sm" fw={500}>
              Request a top-up (approved by the Founder)
            </Text>
            <TextInput
              label={`Amount (${t.currency})`}
              inputMode="decimal"
              value={topup.amount}
              onChange={(e) => {
                const v = e.currentTarget.value.replace(/[^\d.]/g, '');
                setTopup((x) => ({ ...x, amount: v }));
                request.reset();
              }}
            />
            <TextInput
              label="Reason"
              value={topup.reason}
              onChange={(e) => {
                const v = e.currentTarget.value;
                setTopup((x) => ({ ...x, reason: v }));
                request.reset();
              }}
            />
            <ActionError error={request.error} />
            <Button
              loading={request.busy}
              disabled={!topup.amount || !topup.reason.trim()}
              onClick={() =>
                void request
                  .run()
                  .then(() => {
                    setTopup({ amount: '', reason: '' });
                    notifySuccess('Top-up requested');
                    return refresh();
                  })
                  .catch(() => undefined)
              }
            >
              Request top-up
            </Button>
          </Stack>
        )}
      </Card>
      <Button component={Link} to="/claims" variant="default">
        Expense claims
      </Button>
    </Stack>
  );
}
