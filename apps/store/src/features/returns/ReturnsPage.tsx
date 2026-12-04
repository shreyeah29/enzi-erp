import {
  Alert,
  Button,
  Card,
  Grid,
  Group,
  NumberInput,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useEffect, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type {
  CompletedSale,
  InspectionOutcome,
  ReasonCode,
  ReturnLineIn,
  Sale,
  SaleLine,
  Session,
} from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { ConnectivityBanner } from '../../connectivity/ConnectivityProvider.js';
import {
  ActionError,
  fmtDate,
  PageTitle,
  QueryState,
  rupees,
  ScanInput,
  StatusBadge,
} from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';
import { useReasonCodes } from '../session/SessionPage.js';
import { useCurrentSession } from '../session/useSession.js';
import { CheckoutCard } from '../sell/CheckoutCard.js';
import { PHONE_RE, useMember } from '../sell/CustomerPanel.js';
import { type DocState, usePersistentDoc } from '../sell/docStore.js';
import { ReceiptView } from '../sell/ReceiptView.js';
import { saleKey } from '../sell/SellPage.js';
import { TenderPanel } from '../sell/TenderPanel.js';
import { useCompletion } from '../sell/useCompletion.js';

/** Seeded `return` reasons (migration 0003), used when the reason list cannot be read. */
const FALLBACK_REASONS: ReasonCode[] = [
  { code: 'SIZE', description: 'Size or fit', requiresNote: false },
  { code: 'DEFECT', description: 'Defective', requiresNote: true },
  { code: 'CHANGED_MIND', description: 'Changed mind', requiresNote: false },
];
const OUTCOMES: { value: InspectionOutcome; label: string }[] = [
  { value: 'resaleable', label: 'Resaleable' },
  { value: 'damaged', label: 'Damaged' },
  { value: 'rejected', label: 'Rejected (no credit)' },
];

/**
 * Store return and exchange (spec §6.10, §10.4): find the original sale (receipt, invoice or phone), choose lines and
 * quantities with a reason and the counter inspection outcome, add replacement items for an exchange, then complete.
 * Refunds always go to store credit (DQ 9.6); a dearer replacement is paid by any tender.
 */
export function ReturnsPage() {
  const device = useEnrolledDevice();
  const session = useCurrentSession();
  const [doc, setDoc] = usePersistentDoc('return', device.registerId!);
  const [done, setDone] = useState<CompletedSale | null>(null);

  if (done)
    return (
      <ReceiptView
        saleId={done.id}
        receipt={done.receipt}
        hasCustomer={!!done.customerId}
        newLabel="New return"
        onNew={() => {
          setDone(null);
          setDoc(null);
        }}
      />
    );

  return (
    <>
      <ConnectivityBanner />
      <PageTitle title="Returns and exchanges" />
      <QueryState q={session}>
        {(s) =>
          !s || s.status !== 'open' ? (
            <Alert color="yellow" title="No open session">
              <Button component={Link} to="/session" w="fit-content">
                Go to Session
              </Button>
            </Alert>
          ) : doc ? (
            <ReturnDoc session={s} doc={doc} setDoc={setDoc} onDone={setDone} />
          ) : (
            <FindSale
              session={s}
              onStarted={(saleId, phone) => setDoc({ saleId, ...(phone ? { phone } : {}) })}
            />
          )
        }
      </QueryState>
    </>
  );
}

function FindSale({
  session,
  onStarted,
}: {
  session: Session;
  onStarted: (id: string, phone?: string) => void;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const device = useEnrolledDevice();
  const [by, setBy] = useState<'receipt' | 'invoice' | 'phone'>('receipt');
  const [query, setQuery] = useState<{ by: string; value: string } | null>(null);
  const [phones, setPhones] = useState<Record<string, string>>({});
  const results = useQuery({
    queryKey: ['pos', 'lookup', query],
    queryFn: () => api.pos.lookup({ [query!.by]: query!.value, locationId: device.locationId }),
    enabled: !!query,
  });
  const start = useIdempotentAction((_k: string, sale: Sale, phone?: string) =>
    api.pos.newReturn({
      sessionId: session.id,
      originalSaleId: sale.id,
      ...(phone ? { phone } : {}),
    }),
  );

  const begin = async (sale: Sale) => {
    const phone = phones[sale.id]?.trim() || (query?.by === 'phone' ? query.value : undefined);
    try {
      const doc = await start.run(sale, sale.customerId ? undefined : phone);
      qc.setQueryData(saleKey(doc.id), doc);
      onStarted(doc.id, phone);
    } catch {
      // shown inline
    }
  };

  return (
    <Stack maw={900}>
      <SegmentedControl
        w="fit-content"
        value={by}
        onChange={(v) => setBy(v as typeof by)}
        data={[
          { value: 'receipt', label: 'Receipt no.' },
          { value: 'invoice', label: 'Invoice no.' },
          { value: 'phone', label: 'Phone' },
        ]}
      />
      <ScanInput
        label={
          by === 'receipt'
            ? 'Scan the receipt barcode'
            : by === 'invoice'
              ? 'Invoice number'
              : 'Customer phone'
        }
        onScan={(value) => setQuery({ by, value })}
        button="Find"
        autoFocus
      />
      <ActionError error={start.error} />
      {query && (
        <QueryState q={results}>
          {(sales) =>
            sales.length === 0 ? (
              <Text c="dimmed">No completed sale found at this store.</Text>
            ) : (
              <Stack>
                {sales.map((s) => (
                  <Card key={s.id} withBorder padding="sm">
                    <Group justify="space-between">
                      <Text fw={600}>
                        {s.saleNo} · {s.invoiceNo ?? ''} · {fmtDate(s.completedAt)}
                      </Text>
                      <Text>{rupees(s.payableAmount)}</Text>
                    </Group>
                    <Text fz="sm" c="dimmed">
                      {s.lines
                        .map((l) => `${l.skuCode} × ${l.qty} (returnable ${l.returnableQty ?? l.qty})`)
                        .join(', ')}
                    </Text>
                    <Group mt="xs" align="flex-end">
                      {!s.customerId && (
                        <TextInput
                          label="Customer phone (required for returns)"
                          value={phones[s.id] ?? (query.by === 'phone' ? query.value : '')}
                          onChange={(e) => {
                            const v = e.currentTarget.value;
                            setPhones((x) => ({ ...x, [s.id]: v }));
                          }}
                        />
                      )}
                      <Button
                        loading={start.busy}
                        disabled={
                          !s.customerId &&
                          !PHONE_RE.test((phones[s.id] ?? (query.by === 'phone' ? query.value : '')).trim())
                        }
                        onClick={() => void begin(s)}
                      >
                        Start return
                      </Button>
                    </Group>
                  </Card>
                ))}
              </Stack>
            )
          }
        </QueryState>
      )}
    </Stack>
  );
}

function ReturnDoc({
  session,
  doc,
  setDoc,
  onDone,
}: {
  session: Session;
  doc: DocState;
  setDoc: ReturnType<typeof usePersistentDoc>[1];
  onDone: (s: CompletedSale) => void;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: saleKey(doc.saleId), queryFn: () => api.pos.sale(doc.saleId) });
  const ret = q.data;
  const orig = useQuery({
    queryKey: saleKey(ret?.originalSaleId ?? undefined),
    queryFn: () => api.pos.sale(ret!.originalSaleId!),
    enabled: !!ret?.originalSaleId,
  });
  const completion = useCompletion('return', doc, setDoc, onDone);
  const member = useMember(doc.phone, !!ret?.customerId);
  const add = useIdempotentAction((_k: string, barcode: string) => api.pos.addLine(doc.saleId, barcode));

  useEffect(() => {
    if (ret && (ret.status !== 'cart' || ret.sessionId !== session.id)) setDoc(null);
  }, [ret, session.id, setDoc]);

  return (
    <QueryState q={q}>
      {(r) => (
        <Grid>
          <Grid.Col span={{ base: 12, md: 7 }}>
            <Stack>
              <Group justify="space-between">
                <Title order={2} fz="h4">
                  {r.saleType === 'exchange' ? 'Exchange' : 'Return'} {r.saleNo}
                </Title>
                <Button variant="subtle" color="gray" onClick={() => setDoc(null)}>
                  Start over
                </Button>
              </Group>
              <QueryState q={orig}>
                {(o) => (
                  <Card withBorder padding="sm">
                    <Text fw={600} mb="xs">
                      Original sale {o.saleNo} {o.invoiceNo ? `· invoice ${o.invoiceNo}` : ''}
                    </Text>
                    <Stack gap="xs">
                      {o.lines
                        .filter((l) => l.qty > 0)
                        .map((l) => (
                          <ReturnLineForm
                            key={l.id}
                            line={l}
                            returned={r.lines
                              .filter((x) => x.returnOfSaleLineId === l.id)
                              .reduce((s, x) => s - x.qty, 0)}
                            onAdded={(s) => qc.setQueryData(saleKey(s.id), s)}
                            returnId={r.id}
                          />
                        ))}
                    </Stack>
                  </Card>
                )}
              </QueryState>
              {r.lines.length > 0 && (
                <Table withTableBorder aria-label="Return and exchange lines">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Item</Table.Th>
                      <Table.Th ta="right">Qty</Table.Th>
                      <Table.Th>Inspection</Table.Th>
                      <Table.Th ta="right">Amount</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {r.lines.map((l) => (
                      <Table.Tr key={l.id}>
                        <Table.Td>
                          {l.skuCode} {l.qty < 0 ? '(returned)' : '(replacement)'}
                        </Table.Td>
                        <Table.Td ta="right">{l.qty}</Table.Td>
                        <Table.Td>
                          {l.inspectionOutcome ? <StatusBadge status={l.inspectionOutcome} /> : '—'}
                        </Table.Td>
                        <Table.Td ta="right">{rupees(l.lineNet)}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
              <ScanInput
                label="Exchange: scan a replacement item"
                onScan={(b) =>
                  void add
                    .run(b)
                    .then((s) => qc.setQueryData(saleKey(s.id), s))
                    .catch(() => undefined)
                }
                busy={add.busy}
              />
              <ActionError error={add.error} />
            </Stack>
          </Grid.Col>
          <Grid.Col span={{ base: 12, md: 5 }}>
            <Stack>
              <CheckoutCard sale={r} completion={completion} label="Complete return" />
              {Number(r.amountDue) > 0 && <TenderPanel sale={r} phone={doc.phone} member={member.data} />}
            </Stack>
          </Grid.Col>
        </Grid>
      )}
    </QueryState>
  );
}

function ReturnLineForm({
  line,
  returned,
  returnId,
  onAdded,
}: {
  line: SaleLine;
  returned: number;
  returnId: string;
  onAdded: (s: Sale) => void;
}) {
  const api = useApi();
  const reasons = useReasonCodes('return', FALLBACK_REASONS);
  const [qty, setQty] = useState<string | number>(1);
  const [reason, setReason] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<InspectionOutcome | null>(null);
  const [note, setNote] = useState('');
  const add = useIdempotentAction((key: string, b: ReturnLineIn) => api.pos.addReturnLine(returnId, b, key));
  const left = line.qty - returned;
  const needsNote = reasons.find((r) => r.code === reason)?.requiresNote ?? false;
  const ok =
    Number(qty) >= 1 && Number(qty) <= left && !!reason && !!outcome && (!needsNote || !!note.trim());

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    try {
      onAdded(
        await add.run({
          originalSaleLineId: line.id,
          qty: Number(qty),
          reasonCode: reason!,
          inspectionOutcome: outcome!,
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      );
      setReason(null);
      setOutcome(null);
      setNote('');
    } catch {
      // shown inline
    }
  };

  return (
    <form onSubmit={submit}>
      <Text fz="sm" fw={600}>
        {[line.styleName, line.colourName, line.sizeCode].filter(Boolean).join(' · ') || line.skuCode} · sold{' '}
        {line.qty} at {rupees(line.unitPrice)}
        {returned ? ` · in this return ${returned}` : ''}
      </Text>
      {left <= 0 ? (
        <Text fz="xs" c="dimmed">
          Nothing more to return on this line.
        </Text>
      ) : (
        <Group align="flex-end" gap="xs">
          <NumberInput
            label="Qty"
            min={1}
            max={left}
            allowDecimal={false}
            value={qty}
            onChange={setQty}
            w={80}
          />
          <Select
            label="Reason"
            data={reasons.map((r) => ({ value: r.code, label: r.description }))}
            value={reason}
            onChange={setReason}
            w={170}
          />
          <Select
            label="Inspection"
            data={OUTCOMES}
            value={outcome}
            onChange={(v) => setOutcome(v as InspectionOutcome | null)}
            w={190}
          />
          <TextInput
            label={needsNote ? 'Note (required)' : 'Note'}
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            w={170}
          />
          <Button type="submit" loading={add.busy} disabled={!ok}>
            Add to return
          </Button>
        </Group>
      )}
      <ActionError error={add.error} />
    </form>
  );
}
