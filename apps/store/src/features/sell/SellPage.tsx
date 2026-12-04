import { ActionIcon, Alert, Button, Grid, Group, Modal, Stack, Table, Text } from '@mantine/core';
import { IconTrash, IconZoomQuestion } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { CompletedSale, Receipt, Sale, Session } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { ConnectivityBanner } from '../../connectivity/ConnectivityProvider.js';
import { ActionError, PageTitle, QueryState, rupees, ScanInput } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';
import { StockEnquiry } from '../stock/StockEnquiry.js';
import { useCurrentSession } from '../session/useSession.js';
import { CheckoutCard } from './CheckoutCard.js';
import { CustomerPanel, useMember } from './CustomerPanel.js';
import { type DocState, usePersistentDoc } from './docStore.js';
import { ReceiptView } from './ReceiptView.js';
import { TenderPanel } from './TenderPanel.js';
import { useCompletion } from './useCompletion.js';

export const saleKey = (id: string | undefined) => ['pos', 'sale', id] as const;

/**
 * POS sell screen (spec §12.4, UI-16; §6.7; §10.3–§10.6). Scan → lines → customer → tenders → COMPLETE → receipt.
 * There is NO discount or price-override control anywhere (AC-27): the unit price always comes from the server.
 */
export function SellPage() {
  const device = useEnrolledDevice();
  const session = useCurrentSession();
  const [doc, setDoc] = usePersistentDoc('sale', device.registerId!);
  const [done, setDone] = useState<CompletedSale | null>(null);

  if (done)
    return (
      <ReceiptView
        saleId={done.id}
        receipt={done.receipt}
        hasCustomer={!!done.customerId}
        onNew={() => {
          setDone(null);
          setDoc(null);
        }}
      />
    );

  return (
    <>
      <ConnectivityBanner />
      <QueryState q={session}>
        {(s) =>
          !s ? (
            <Alert color="yellow" title="No open session">
              <Stack gap="xs">
                <Text fz="sm">Open a session with the cash float before selling.</Text>
                <Button component={Link} to="/session" w="fit-content">
                  Open session
                </Button>
              </Stack>
            </Alert>
          ) : s.status !== 'open' ? (
            <Alert color="yellow" title={`Session ${s.sessionNo} is ${s.status}`}>
              New sales are blocked while the session closes. Finish the close on the Session screen.
            </Alert>
          ) : (
            <Cart session={s} doc={doc} setDoc={setDoc} onDone={setDone} />
          )
        }
      </QueryState>
    </>
  );
}

