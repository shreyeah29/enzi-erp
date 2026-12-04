import { Alert, Badge, Button, Group, Modal, Stack, Table, Text, UnstyledButton } from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { IncomingTransfer, StoreTransfer } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, fmtDate, PageTitle, QueryState, ScanInput, StatusBadge } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

/**
 * Incoming transfers (spec §10.4 Store ops, §6.6 W6, AC-31): pick a transfer dispatched to this store, scan every
 * unit, then submit the scanned quantities once. Differences are shown before submitting; the API raises a stock
 * difference exception for HO, who resolves it.
 */
export function TransfersPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['inv', 'incoming', device.locationId],
    queryFn: () => api.inv.incomingTransfers(device.locationId),
  });
  if (open) return <ReceiveTransfer id={open} onDone={() => setOpen(null)} />;
  return (
    <>
      <PageTitle title="Incoming transfers" />
      <QueryState q={q}>
        {(rows: IncomingTransfer[]) =>
          rows.length === 0 ? (
            <Text c="dimmed">No transfers are on their way to this store.</Text>
          ) : (
            <Stack gap="xs">
              {rows.map((t) => (
                <UnstyledButton
                  key={t.id}
                  onClick={() => setOpen(t.id)}
                  aria-label={`Receive ${t.transferNo}`}
                  p="sm"
                  style={{ border: '1px solid var(--mantine-color-gray-3)', borderRadius: 8 }}
                >
                  <Group justify="space-between">
                    <div>
                      <Text fw={700}>{t.transferNo}</Text>
                      <Text fz="sm" c="dimmed">
                        {t.transferType.replace(/_/g, ' ')} · dispatched {fmtDate(t.dispatchedAt)}
                      </Text>
                    </div>
                    <StatusBadge status={t.status} />
                  </Group>
                </UnstyledButton>
              ))}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}

function ReceiveTransfer({ id, onDone }: { id: string; onDone: () => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['inv', 'transfer', id], queryFn: () => api.inv.transfer(id) });
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [unknown, setUnknown] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<StoreTransfer | null>(null);
  const submit = useIdempotentAction((key: string, t: StoreTransfer) =>
    api.inv.receiveTransfer(
      t.id,
      t.lines
        .filter((l) => (counts[l.id] ?? 0) > 0 && l.barcode)
        .map((l) => ({ barcode: l.barcode!, qty: counts[l.id]! })),
      key,
    ),
  );

  if (result)
    return (
      <Stack>
        <PageTitle title={`Transfer ${result.transferNo} received`} />
        <Alert color={result.status === 'received' ? 'green' : 'orange'}>
          {result.status === 'received'
            ? 'Every unit was received. The stock is now available at this store.'
            : 'Received with differences. Head office has been told and will resolve them.'}
        </Alert>
        <Button w="fit-content" onClick={onDone}>
          Back to incoming transfers
        </Button>
      </Stack>
    );

  return (
    <QueryState q={q}>
      {(t: StoreTransfer) => {
        const byBarcode = new Map(t.lines.filter((l) => l.barcode).map((l) => [l.barcode!, l]));
        const diffs = t.lines.filter((l) => (counts[l.id] ?? 0) !== (l.qtyDispatched ?? 0));
        const scanned = Object.values(counts).reduce((a, b) => a + b, 0);
        const onScan = (code: string) => {
          const line = byBarcode.get(code);
          if (!line) {
            setUnknown(code);
            return;
          }
          setUnknown(null);
          setCounts((c) => ({ ...c, [line.id]: (c[line.id] ?? 0) + 1 }));
        };
        return (
          <Stack>
            <PageTitle
              title={`Receive ${t.transferNo}`}
              action={
                <Button variant="subtle" onClick={onDone}>
                  Back
                </Button>
              }
            />
            <ScanInput label="Scan each unit" onScan={onScan} autoFocus button="Add" />
            {unknown && (
              <Alert color="red" role="alert" title="Not on this transfer">
                Barcode {unknown} is not on {t.transferNo}. Keep the item aside and tell the Store Manager.
              </Alert>
            )}
            <Table withTableBorder striped aria-label="Transfer lines">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Size</Table.Th>
                  <Table.Th ta="right">Sent</Table.Th>
                  <Table.Th ta="right">Scanned</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {t.lines.map((l) => {
                  const n = counts[l.id] ?? 0;
                  const sent = l.qtyDispatched ?? 0;
                  return (
                    <Table.Tr key={l.id}>
                      <Table.Td>
                        {[l.styleName, l.colourName].filter(Boolean).join(' ') || l.skuCode}
                        <Text fz="xs" c="dimmed">
                          {l.skuCode} · {l.barcode ?? 'no barcode'}
                        </Text>
                      </Table.Td>
                      <Table.Td>{l.sizeCode}</Table.Td>
                      <Table.Td ta="right">{sent}</Table.Td>
                      <Table.Td ta="right">
                        <Badge color={n === sent ? 'green' : n > sent ? 'red' : 'gray'} variant="light">
                          {n}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Button
                          size="xs"
                          variant="subtle"
                          disabled={n === 0}
                          aria-label={`Remove one ${l.skuCode}`}
                          onClick={() => setCounts((c) => ({ ...c, [l.id]: Math.max(0, n - 1) }))}
                        >
                          −1
                        </Button>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
            <Group>
              <Button disabled={scanned === 0} onClick={() => setConfirming(true)}>
                Submit receipt
              </Button>
              <Text fz="sm" c="dimmed">
                {scanned} unit(s) scanned
              </Text>
            </Group>
            <ActionError error={submit.error} />
            <Modal opened={confirming} onClose={() => setConfirming(false)} title={`Submit ${t.transferNo}?`}>
              <Stack>
                {diffs.length === 0 ? (
                  <Text>Every line matches what was sent.</Text>
                ) : (
                  <>
                    <Text>
                      {diffs.length} line(s) differ from what was sent. They will be reported to head office:
                    </Text>
                    <ul>
                      {diffs.map((l) => (
                        <li key={l.id}>
                          {l.skuCode}: sent {l.qtyDispatched ?? 0}, scanned {counts[l.id] ?? 0}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <Text fz="sm" c="dimmed">
                  The receipt is submitted once and cannot be changed afterwards.
                </Text>
                <Button
                  loading={submit.busy}
                  onClick={async () => {
                    try {
                      const r = await submit.run(t);
                      setConfirming(false);
                      setResult(r);
                      notifySuccess(`Transfer ${r.transferNo} received.`);
                      void qc.invalidateQueries({ queryKey: ['inv', 'incoming'] });
                    } catch {
                      setConfirming(false);
                    }
                  }}
                >
                  Submit receipt
                </Button>
              </Stack>
            </Modal>
          </Stack>
        );
      }}
    </QueryState>
  );
}
