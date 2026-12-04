import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useMemo, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import {
  type CloseReason,
  COUNTED_TENDERS,
  type CountedTender,
  type ReasonCode,
  type Session,
} from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';
import { notifySuccess } from '../../components/notify.js';
import {
  ActionError,
  fmtDate,
  isZero,
  PageTitle,
  QueryState,
  rupees,
  StatusBadge,
} from '../../components/ui.js';
import { sessionKey, useCurrentSession } from './useSession.js';

const TENDER_LABEL: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  upi: 'UPI',
  store_credit: 'Store credit',
  points: 'Points',
};
/** Indian notes and coins for the cash count (§6.13 "cash, by denomination"). */
const DENOMINATIONS = ['500', '200', '100', '50', '20', '10', '5', '2', '1'];

/** Seeded `cash_difference` reasons (migrations 0003, 0017), used when the reason list cannot be read. */
const FALLBACK_REASONS: ReasonCode[] = [
  { code: 'SHORT', description: 'Cash short', requiresNote: true },
  { code: 'EXCESS', description: 'Cash excess', requiresNote: true },
  { code: 'TERMINAL', description: 'Card / UPI batch mismatch', requiresNote: true },
  { code: 'COUNT', description: 'Counting difference', requiresNote: true },
];

export function useReasonCodes(domain: string, fallback: ReasonCode[]) {
  const api = useApi();
  const q = useQuery({
    queryKey: ['reason-codes', domain],
    queryFn: () => api.reasonCodes(domain),
    staleTime: 10 * 60_000,
    retry: false,
  });
  return q.data?.length ? q.data : fallback;
}

/** Session manager (spec §10.4, §6.13, UI-17): open with a float; close with a blind count, then differences. */
export function SessionPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const current = useCurrentSession();
  const [closed, setClosed] = useState<Session | null>(null);
  const id = current.data?.id;
  const detail = useQuery({
    queryKey: ['pos', 'session', id],
    queryFn: () => api.pos.session(id!),
    enabled: !!id,
  });

  if (closed) return <ClosedResult session={closed} onDone={() => setClosed(null)} />;

  return (
    <>
      <PageTitle title="Session" />
      <QueryState q={current}>
        {(s) =>
          !s ? (
            <OpenSessionForm registerId={device.registerId!} />
          ) : (
            <QueryState q={detail}>
              {(d) =>
                d.status === 'open' ? (
                  <OpenSession session={d} />
                ) : !d.countsSubmittedAt ? (
                  <BlindCount session={d} />
                ) : (
                  <Differences session={d} onClosed={setClosed} />
                )
              }
            </QueryState>
          )
        }
      </QueryState>
    </>
  );
}

function OpenSessionForm({ registerId }: { registerId: string }) {
  const api = useApi();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [float, setFloat] = useState<string | number>('');
  const open = useIdempotentAction((key: string, amount: string) =>
    api.pos.openSession(registerId, amount, key),
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const s = await open.run(Number(float).toFixed(2));
      qc.setQueryData(sessionKey(registerId), s);
      notifySuccess(`Session ${s.sessionNo} is open.`);
    } catch {
      // shown inline
    }
  };
  if (!can('pos.session.open'))
    return <Alert color="yellow">No session is open on this register, and you may not open one.</Alert>;
  return (
    <Card withBorder maw={420}>
      <form onSubmit={submit}>
        <Stack>
          <Title order={2} fz="h4">
            Open a session
          </Title>
          <Text fz="sm" c="dimmed">
            Count the cash float in the drawer and enter it.
          </Text>
          <NumberInput
            label="Opening float (₹)"
            min={0}
            decimalScale={2}
            value={float}
            onChange={setFloat}
            required
            autoFocus
          />
          <ActionError error={open.error} />
          <Button type="submit" loading={open.busy} disabled={float === '' || Number(float) < 0}>
            Open session
          </Button>
        </Stack>
      </form>
    </Card>
  );
}

