import {
  Alert,
  Button,
  Card,
  Group,
  NumberInput,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { isApiError } from '../../api/client.js';
import type { MemberSummary, Payment, PaymentIn, Sale, TenderType } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { ActionError, isZero, rupees, StatusBadge } from '../../components/ui.js';
import { useStoreCredit } from './CustomerPanel.js';

export const TENDER_LABEL: Record<TenderType, string> = {
  cash: 'Cash',
  card: 'Card',
  upi: 'UPI',
  store_credit: 'Store credit',
  points: 'Points',
};

const live = (p: Payment) => p.status === 'approved' || p.status === 'pending';

/**
 * Tender panel (spec §10.4, §10.6): cash with change due; card and UPI pushed to the terminal and the result reported
 * (approved with the terminal reference, or declined); store credit (when the returns module provides it); points
 * with an OTP to the member's phone. Split tenders in any combination. There is no discount or price control.
 */
export function TenderPanel({
  sale,
  phone,
  member,
}: {
  sale: Sale;
  phone: string | undefined;
  member: MemberSummary | null | undefined;
}) {
  const qc = useQueryClient();
  const [tender, setTender] = useState<TenderType>('cash');
  const due = Number(sale.amountDue);
  const setSale = (s: Sale) => qc.setQueryData(['pos', 'sale', sale.id], s);
  const isMember = !!member?.membership;
  const tenders: TenderType[] = [
    'cash',
    'card',
    'upi',
    'store_credit',
    ...(isMember ? ['points' as const] : []),
  ];

  return (
    <Card withBorder padding="sm">
      <Title order={2} fz="h5" mb="xs">
        Tenders
      </Title>
      <Stack gap="xs">
        <PaymentList sale={sale} onSale={setSale} />
        {due > 0 ? (
          <>
            <SegmentedControl
              aria-label="Tender"
              value={tender}
              onChange={(v) => setTender(v as TenderType)}
              data={tenders.map((t) => ({ value: t, label: TENDER_LABEL[t] }))}
              fullWidth
            />
            {tender === 'cash' && <CashForm sale={sale} onSale={setSale} />}
            {(tender === 'card' || tender === 'upi') && (
              <TerminalForm sale={sale} tender={tender} onSale={setSale} />
            )}
            {tender === 'store_credit' && <StoreCreditForm sale={sale} onSale={setSale} />}
            {tender === 'points' && phone && member && (
              <PointsForm sale={sale} phone={phone} member={member} onSale={setSale} />
            )}
          </>
        ) : (
          sale.lines.length > 0 &&
          isZero(sale.amountDue) && (
            <Text fz="sm" c="green.8" fw={600}>
              Fully tendered.
            </Text>
          )
        )}
      </Stack>
    </Card>
  );
}

function PaymentList({ sale, onSale }: { sale: Sale; onSale: (s: Sale) => void }) {
  const api = useApi();
  const shown = sale.payments.filter((p) => p.status !== 'voided');
  const remove = useIdempotentAction((_k: string, p: Payment) => api.pos.voidPayment(sale.id, p.id));
  if (!shown.length) return null;
  return (
    <>
      <Table aria-label="Tenders taken">
        <Table.Tbody>
          {shown.map((p) => (
            <Table.Tr key={p.id}>
              <Table.Td>
                {TENDER_LABEL[p.tenderType]}
                {p.points ? ` (${p.points} pts)` : ''}
                {p.terminalTxnRef ? ` · ${p.terminalTxnRef}` : ''}
              </Table.Td>
              <Table.Td ta="right">{rupees(p.amount)}</Table.Td>
              <Table.Td>
                <StatusBadge status={p.status} />
              </Table.Td>
              <Table.Td>
                {p.tenderType === 'cash' && !isZero(p.changeAmount) && (
                  <Text fw={700} c="orange.8">
                    Change due {rupees(p.changeAmount)}
                  </Text>
                )}
                {p.status === 'pending' && (p.tenderType === 'card' || p.tenderType === 'upi') && (
                  <TerminalResult sale={sale} payment={p} onSale={onSale} />
                )}
              </Table.Td>
              <Table.Td>
                {live(p) && (
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    loading={remove.busy}
                    onClick={() =>
                      void remove
                        .run(p)
                        .then(onSale)
                        .catch(() => undefined)
                    }
                  >
                    {p.status === 'approved' && (p.tenderType === 'card' || p.tenderType === 'upi')
                      ? 'Void at terminal'
                      : 'Remove'}
                  </Button>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <ActionError error={remove.error} />
    </>
  );
}

function usePay(sale: Sale, onSale: (s: Sale) => void) {
  const api = useApi();
  const pay = useIdempotentAction((key: string, b: PaymentIn) => api.pos.addPayment(sale.id, b, key));
  const run = async (b: PaymentIn) => {
    try {
      onSale(await pay.run(b));
      return true;
    } catch {
      return false;
    }
  };
  return { run, busy: pay.busy, error: pay.error };
}

function CashForm({ sale, onSale }: { sale: Sale; onSale: (s: Sale) => void }) {
  const [tendered, setTendered] = useState<string | number>('');
  const pay = usePay(sale, onSale);
  // Cash rounds the bill to the nearest rupee on the server (§10.6); the change is computed there.
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await pay.run({ tenderType: 'cash', tendered: Number(tendered).toFixed(2) })) setTendered('');
  };
  return (
    <form onSubmit={submit}>
      <Stack gap="xs">
        <Text fz="sm">Due {rupees(sale.amountDue)} (cash is rounded to the rupee)</Text>
        <NumberInput
          label="Cash tendered (₹)"
          min={0}
          decimalScale={2}
          value={tendered}
          onChange={setTendered}
        />
        <ActionError error={pay.error} />
        <Button type="submit" loading={pay.busy} disabled={!(Number(tendered) > 0)}>
          Take cash
        </Button>
      </Stack>
    </form>
  );
}

function TerminalForm({
  sale,
  tender,
  onSale,
}: {
  sale: Sale;
  tender: 'card' | 'upi';
  onSale: (s: Sale) => void;
}) {
  const [amount, setAmount] = useState<string | number>(sale.amountDue);
  const pay = usePay(sale, onSale);
  // [ASM OD-23] No terminal provider is chosen yet: the cashier keys the amount on the terminal and reports the
  // result here (approved with the terminal reference, or declined).
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await pay.run({ tenderType: tender, amount: Number(amount).toFixed(2), status: 'pending' });
  };
  return (
    <form onSubmit={submit}>
      <Stack gap="xs">
        <NumberInput
          label={`${TENDER_LABEL[tender]} amount (₹)`}
          min={0}
          max={Number(sale.amountDue)}
          decimalScale={2}
          value={amount}
          onChange={setAmount}
        />
        <ActionError error={pay.error} />
        <Button type="submit" loading={pay.busy} disabled={!(Number(amount) > 0)}>
          Send to terminal
        </Button>
      </Stack>
    </form>
  );
}

/** Report the terminal result of a pending card / UPI payment (§10.6). */
function TerminalResult({
  sale,
  payment,
  onSale,
}: {
  sale: Sale;
  payment: Payment;
  onSale: (s: Sale) => void;
}) {
  const api = useApi();
  const [ref, setRef] = useState('');
  const [last4, setLast4] = useState('');
  const result = useIdempotentAction((key: string, approved: boolean) =>
    api.pos.paymentResult(
      sale.id,
      payment.id,
      approved
        ? {
            status: 'approved',
            terminalTxnRef: ref.trim(),
            ...(payment.tenderType === 'card' && /^\d{4}$/.test(last4) ? { cardLast4: last4 } : {}),
          }
        : { status: 'declined' },
      key,
    ),
  );
  const send = (approved: boolean) =>
    void result
      .run(approved)
      .then(onSale)
      .catch(() => undefined);
  return (
    <Stack gap={4}>
      <Text fz="xs">Waiting for the terminal…</Text>
      <TextInput
        size="xs"
        label={payment.tenderType === 'upi' ? 'UPI reference (UTR)' : 'Terminal reference'}
        value={ref}
        onChange={(e) => setRef(e.currentTarget.value)}
      />
      {payment.tenderType === 'card' && (
        <TextInput
          size="xs"
          label="Card last 4"
          maxLength={4}
          value={last4}
          onChange={(e) => setLast4(e.currentTarget.value.replace(/\D/g, ''))}
        />
      )}
      <Group gap={4}>
        <Button
          size="xs"
          color="green"
          disabled={!ref.trim()}
          loading={result.busy}
          onClick={() => send(true)}
        >
          Approved
        </Button>
        <Button size="xs" color="red" variant="light" loading={result.busy} onClick={() => send(false)}>
          Declined
        </Button>
      </Group>
      <ActionError error={result.error} />
    </Stack>
  );
}

function StoreCreditForm({ sale, onSale }: { sale: Sale; onSale: (s: Sale) => void }) {
  const [amount, setAmount] = useState<string | number>(sale.amountDue);
  const pay = usePay(sale, onSale);
  const balance = useStoreCredit(sale.customerId);
  const unavailable = isApiError(pay.error) && pay.error.code === 'POS_STORE_CREDIT_UNAVAILABLE';
  if (!sale.customerId) return <Text fz="sm">Attach the customer to use store credit.</Text>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void pay.run({ tenderType: 'store_credit', amount: Number(amount).toFixed(2) });
      }}
    >
      <Stack gap="xs">
        {balance !== null && <Text fz="sm">Balance {rupees(balance)}</Text>}
        <NumberInput
          label="Store credit amount (₹)"
          min={0}
          decimalScale={2}
          value={amount}
          onChange={setAmount}
        />
        {unavailable ? (
          <Alert color="yellow">Store credit cannot be used yet at this store. Use another tender.</Alert>
        ) : (
          <ActionError error={pay.error} />
        )}
        <Button type="submit" loading={pay.busy} disabled={!(Number(amount) > 0)}>
          Use store credit
        </Button>
      </Stack>
    </form>
  );
}

