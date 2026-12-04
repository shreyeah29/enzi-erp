import {
  ActionIcon,
  Button,
  Group,
  NumberInput,
  Select,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { IconTrash } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { SkuInfo } from '../../api/module-types.js';
import {
  BackButton,
  ErrorAlert,
  humanize,
  notifySuccess,
  PageHeader,
  Section,
} from '../../components/index.js';
import { options, useInvalidate, useLocationOptions } from '../org/hooks.js';
import { useInvApi } from './api.js';
import { useReasonOptions } from './shared.js';
import { skuLabel, SkuScanInput } from './SkuScanInput.js';

/** Transfer types a user may create by hand (TransferIn.transferType, apps/api inv.schemas.ts). */
export const TRANSFER_TYPES = [
  'replenishment',
  'opening_allocation',
  'store_to_store',
  'return_to_warehouse',
  'rto_return',
] as const;

interface TransferLineDraft {
  sku: SkuInfo;
  qty: number | '';
}

/** New transfer (spec §5.10.3): from, to, type and SKU quantities. Saved as a draft for approval. */
export function TransferCreatePage() {
  const inv = useInvApi();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const { options: locations } = useLocationOptions();
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [transferType, setTransferType] = useState<string>('replenishment');
  const [plannedDispatchDate, setPlannedDispatchDate] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<TransferLineDraft[]>([]);
  const [problem, setProblem] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const addSku = (sku: SkuInfo) =>
    setLines((ls) =>
      ls.some((l) => l.sku.id === sku.id)
        ? ls.map((l) => (l.sku.id === sku.id ? { ...l, qty: Number(l.qty || 0) + 1 } : l))
        : [...ls, { sku, qty: 1 }],
    );

  const valid = lines.filter((l) => Number(l.qty) > 0);
  const sameLocation = !!from && from === to;
  const canSubmit = !!from && !!to && !sameLocation && valid.length > 0;

  const submit = async () => {
    setProblem(null);
    setBusy(true);
    try {
      const t = await inv.createTransfer({
        fromLocationId: from,
        toLocationId: to,
        transferType,
        ...(plannedDispatchDate ? { plannedDispatchDate } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        lines: valid.map((l) => ({ skuId: l.sku.id, qty: Number(l.qty) })),
      });
      notifySuccess(`Draft transfer ${t.transferNo} created.`);
      await invalidate(['inv']);
      void navigate({ to: '/inventory/transfers/$id', params: { id: t.id } });
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack>
      <PageHeader
        title="New transfer"
        description="The transfer is saved as a draft; approve it from the transfer page."
        actions={<BackButton to="/inventory/transfers" />}
      />
      {problem !== null && <ErrorAlert error={problem} />}
      <Section title="Header">
        <Group align="flex-end" gap="sm">
          <Select
            label="From"
            size="xs"
            withAsterisk
            searchable
            w={240}
            data={locations}
            value={from}
            onChange={setFrom}
          />
          <Select
            label="To"
            size="xs"
            withAsterisk
            searchable
            w={240}
            data={locations}
            value={to}
            onChange={setTo}
            error={sameLocation ? 'Pick a different location' : undefined}
          />
          <Select
            label="Type"
            size="xs"
            allowDeselect={false}
            data={options(TRANSFER_TYPES, humanize)}
            value={transferType}
            onChange={(v) => setTransferType(v ?? 'replenishment')}
          />
          <TextInput
            label="Planned dispatch"
            size="xs"
            type="date"
            value={plannedDispatchDate}
            onChange={(e) => setPlannedDispatchDate(e.currentTarget.value)}
          />
        </Group>
        <Textarea
          label="Note"
          size="xs"
          autosize
          minRows={1}
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
      </Section>
      <Section title="Lines" actions={<SkuScanInput onSku={addSku} />}>
        {lines.length === 0 ? (
          <Text c="dimmed" fz="sm">
            Scan or type a barcode to add a SKU.
          </Text>
        ) : (
          <Table fz="sm" aria-label="Transfer lines">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>SKU</Table.Th>
                <Table.Th>Quantity</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {lines.map((l, i) => (
                <Table.Tr key={l.sku.id}>
                  <Table.Td>{skuLabel(l.sku)}</Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={100}
                      min={1}
                      allowDecimal={false}
                      aria-label={`Quantity ${l.sku.skuCode}`}
                      value={l.qty}
                      onChange={(v) =>
                        setLines((ls) =>
                          ls.map((x, j) => (j === i ? { ...x, qty: v === '' ? '' : Number(v) } : x)),
                        )
                      }
                    />
                  </Table.Td>
                  <Table.Td>
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={`Remove ${l.sku.skuCode}`}
                      onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>
      <Group>
        <Button loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
          Create draft transfer
        </Button>
      </Group>
    </Stack>
  );
}

const ADJ_STOCK_STATUSES = ['available', 'quarantine', 'damaged'] as const;

interface AdjLineDraft {
  sku: SkuInfo;
  stockStatus: (typeof ADJ_STOCK_STATUSES)[number];
  qtyDelta: number | '';
  note: string;
}

/**
 * Request a stock adjustment (spec §6.12, AC-24): location, reason and signed quantity per SKU. The request goes
 * straight to HO approval; approval posts it.
 */
export function AdjustmentCreatePage() {
  const inv = useInvApi();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const { options: locations } = useLocationOptions();
  const reasons = useReasonOptions('adjustment');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [reasonCode, setReasonCode] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<AdjLineDraft[]>([]);
  const [problem, setProblem] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const addSku = (sku: SkuInfo) =>
    setLines((ls) =>
      ls.some((l) => l.sku.id === sku.id)
        ? ls
        : [...ls, { sku, stockStatus: 'available', qtyDelta: '', note: '' }],
    );
  const patch = (i: number, p: Partial<AdjLineDraft>) =>
    setLines((ls) => ls.map((x, j) => (j === i ? { ...x, ...p } : x)));

  const valid = lines.filter((l) => l.qtyDelta !== '' && Number(l.qtyDelta) !== 0);
  const canSubmit = !!locationId && !!reasonCode && valid.length > 0 && valid.length === lines.length;

  const submit = async () => {
    setProblem(null);
    setBusy(true);
    try {
      const a = await inv.requestAdjustment({
        locationId,
        reasonCode,
        ...(note.trim() ? { note: note.trim() } : {}),
        lines: valid.map((l) => ({
          skuId: l.sku.id,
          stockStatus: l.stockStatus,
          qtyDelta: String(l.qtyDelta),
          ...(l.note.trim() ? { note: l.note.trim() } : {}),
        })),
      });
      notifySuccess(`Adjustment ${a.adjustmentNo} sent for approval.`);
      await invalidate(['inv']);
      void navigate({ to: '/inventory/adjustments/$id', params: { id: a.id } });
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack>
      <PageHeader
        title="Request stock adjustment"
        description="Enter a signed quantity per SKU: + for a gain, − for a loss. HO approval posts the adjustment."
        actions={<BackButton to="/inventory/adjustments" />}
      />
      {problem !== null && <ErrorAlert error={problem} />}
      <Section title="Header">
        <Group align="flex-end" gap="sm">
          <Select
            label="Location"
            size="xs"
            withAsterisk
            searchable
            w={240}
            data={locations}
            value={locationId}
            onChange={setLocationId}
          />
          <Select
            label="Reason"
            size="xs"
            withAsterisk
            searchable
            w={280}
            data={reasons}
            value={reasonCode}
            onChange={setReasonCode}
          />
        </Group>
        <Textarea
          label="Note"
          size="xs"
          autosize
          minRows={1}
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
      </Section>
      <Section title="Lines" actions={<SkuScanInput onSku={addSku} />}>
        {lines.length === 0 ? (
          <Text c="dimmed" fz="sm">
            Scan or type a barcode to add a SKU.
          </Text>
        ) : (
          <Table fz="sm" aria-label="Adjustment lines">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>SKU</Table.Th>
                <Table.Th>Stock status</Table.Th>
                <Table.Th>Quantity (±)</Table.Th>
                <Table.Th>Line note</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {lines.map((l, i) => (
                <Table.Tr key={l.sku.id}>
                  <Table.Td>{skuLabel(l.sku)}</Table.Td>
                  <Table.Td>
                    <Select
                      size="xs"
                      w={130}
                      aria-label={`Stock status ${l.sku.skuCode}`}
                      allowDeselect={false}
                      data={options(ADJ_STOCK_STATUSES, humanize)}
                      value={l.stockStatus}
                      onChange={(v) =>
                        patch(i, { stockStatus: (v ?? 'available') as AdjLineDraft['stockStatus'] })
                      }
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={100}
                      allowDecimal={false}
                      aria-label={`Quantity change ${l.sku.skuCode}`}
                      value={l.qtyDelta}
                      error={l.qtyDelta !== '' && Number(l.qtyDelta) === 0 ? 'Not zero' : undefined}
                      onChange={(v) => patch(i, { qtyDelta: v === '' ? '' : Number(v) })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      aria-label={`Line note ${l.sku.skuCode}`}
                      value={l.note}
                      onChange={(e) => patch(i, { note: e.currentTarget.value })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={`Remove ${l.sku.skuCode}`}
                      onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>
      <Group>
        <Button loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
          Send for approval
        </Button>
      </Group>
    </Stack>
  );
}