function OpenSession({ session }: { session: Session }) {
  const api = useApi();
  const qc = useQueryClient();
  const { can } = useAuth();
  const start = useIdempotentAction(() => api.pos.startClose(session.id));
  const [confirming, setConfirming] = useState(false);

  const startClose = async () => {
    try {
      const s = await start.run();
      qc.setQueryData(['pos', 'session', session.id], s);
      qc.setQueryData(sessionKey(session.registerId), s);
    } catch {
      // shown inline
    }
  };

  return (
    <Stack maw={560}>
      <Card withBorder>
        <Group justify="space-between">
          <Text fw={700}>Session {session.sessionNo}</Text>
          <StatusBadge status={session.status} />
        </Group>
        <Text fz="sm">Business date {fmtDate(session.businessDate)}</Text>
        <Text fz="sm">Opening float {rupees(session.openingFloat)}</Text>
        <Text fz="sm">Completed sales {session.completedSales ?? 0}</Text>
      </Card>
      <Button component={Link} to="/sell" size="lg">
        Go to Sell
      </Button>
      {can('pos.session.close') &&
        (confirming ? (
          <Alert color="yellow" title="Start closing this session?">
            <Stack gap="xs">
              <Text fz="sm">
                New sales are blocked and open carts without a tender are abandoned. Then you count each
                tender.
              </Text>
              <ActionError error={start.error} />
              <Group>
                <Button color="orange" loading={start.busy} onClick={() => void startClose()}>
                  Start close
                </Button>
                <Button variant="default" onClick={() => setConfirming(false)}>
                  Keep selling
                </Button>
              </Group>
            </Stack>
          </Alert>
        ) : (
          <Button variant="light" color="orange" onClick={() => setConfirming(true)}>
            Close session
          </Button>
        ))}
    </Stack>
  );
}

/**
 * Blind count (AC-29): the cashier enters what was counted per tender. Expected amounts are NOT requested or shown
 * until the count is submitted; the API also refuses them before that (POS_COUNT_NOT_SUBMITTED).
 */
export function BlindCount({ session }: { session: Session }) {
  const api = useApi();
  const qc = useQueryClient();
  const [denoms, setDenoms] = useState<Record<string, number>>({});
  const [card, setCard] = useState<string | number>('');
  const [upi, setUpi] = useState<string | number>('');
  const cash = useMemo(
    () => Object.entries(denoms).reduce((s, [d, n]) => s + Number(d) * (n || 0), 0),
    [denoms],
  );
  const submit = useIdempotentAction((key: string, counts: Parameters<typeof api.pos.submitCounts>[1]) =>
    api.pos.submitCounts(session.id, counts, key),
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const denominations = Object.fromEntries(Object.entries(denoms).filter(([, n]) => n > 0));
    try {
      const s = await submit.run([
        { tenderType: 'cash', countedAmount: cash.toFixed(2), denominations },
        { tenderType: 'card', countedAmount: Number(card || 0).toFixed(2) },
        { tenderType: 'upi', countedAmount: Number(upi || 0).toFixed(2) },
      ]);
      qc.setQueryData(['pos', 'session', session.id], s);
    } catch {
      // shown inline
    }
  };

  return (
    <Card withBorder maw={640}>
      <form onSubmit={onSubmit}>
        <Stack>
          <Group justify="space-between">
            <Title order={2} fz="h4">
              Blind count · Session {session.sessionNo}
            </Title>
            <StatusBadge status={session.status} />
          </Group>
          <Text fz="sm" c="dimmed">
            Count each tender and enter what you counted. The expected amounts are shown after you submit.
          </Text>
          <Text fw={600}>Cash by denomination</Text>
          <SimpleGrid cols={{ base: 3, sm: 5 }}>
            {DENOMINATIONS.map((d) => (
              <NumberInput
                key={d}
                label={`₹${d} ×`}
                min={0}
                allowDecimal={false}
                value={denoms[d] ?? ''}
                onChange={(v) => setDenoms((x) => ({ ...x, [d]: Number(v) || 0 }))}
              />
            ))}
          </SimpleGrid>
          <Text>
            Cash counted: <b>{rupees(cash)}</b>
          </Text>
          <Group grow>
            <NumberInput
              label="Card: terminal batch total (₹)"
              min={0}
              decimalScale={2}
              value={card}
              onChange={setCard}
            />
            <NumberInput
              label="UPI: terminal batch total (₹)"
              min={0}
              decimalScale={2}
              value={upi}
              onChange={setUpi}
            />
          </Group>
          <Text fz="xs" c="dimmed">
            Store credit and points are system tenders and are not counted.
          </Text>
          <ActionError error={submit.error} />
          <Button type="submit" loading={submit.busy}>
            Submit count
          </Button>
        </Stack>
      </form>
    </Card>
  );
}

