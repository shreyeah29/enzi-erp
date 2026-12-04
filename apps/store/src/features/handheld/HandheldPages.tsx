import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  NumberInput,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { BinCount, PickTask, PutawayTask } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, PageTitle, QueryState, ScanInput, StatusBadge } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

/**
 * Handheld screens over the WMS handheld routes (`/store/wms`, spec §7.5, AC-23; §12.2 handheld; UI-14, UI-15):
 * receive by scan, put away, pick and count by bin. Every POST carries an Idempotency-Key; a retry reuses it.
 */

// ---------- receive ----------
export function ReceivePage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [qty, setQty] = useState<string | number>(1);
  const [damaged, setDamaged] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const list = useQuery({
    queryKey: ['wms', 'receipts', device.locationId],
    queryFn: () => api.wms.receipts(device.locationId),
  });
  const scan = useIdempotentAction((key: string, barcode: string) =>
    api.wms.scanReceipt(receiptId!, { barcode, qty: String(qty), damaged }, key),
  );

  return (
    <>
      <PageTitle title="Receive" />
      <QueryState q={list}>
        {(rs) =>
          rs.length === 0 ? (
            <Text c="dimmed">No open receipts at this location.</Text>
          ) : (
            <Stack>
              <Group gap="xs">
                {rs.map((r) => (
                  <Button
                    key={r.id}
                    variant={r.id === receiptId ? 'filled' : 'light'}
                    onClick={() => setReceiptId(r.id)}
                  >
                    {r.receiptNo} · {r.sourceRef ?? r.sourceType}
                  </Button>
                ))}
              </Group>
              {receiptId && (
                <Card withBorder>
                  <Stack>
                    <Group grow>
                      <NumberInput label="Qty per scan" min={1} value={qty} onChange={setQty} />
                      <Checkbox
                        mt="lg"
                        label="Damaged"
                        checked={damaged}
                        onChange={(e) => setDamaged(e.currentTarget.checked)}
                      />
                    </Group>
                    <ScanInput
                      label="Scan item barcode"
                      autoFocus
                      busy={scan.busy}
                      onScan={(b) =>
                        void scan
                          .run(b)
                          .then(() =>
                            setLog((l) => [`${b} × ${qty}${damaged ? ' (damaged)' : ''}`, ...l].slice(0, 20)),
                          )
                          .catch(() => undefined)
                      }
                    />
                    <ActionError error={scan.error} />
                    {log.length > 0 && (
                      <Stack gap={2} aria-label="Scanned">
                        {log.map((l, i) => (
                          <Text key={i} fz="sm">
                            ✔ {l}
                          </Text>
                        ))}
                      </Stack>
                    )}
                  </Stack>
                </Card>
              )}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}

// ---------- putaway and bin move ----------
export function PutawayPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [task, setTask] = useState<PutawayTask | null>(null);
  const q = useQuery({
    queryKey: ['wms', 'putaway', device.locationId],
    queryFn: () => api.wms.putawayTasks(device.locationId),
  });
  return (
    <>
      <PageTitle title="Put away" />
      {task ? (
        <PutawayForm task={task} onDone={() => setTask(null)} />
      ) : (
        <Stack>
          <QueryState q={q}>
            {(tasks) =>
              tasks.length === 0 ? (
                <Text c="dimmed">No open putaway tasks.</Text>
              ) : (
                <Stack gap="xs">
                  {tasks.map((t) => (
                    <Card key={t.id} withBorder padding="sm" component="button" onClick={() => setTask(t)}>
                      <Group justify="space-between">
                        <Text fw={600}>{t.taskNo}</Text>
                        <Badge>{Number(t.qtyOpen)} open</Badge>
                      </Group>
                      <Text fz="sm">
                        From {t.fromBinCode ?? '—'} → suggested {t.suggestedBinCode ?? 'any storage bin'}
                      </Text>
                    </Card>
                  ))}
                </Stack>
              )
            }
          </QueryState>
          <BinMoveForm />
        </Stack>
      )}
    </>
  );
}

function PutawayForm({ task, onDone }: { task: PutawayTask; onDone: () => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const [from, setFrom] = useState(task.fromBinCode ?? '');
  const [barcode, setBarcode] = useState('');
  const [to, setTo] = useState(task.suggestedBinCode ?? '');
  const [qty, setQty] = useState<string | number>(Number(task.qtyOpen));
  const confirm = useIdempotentAction((key: string) =>
    api.wms.confirmPutaway(
      task.id,
      { ...(from ? { fromBinCode: from } : {}), barcode, toBinCode: to, qty: String(qty) },
      key,
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await confirm.run();
      notifySuccess(`Put away ${qty} into ${r.toBinCode ?? to}.`);
      await qc.invalidateQueries({ queryKey: ['wms', 'putaway'] });
      onDone();
    } catch {
      // shown inline
    }
  };
  return (
    <Card withBorder maw={480}>
      <form onSubmit={submit}>
        <Stack>
          <Title order={2} fz="h4">
            {task.taskNo}
          </Title>
          <TextInput
            label="Scan the source bin"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
          />
          <TextInput
            label="Scan the item"
            value={barcode}
            onChange={(e) => setBarcode(e.currentTarget.value)}
            autoFocus
            required
          />
          <TextInput
            label="Scan the destination bin"
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
            required
          />
          <NumberInput label="Quantity" min={1} max={Number(task.qtyOpen)} value={qty} onChange={setQty} />
          <ActionError error={confirm.error} />
          <Group>
            <Button type="submit" loading={confirm.busy} disabled={!barcode.trim() || !to.trim()}>
              Confirm putaway
            </Button>
            <Button variant="default" onClick={onDone}>
              Back
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}

function BinMoveForm() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [barcode, setBarcode] = useState('');
  const [qty, setQty] = useState<string | number>(1);
  const move = useIdempotentAction((key: string) =>
    api.wms.binMove(
      { locationId: device.locationId, fromBinCode: from, toBinCode: to, barcode, qty: String(qty) },
      key,
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await move.run();
      notifySuccess(`Moved ${qty} × ${barcode} from ${from} to ${to}.`);
      setBarcode('');
    } catch {
      // shown inline
    }
  };
  return (
    <Card withBorder maw={480}>
      <form onSubmit={submit}>
        <Stack gap="xs">
          <Title order={2} fz="h5">
            Move between bins
          </Title>
          <TextInput label="From bin" value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
          <TextInput
            label="Item barcode"
            value={barcode}
            onChange={(e) => setBarcode(e.currentTarget.value)}
          />
          <TextInput label="To bin" value={to} onChange={(e) => setTo(e.currentTarget.value)} />
          <NumberInput label="Quantity" min={1} value={qty} onChange={setQty} />
          <ActionError error={move.error} />
          <Button type="submit" loading={move.busy} disabled={!from.trim() || !to.trim() || !barcode.trim()}>
            Move
          </Button>
        </Stack>
      </form>
    </Card>
  );
}

// ---------- picking ----------
export function PickPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [listId, setListId] = useState<string | null>(null);
  const lists = useQuery({
    queryKey: ['wms', 'pick-lists', device.locationId],
    queryFn: () => api.wms.pickLists(device.locationId),
  });
  if (listId) return <PickListView id={listId} onBack={() => setListId(null)} />;
  return (
    <>
      <PageTitle title="Pick" />
      <QueryState q={lists}>
        {(ls) =>
          ls.length === 0 ? (
            <Text c="dimmed">No open pick lists.</Text>
          ) : (
            <Stack gap="xs">
              {ls.map((l) => (
                <Card key={l.id} withBorder padding="sm" component="button" onClick={() => setListId(l.id)}>
                  <Group justify="space-between">
                    <Text fw={600}>{l.pickListNo}</Text>
                    <Group gap="xs">
                      <Badge variant="light">{l.purpose}</Badge>
                      <StatusBadge status={l.status} />
                    </Group>
                  </Group>
                </Card>
              ))}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}

function PickListView({ id, onBack }: { id: string; onBack: () => void }) {
  const api = useApi();
  const q = useQuery({ queryKey: ['wms', 'pick-list', id], queryFn: () => api.wms.pickList(id) });
  const [task, setTask] = useState<PickTask | null>(null);
  return (
    <QueryState q={q}>
      {(pl) => (
        <Stack>
          <PageTitle
            title={`Pick list ${pl.pickListNo}`}
            action={
              <Button variant="default" onClick={onBack}>
                Back
              </Button>
            }
          />
          {task && <PickForm listId={id} task={task} onDone={() => setTask(null)} />}
          <Table striped withTableBorder aria-label="Pick tasks (walk order)">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Bin</Table.Th>
                <Table.Th>SKU</Table.Th>
                <Table.Th ta="right">To pick</Table.Th>
                <Table.Th ta="right">Picked</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {pl.tasks.map((t) => (
                <Table.Tr key={t.id}>
                  <Table.Td>{t.binCode}</Table.Td>
                  <Table.Td>{t.skuCode}</Table.Td>
                  <Table.Td ta="right">{t.qtyToPick}</Table.Td>
                  <Table.Td ta="right">{t.qtyPicked}</Table.Td>
                  <Table.Td>
                    {t.status === 'open' ? (
                      <Button size="xs" onClick={() => setTask(t)}>
                        Pick
                      </Button>
                    ) : (
                      <StatusBadge status={t.status} />
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Stack>
      )}
    </QueryState>
  );
}

function PickForm({ listId, task, onDone }: { listId: string; task: PickTask; onDone: () => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const [bin, setBin] = useState('');
  const [barcode, setBarcode] = useState('');
  const [qty, setQty] = useState<string | number>(task.qtyToPick - task.qtyPicked);
  const pick = useIdempotentAction((key: string) =>
    api.wms.confirmPick(
      listId,
      task.id,
      { binCode: bin.trim(), barcode: barcode.trim(), qty: Number(qty) },
      key,
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await pick.run();
      notifySuccess(`Picked ${qty} from ${bin}.`);
      await qc.invalidateQueries({ queryKey: ['wms', 'pick-list', listId] });
      onDone();
    } catch {
      // shown inline
    }
  };
  return (
    <Card withBorder maw={480}>
      <form onSubmit={submit}>
        <Stack gap="xs">
          <Text fw={600}>
            Go to bin {task.binCode} · {task.skuCode}
          </Text>
          <TextInput
            label="Scan the bin"
            value={bin}
            onChange={(e) => setBin(e.currentTarget.value)}
            autoFocus
          />
          <TextInput
            label="Scan the item"
            value={barcode}
            onChange={(e) => setBarcode(e.currentTarget.value)}
          />
          <NumberInput label="Quantity" min={1} allowDecimal={false} value={qty} onChange={setQty} />
          <ActionError error={pick.error} />
          <Group>
            <Button type="submit" loading={pick.busy} disabled={!bin.trim() || !barcode.trim()}>
              Confirm pick
            </Button>
            <Button variant="default" onClick={onDone}>
              Cancel
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}

// ---------- count by bin ----------
/**
 * Blind count by bin (UI-15, spec §6.12): scan the bin, scan each item (each scan counts one), submit. The expected
 * (snapshot) quantities are never shown to the counter.
 */
export function CountPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [planId, setPlanId] = useState<string | null>(null);
  const [bin, setBin] = useState<BinCount | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const plans = useQuery({
    queryKey: ['inv', 'count-plans', device.locationId],
    queryFn: () => api.wms.countPlans(device.locationId),
  });
  const openBin = useIdempotentAction((_k: string, code: string) => api.wms.binCount(planId!, code));
  const submit = useIdempotentAction((key: string) =>
    api.wms.submitBinCount(
      planId!,
      bin!.bin.code,
      Object.entries(counts).map(([barcode, countedQty]) => ({ barcode, countedQty })),
      key,
    ),
  );

  const onSubmit = async () => {
    try {
      const b = await submit.run();
      notifySuccess(`Bin ${b.bin.code} counted.`);
      setBin(null);
      setCounts({});
    } catch {
      // shown inline
    }
  };

  return (
    <>
      <PageTitle title="Count" />
      <QueryState q={plans}>
        {(ps) =>
          ps.length === 0 ? (
            <Text c="dimmed">No count is in progress at this location.</Text>
          ) : (
            <Stack>
              <Group gap="xs">
                {ps.map((p) => (
                  <Button
                    key={p.id}
                    variant={p.id === planId ? 'filled' : 'light'}
                    onClick={() => {
                      setPlanId(p.id);
                      setBin(null);
                      setCounts({});
                    }}
                  >
                    {p.countNo} · {p.countType}
                  </Button>
                ))}
              </Group>
              {planId && !bin && (
                <>
                  <ScanInput
                    label="Scan the bin"
                    button="Open bin"
                    busy={openBin.busy}
                    autoFocus
                    onScan={(c) =>
                      void openBin
                        .run(c)
                        .then(setBin)
                        .catch(() => undefined)
                    }
                  />
                  <ActionError error={openBin.error} />
                </>
              )}
              {bin && (
                <Card withBorder>
                  <Stack>
                    <Title order={2} fz="h4">
                      Bin {bin.bin.code}
                    </Title>
                    <Text fz="sm" c="dimmed">
                      {bin.lines.length} item lines already listed for this bin. Scan every unit you find.
                    </Text>
                    <ScanInput
                      label="Scan item"
                      button="Count"
                      autoFocus
                      onScan={(b) => setCounts((c) => ({ ...c, [b]: (c[b] ?? 0) + 1 }))}
                    />
                    {Object.keys(counts).length > 0 && (
                      <Table aria-label="Counted in this bin">
                        <Table.Tbody>
                          {Object.entries(counts).map(([b, n]) => (
                            <Table.Tr key={b}>
                              <Table.Td>{b}</Table.Td>
                              <Table.Td>
                                <NumberInput
                                  aria-label={`Count of ${b}`}
                                  min={0}
                                  allowDecimal={false}
                                  value={n}
                                  onChange={(v) => setCounts((c) => ({ ...c, [b]: Number(v) || 0 }))}
                                  w={100}
                                />
                              </Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                    )}
                    <Alert color="gray">
                      Items listed for the bin that you do not scan are not counted yet.
                    </Alert>
                    <ActionError error={submit.error} />
                    <Group>
                      <Button
                        onClick={() => void onSubmit()}
                        loading={submit.busy}
                        disabled={!Object.keys(counts).length}
                      >
                        Submit bin count
                      </Button>
                      <Button variant="default" onClick={() => setBin(null)}>
                        Back
                      </Button>
                    </Group>
                  </Stack>
                </Card>
              )}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}