/** Points tender (§6.11): OTP to the member's phone, verified by staff, then the points go on the sale. */
function PointsForm({
  sale,
  phone,
  member,
  onSale,
}: {
  sale: Sale;
  phone: string;
  member: MemberSummary;
  onSale: (s: Sale) => void;
}) {
  const api = useApi();
  const { can } = useAuth();
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [code, setCode] = useState('');
  const [points, setPoints] = useState<string | number>('');
  const otp = useIdempotentAction(() => api.crm.redeemOtp(phone));
  const verify = useIdempotentAction((_k: string, id: string, c: string) => api.crm.verifyOtp(id, c));
  const pay = usePay(sale, onSale);
  const perPoint = Number(member.points?.redeemValuePerPoint ?? 0);
  const balance = member.points?.points ?? 0;

  if (!can('crm.points.redeem')) return <Text fz="sm">You may not redeem points.</Text>;
  if (!challengeId)
    return (
      <Stack gap="xs">
        <Text fz="sm">
          Balance {balance.toLocaleString('en-IN')} points ({rupees(balance * perPoint)}).
        </Text>
        <ActionError error={otp.error} />
        <Button
          loading={otp.busy}
          onClick={() =>
            void otp
              .run()
              .then((c) => setChallengeId(c.challengeId))
              .catch(() => undefined)
          }
        >
          Send OTP to {phone}
        </Button>
      </Stack>
    );
  if (!verified)
    return (
      <Stack gap="xs">
        <TextInput
          label="OTP code from the member"
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.currentTarget.value.replace(/\D/g, ''))}
        />
        <ActionError error={verify.error} />
        <Button
          loading={verify.busy}
          disabled={!/^\d{6}$/.test(code)}
          onClick={() =>
            void verify
              .run(challengeId, code)
              .then(() => setVerified(true))
              .catch(() => undefined)
          }
        >
          Verify OTP
        </Button>
      </Stack>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void pay.run({ tenderType: 'points', points: Number(points), otpChallengeId: challengeId });
      }}
    >
      <Stack gap="xs">
        <NumberInput
          label="Points to redeem"
          min={1}
          max={balance}
          allowDecimal={false}
          value={points}
          onChange={setPoints}
          description={Number(points) > 0 ? `Worth ${rupees(Number(points) * perPoint)}` : undefined}
        />
        <ActionError error={pay.error} />
        <Button type="submit" loading={pay.busy} disabled={!(Number(points) > 0)}>
          Redeem points
        </Button>
      </Stack>
    </form>
  );
}