/** After the blind count: expected, counted and difference per tender, and a reason for every difference (AC-29). */
export function Differences({ session, onClosed }: { session: Session; onClosed: (s: Session) => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const reasons = useReasonCodes('cash_difference', FALLBACK_REASONS);
  const counts = session.counts ?? [];
  const differing = counts.filter(
    (c) => !isZero(c.difference) && COUNTED_TENDERS.includes(c.tenderType as CountedTender),
  );
  const [given, setGiven] = useState<Record<string, { reasonCode: string | null; note: string }>>({});
  const close = useIdempotentAction((key: string, r: CloseReason[]) =>
    api.pos.closeSession(session.id, r, key),
  );

  const needsNote = (code: string | null) => reasons.find((r) => r.code === code)?.requiresNote ?? true;
  const missing = differing.filter((c) => {
    const g = given[c.tenderType];
    return !g?.reasonCode || (needsNote(g.reasonCode) && !g.note.trim());
  });

  const onClose = async () => {
    const body: CloseReason[] = differing.map((c) => ({
      tenderType: c.tenderType as CountedTender,
      reasonCode: given[c.tenderType]!.reasonCode!,
      ...(given[c.tenderType]!.note.trim() ? { note: given[c.tenderType]!.note.trim() } : {}),
    }));
    try {
      const s = await close.run(body);
      qc.setQueryData(sessionKey(session.registerId), null);
      onClosed(s);
    } catch {
      // shown inline
    }
  };

  return (
    <Stack maw={760}>
      <Title order={2} fz="h4">
        Count result · Session {session.sessionNo}
      </Title>
      <Table withTableBorder aria-label="Expected and counted per tender">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Tender</Table.Th>
            <Table.Th ta="right">Expected</Table.Th>
            <Table.Th ta="right">Counted</Table.Th>
            <Table.Th ta="right">Difference</Table.Th>
            <Table.Th>Reason</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {counts.map((c) => {
            const diff = !isZero(c.difference);
            const counted = COUNTED_TENDERS.includes(c.tenderType as CountedTender);
            const g = given[c.tenderType] ?? { reasonCode: null, note: '' };
            return (
              <Table.Tr key={c.tenderType}>
                <Table.Td>{TENDER_LABEL[c.tenderType] ?? c.tenderType}</Table.Td>
                <Table.Td ta="right">{rupees(c.expectedAmount)}</Table.Td>
                <Table.Td ta="right">{rupees(c.countedAmount)}</Table.Td>
                <Table.Td ta="right">
                  {diff ? (
                    <Badge color="red" variant="light">
                      {rupees(c.difference)}
                    </Badge>
                  ) : (
                    rupees(c.difference)
                  )}
                </Table.Td>
                <Table.Td>
                  {diff && counted ? (
                    <Stack gap={4}>
                      <Select
                        aria-label={`Reason for ${TENDER_LABEL[c.tenderType]} difference`}
                        placeholder="Reason (required)"
                        data={reasons.map((r) => ({ value: r.code, label: r.description }))}
                        value={g.reasonCode}
                        onChange={(v) => setGiven((x) => ({ ...x, [c.tenderType]: { ...g, reasonCode: v } }))}
                        size="sm"
                      />
                      <TextInput
                        aria-label={`Note for ${TENDER_LABEL[c.tenderType]} difference`}
                        placeholder="Note"
                        value={g.note}
                        onChange={(e) => {
                          const note = e.currentTarget.value;
                          setGiven((x) => ({ ...x, [c.tenderType]: { ...g, note } }));
                        }}
                        size="sm"
                      />
                    </Stack>
                  ) : (
                    '—'
                  )}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      {differing.length > 0 && (
        <Alert color="yellow">
          Every difference needs a reason and a note. The result goes to HO, and a difference raises an
          exception.
        </Alert>
      )}
      <ActionError error={close.error} />
      <Button onClick={() => void onClose()} loading={close.busy} disabled={missing.length > 0}>
        Close session
      </Button>
    </Stack>
  );
}

function ClosedResult({ session, onDone }: { session: Session; onDone: () => void }) {
  return (
    <Stack maw={560}>
      <PageTitle title="Session closed" />
      <div className="receipt" aria-label="Settlement slip">
        <div>SETTLEMENT SLIP · {session.sessionNo}</div>
        <div>Business date {fmtDate(session.businessDate)}</div>
        <div>Opening float {rupees(session.openingFloat)}</div>
        <table>
          <tbody>
            {(session.counts ?? []).map((c) => (
              <tr key={c.tenderType}>
                <td>{TENDER_LABEL[c.tenderType] ?? c.tenderType}</td>
                <td className="num">{rupees(c.countedAmount)}</td>
                <td className="num">{rupees(c.difference)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div>Total difference {rupees(session.totalDifference ?? '0')}</div>
      </div>
      <Group>
        <Button variant="default" onClick={() => window.print()}>
          Print slip
        </Button>
        <Button onClick={onDone}>Done</Button>
      </Group>
    </Stack>
  );
}