function Cart({
  session,
  doc,
  setDoc,
  onDone,
}: {
  session: Session;
  doc: DocState | null;
  setDoc: ReturnType<typeof usePersistentDoc>[1];
  onDone: (s: CompletedSale) => void;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const device = useEnrolledDevice();
  const [stockFor, setStockFor] = useState<string | null>(null);
  const [warning, setWarning] = useState<Sale['stockWarning'] | null>(null);
  const saleQ = useQuery({
    queryKey: saleKey(doc?.saleId),
    queryFn: () => api.pos.sale(doc!.saleId),
    enabled: !!doc,
  });
  const sale = saleQ.data;
  const completion = useCompletion('sale', doc, setDoc, onDone);
  const member = useMember(doc?.phone, !!sale?.customerId);

  // A cart that was completed / abandoned elsewhere (or a different session's cart) is not reused.
  useEffect(() => {
    if (
      sale &&
      (sale.status === 'abandoned' ||
        sale.status === 'voided' ||
        sale.sessionId !== session.id ||
        (sale.status === 'cart' && sale.heldAt))
    )
      setDoc(null);
  }, [sale, session.id, setDoc]);

  const add = useIdempotentAction(async (_k: string, barcode: string) => {
    let saleId = doc?.saleId;
    if (!saleId || (sale && sale.status !== 'cart')) {
      const cart = await api.pos.newCart(session.id);
      saleId = cart.id;
      setDoc({ saleId });
      qc.setQueryData(saleKey(saleId), cart);
    }
    return api.pos.addLine(saleId, barcode);
  });
  const remove = useIdempotentAction((_k: string, lineId: string) => api.pos.removeLine(sale!.id, lineId));
  const hold = useIdempotentAction((_k: string) => api.pos.holdSale(sale!.id));
  const recall = useIdempotentAction((_k: string, saleId: string) => api.pos.recallSale(saleId));

  const onHold = async () => {
    try {
      await hold.run();
      setDoc(null);
      setWarning(null);
      void qc.invalidateQueries({ queryKey: ['pos', 'held', session.id] });
    } catch {
      // shown inline
    }
  };
  const onRecall = async (saleId: string) => {
    try {
      const s = await recall.run(saleId);
      qc.setQueryData(saleKey(s.id), s);
      setDoc({ saleId: s.id });
      void qc.invalidateQueries({ queryKey: ['pos', 'held', session.id] });
    } catch {
      // shown inline
    }
  };

  const onScan = async (code: string) => {
    try {
      const s = await add.run(code);
      qc.setQueryData(saleKey(s.id), s);
      setWarning(s.stockWarning ?? null);
    } catch {
      // shown inline
    }
  };

  if (sale?.status === 'completed') return <CompletedElsewhere sale={sale} onNew={() => setDoc(null)} />;

  const liveTenders = (sale?.payments ?? []).some((p) => p.status === 'approved' || p.status === 'pending');

  return (
    <Grid>
      <Grid.Col span={{ base: 12, md: 7 }}>
        <Stack>
          <PageTitle title={sale ? `Sale ${sale.saleNo}` : 'New sale'} />
          <ScanInput label="Scan or enter barcode" onScan={onScan} busy={add.busy} autoFocus />
          <ActionError error={add.error} />
          {warning && (
            <Alert
              color="orange"
              title="Not enough free stock at this store"
              withCloseButton
              onClose={() => setWarning(null)}
            >
              <Group gap="xs">
                <Text fz="sm">
                  Free here: {warning.free}, in the cart: {warning.requested}. The sale is refused at
                  completion if the stock would go negative.
                </Text>
                <Button size="xs" variant="light" onClick={() => setStockFor(warning.skuId)}>
                  Group stock and similar items
                </Button>
              </Group>
            </Alert>
          )}
          {sale && sale.lines.length > 0 ? (
            <Table striped withTableBorder aria-label="Cart lines">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>#</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Size</Table.Th>
                  <Table.Th ta="right">Qty</Table.Th>
                  <Table.Th ta="right">Price</Table.Th>
                  <Table.Th ta="right">Amount</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {sale.lines.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.lineNo}</Table.Td>
                    <Table.Td>
                      {[l.styleName, l.colourName].filter(Boolean).join(' ') || l.skuCode}
                      <Text fz="xs" c="dimmed">
                        {l.skuCode}
                      </Text>
                    </Table.Td>
                    <Table.Td>{l.sizeCode}</Table.Td>
                    <Table.Td ta="right">{l.qty}</Table.Td>
                    <Table.Td ta="right">{rupees(l.unitPrice)}</Table.Td>
                    <Table.Td ta="right">{rupees(l.lineNet)}</Table.Td>
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <ActionIcon
                          variant="subtle"
                          size="lg"
                          aria-label={`Group stock for ${l.skuCode}`}
                          onClick={() => setStockFor(l.skuId)}
                        >
                          <IconZoomQuestion />
                        </ActionIcon>
                        <ActionIcon
                          variant="subtle"
                          color="red"
                          size="lg"
                          aria-label={`Remove ${l.skuCode}`}
                          disabled={liveTenders}
                          loading={remove.busy}
                          onClick={() =>
                            void remove
                              .run(l.id)
                              .then((s) => qc.setQueryData(saleKey(s.id), s))
                              .catch(() => undefined)
                          }
                        >
                          <IconTrash />
                        </ActionIcon>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          ) : (
            <Text c="dimmed">Scan the first item to start a sale.</Text>
          )}
          <ActionError error={remove.error} />
          <ActionError error={hold.error} />
          {sale && !liveTenders && sale.lines.length > 0 && (
            <Group gap="xs">
              <Button variant="light" w="fit-content" loading={hold.busy} onClick={() => void onHold()}>
                Hold cart
              </Button>
              <Button variant="subtle" color="gray" w="fit-content" onClick={() => setDoc(null)}>
                Clear (start a new cart)
              </Button>
            </Group>
          )}
          <HeldCarts
            sessionId={session.id}
            canRecall={!sale || sale.status !== 'cart' || sale.lines.length === 0}
            busy={recall.busy}
            onRecall={(id) => void onRecall(id)}
          />
          <ActionError error={recall.error} />
        </Stack>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 5 }}>
        {sale ? (
          <Stack>
            <CustomerPanel
              sale={sale}
              phone={doc?.phone}
              onPhone={(phone) => setDoc((d) => (d ? { ...d, phone } : d))}
              locked={liveTenders}
            />
            <CheckoutCard sale={sale} completion={completion} />
            {sale.lines.length > 0 && <TenderPanel sale={sale} phone={doc?.phone} member={member.data} />}
          </Stack>
        ) : (
          saleQ.isError && <ActionError error={saleQ.error} />
        )}
      </Grid.Col>
      <Modal opened={!!stockFor} onClose={() => setStockFor(null)} title="Group stock" size="xl">
        {stockFor && <StockEnquiry skuId={stockFor} locationId={device.locationId} />}
      </Modal>
    </Grid>
  );
}

/** Carts on hold in this session (§10.4 cart: hold and recall). Recall needs an empty current cart. */
function HeldCarts({
  sessionId,
  canRecall,
  busy,
  onRecall,
}: {
  sessionId: string;
  canRecall: boolean;
  busy: boolean;
  onRecall: (saleId: string) => void;
}) {
  const api = useApi();
  const q = useQuery({ queryKey: ['pos', 'held', sessionId], queryFn: () => api.pos.heldSales(sessionId) });
  const rows = q.data ?? [];
  if (!rows.length) return null;
  return (
    <Stack gap="xs" aria-label="Held carts" role="region">
      <Text fw={700}>Held carts</Text>
      {!canRecall && (
        <Text fz="sm" c="dimmed">
          Hold or clear the current cart before recalling another.
        </Text>
      )}
      {rows.map((h) => (
        <Group key={h.id} justify="space-between" wrap="nowrap">
          <Text fz="sm">
            {h.saleNo} · {h.itemCount} item(s) · {rupees(h.grossAmount)}
            {h.holdNote ? ` · ${h.holdNote}` : ''}
          </Text>
          <Button
            size="xs"
            variant="light"
            disabled={!canRecall}
            loading={busy}
            aria-label={`Recall ${h.saleNo}`}
            onClick={() => onRecall(h.id)}
          >
            Recall
          </Button>
        </Group>
      ))}
    </Stack>
  );
}

/** The till restarted after the sale completed: show its receipt, then start a new sale. */
function CompletedElsewhere({ sale, onNew }: { sale: Sale; onNew: () => void }) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['pos', 'receipt', sale.id],
    queryFn: () => api.pos.receipt(sale.id),
    enabled: can('pos.sale.view'),
  });
  return (
    <QueryState q={q}>
      {(r: Receipt) => (
        <ReceiptView saleId={sale.id} receipt={r} hasCustomer={!!sale.customerId} onNew={onNew} />
      )}
    </QueryState>
  );
}
