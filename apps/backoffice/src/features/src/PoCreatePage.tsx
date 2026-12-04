import {
  ActionIcon,
  Alert,
  Button,
  Card,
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
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { StyleDetail } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  ErrorAlert,
  formatMoney,
  formatNumber,
  humanize,
  isoToday,
  notifySuccess,
  PageHeader,
  Section,
} from '../../components/index.js';
import { SizeColourMatrix } from '../../components/SizeColourMatrix.js';
import { options, useInvalidate } from '../org/hooks.js';

type PoType = 'finished_goods' | 'material' | 'service';

/** One style block of a finished-goods PO: quantities per SKU (colour × size) and a unit price. */
interface StyleBlock {
  styleId: string;
  unitPrice: number | '';
  qty: Record<string, number | ''>;
}
interface MaterialLine {
  materialId: string | null;
  qty: number | '';
  uom: string;
  unitPrice: number | '';
}
interface ServiceLine {
  description: string;
  qty: number | '';
  unitPrice: number | '';
}

/** Matrix payload for one style: one entry per colourway with its ordered sizes (SKUs with qty > 0). */
export function matrixLines(style: StyleDetail, block: StyleBlock, exFactoryDate?: string) {
  return style.colours
    .map((c) => ({
      styleColourId: c.id,
      unitPrice: String(block.unitPrice === '' ? 0 : block.unitPrice),
      ...(exFactoryDate ? { exFactoryDate } : {}),
      sizes: style.skus
        .filter((k) => k.styleColourId === c.id && Number(block.qty[k.id] || 0) > 0)
        .map((k) => ({ skuId: k.id, qty: String(block.qty[k.id]) })),
    }))
    .filter((l) => l.sizes.length > 0);
}

function StyleMatrix({
  styleId,
  block,
  onChange,
  onRemove,
  currency,
}: {
  styleId: string;
  block: StyleBlock;
  onChange: (b: StyleBlock) => void;
  onRemove: () => void;
  currency: string;
}) {
  const api = useApi();
  const q = useQuery({ queryKey: ['pim', 'style', styleId], queryFn: () => api.pim.style(styleId) });
  if (q.isPending) return <Text fz="sm">Loading style…</Text>;
  if (q.isError) return <ErrorAlert error={q.error} />;
  const s = q.data;
  const sizes = new Map<string, number>();
  for (const k of s.skus) sizes.set(k.sizeCode, k.sortOrder);
  const cols = [...sizes.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => ({ key: k, label: k }));
  const rows = s.colours.map((c) => ({ key: c.id, label: `${c.code} · ${c.colourName}` }));
  const sku = (colourId: string, size: string) =>
    s.skus.find((k) => k.styleColourId === colourId && k.sizeCode === size);
  const units = s.skus.reduce((t, k) => t + Number(block.qty[k.id] || 0), 0);
  return (
    <Card withBorder padding="sm">
      <Group justify="space-between" mb="xs">
        <Text fw={600}>
          {s.styleCode} · {s.name}
        </Text>
        <Group gap="xs">
          <NumberInput
            size="xs"
            label="Unit price"
            min={0}
            decimalScale={2}
            w={120}
            value={block.unitPrice}
            onChange={(v) => onChange({ ...block, unitPrice: v === '' ? '' : Number(v) })}
          />
          <ActionIcon variant="subtle" color="red" aria-label={`Remove ${s.styleCode}`} onClick={onRemove}>
            <IconTrash size={16} />
          </ActionIcon>
        </Group>
      </Group>
      <SizeColourMatrix
        label={`Quantities for ${s.styleCode}`}
        rows={rows}
        cols={cols}
        cell={(r, c) => {
          const k = sku(r, c);
          if (!k || k.status !== 'active') return '–';
          return (
            <NumberInput
              size="xs"
              w={70}
              min={0}
              allowDecimal={false}
              hideControls
              aria-label={k.skuCode}
              value={block.qty[k.id] ?? ''}
              onChange={(v) =>
                onChange({ ...block, qty: { ...block.qty, [k.id]: v === '' ? '' : Number(v) } })
              }
            />
          );
        }}
        rowTotal={(r) =>
          formatNumber(
            s.skus.filter((k) => k.styleColourId === r).reduce((t, k) => t + Number(block.qty[k.id] || 0), 0),
          )
        }
      />
      <Text fz="xs" c="dimmed" mt="xs">
        {formatNumber(units)} units · {formatMoney(units * Number(block.unitPrice || 0), currency || 'INR')}
      </Text>
    </Card>
  );
}

/** New PO (UI-07): header, then a colour × size matrix per style, or material / service lines. */
export function PoCreatePage() {
  const api = useApi();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const { can } = useAuth();
  const [poType, setPoType] = useState<PoType>('finished_goods');
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const [contractId, setContractId] = useState<string | null>(null);
  const [shipTo, setShipTo] = useState<string | null>(null);
  const [exFactoryDate, setExFactoryDate] = useState('');
  const [incoterm, setIncoterm] = useState('');
  const [notes, setNotes] = useState('');
  const [blocks, setBlocks] = useState<StyleBlock[]>([]);
  const [addStyle, setAddStyle] = useState<string | null>(null);
  const [materials, setMaterials] = useState<MaterialLine[]>([]);
  const [services, setServices] = useState<ServiceLine[]>([]);
  const [problem, setProblem] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const suppliers = useQuery({
    queryKey: ['src', 'suppliers', { status: 'approved' }],
    queryFn: () => api.src.suppliers({ status: 'approved' }),
  });
  const contracts = useQuery({
    queryKey: ['src', 'contracts', { supplierId, status: 'active' }],
    queryFn: () => api.src.contracts({ supplierId: supplierId!, status: 'active' }),
    enabled: !!supplierId,
  });
  const shipToType = poType === 'finished_goods' ? 'warehouse' : poType === 'material' ? 'supplier_site' : '';
  const locations = useQuery({
    queryKey: ['org', 'locations', { type: shipToType }],
    queryFn: () => api.org.locations(shipToType ? { type: shipToType } : {}),
    enabled: can('org.location.view'),
  });
  const styles = useQuery({
    queryKey: ['pim', 'styles', {}],
    queryFn: () => api.pim.styles(),
    enabled: poType === 'finished_goods',
  });
  const materialList = useQuery({
    queryKey: ['pim', 'materials', {}],
    queryFn: () => api.pim.materials(),
    enabled: poType === 'material',
  });
  const supplier = suppliers.data?.find((s) => s.id === supplierId);
  const currency = supplier?.currency ?? 'INR';

  // Style details are already cached by each StyleMatrix query; fetchQuery reads them back for the payload.
  const qc = useQueryClient();

  const submit = async () => {
    setProblem(null);
    setBusy(true);
    try {
      const matrix = [];
      for (const b of blocks) {
        const s = await qc.fetchQuery({
          queryKey: ['pim', 'style', b.styleId],
          queryFn: () => api.pim.style(b.styleId),
        });
        matrix.push(...matrixLines(s, b, exFactoryDate || undefined));
      }
      const body = {
        poType,
        supplierId,
        shipToLocationId: shipTo,
        ...(contractId ? { contractId } : {}),
        ...(exFactoryDate ? { exFactoryDate } : {}),
        ...(incoterm ? { incoterm } : {}),
        ...(notes ? { notes } : {}),
        poDate: isoToday(),
        matrix: poType === 'finished_goods' ? matrix : [],
        materials:
          poType === 'material'
            ? materials
                .filter((m) => m.materialId && Number(m.qty) > 0)
                .map((m) => ({
                  materialId: m.materialId,
                  qty: String(m.qty),
                  uom: m.uom,
                  unitPrice: String(m.unitPrice || 0),
                  ...(exFactoryDate ? { exFactoryDate } : {}),
                }))
            : [],
        services:
          poType === 'service'
            ? services
                .filter((x) => x.description && Number(x.qty) > 0)
                .map((x) => ({
                  description: x.description,
                  qty: String(x.qty),
                  unitPrice: String(x.unitPrice || 0),
                }))
            : [],
      };
      const po = await api.src.createPo(body);
      notifySuccess(`Draft PO ${po.poNo} created.`);
      await invalidate(['src', 'pos']);
      void navigate({ to: '/sourcing/purchase-orders/$id', params: { id: po.id } });
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack>
      <PageHeader
        title="New purchase order"
        description="The PO is saved as a draft; submit it for approval from the PO page."
        actions={<BackButton to="/sourcing/purchase-orders" />}
      />
      {problem !== null && <ErrorAlert error={problem} />}
      <Section title="Header">
        <Group align="flex-end" gap="sm">
          <Select
            label="Type"
            size="xs"
            data={options(['finished_goods', 'material', 'service'], humanize)}
            value={poType}
            allowDeselect={false}
            onChange={(v) => {
              setPoType((v ?? 'finished_goods') as PoType);
              setShipTo(null);
            }}
          />
          <Select
            label="Supplier"
            size="xs"
            withAsterisk
            searchable
            w={260}
            data={(suppliers.data ?? []).map((s) => ({
              value: s.id,
              label: `${s.supplierCode} · ${s.legalName}`,
            }))}
            value={supplierId}
            onChange={(v) => {
              setSupplierId(v);
              setContractId(null);
            }}
          />
          <Select
            label="Contract"
            size="xs"
            clearable
            disabled={!supplierId}
            data={(contracts.data ?? []).map((c) => ({ value: c.id, label: c.contractNo }))}
            value={contractId}
            onChange={setContractId}
          />
          <Select
            label="Ship to"
            size="xs"
            withAsterisk
            searchable
            w={240}
            data={(locations.data ?? []).map((l) => ({ value: l.id, label: `${l.code} · ${l.name}` }))}
            value={shipTo}
            onChange={setShipTo}
          />
          <TextInput
            label="Ex-factory date"
            size="xs"
            type="date"
            withAsterisk={poType !== 'service'}
            value={exFactoryDate}
            onChange={(e) => setExFactoryDate(e.currentTarget.value)}
          />
          <TextInput
            label="Incoterm"
            size="xs"
            w={90}
            value={incoterm}
            onChange={(e) => setIncoterm(e.currentTarget.value.toUpperCase())}
          />
          <Text fz="xs" c="dimmed">
            Currency {currency}
          </Text>
        </Group>
        <Textarea
          label="Notes"
          size="xs"
          autosize
          minRows={1}
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
        />
      </Section>

      {poType === 'finished_goods' && (
        <Section
          title="Size matrix"
          actions={
            <Group gap="xs" align="flex-end">
              <Select
                size="xs"
                placeholder="Add a style"
                aria-label="Add a style"
                searchable
                w={260}
                data={(styles.data ?? [])
                  .filter((s) => !blocks.some((b) => b.styleId === s.id))
                  .map((s) => ({ value: s.id, label: `${s.styleCode} · ${s.name}` }))}
                value={addStyle}
                onChange={(v) => {
                  if (v) setBlocks((bs) => [...bs, { styleId: v, unitPrice: '', qty: {} }]);
                  setAddStyle(null);
                }}
              />
            </Group>
          }
        >
          {blocks.length === 0 && (
            <Text c="dimmed" fz="sm">
              Add a style to enter quantities by colour and size.
            </Text>
          )}
          {blocks.map((b, i) => (
            <StyleMatrix
              key={b.styleId}
              styleId={b.styleId}
              block={b}
              currency={currency}
              onChange={(nb) => setBlocks((bs) => bs.map((x, j) => (j === i ? nb : x)))}
              onRemove={() => setBlocks((bs) => bs.filter((_, j) => j !== i))}
            />
          ))}
        </Section>
      )}

      {poType === 'material' && (
        <Section
          title="Material lines"
          actions={
            <Button
              size="xs"
              variant="light"
              onClick={() =>
                setMaterials((m) => [...m, { materialId: null, qty: '', uom: '', unitPrice: '' }])
              }
            >
              Add line
            </Button>
          }
        >
          <Table fz="sm" aria-label="Material lines">
            <Table.Tbody>
              {materials.map((m, i) => {
                const set = (p: Partial<MaterialLine>) =>
                  setMaterials((ms) => ms.map((x, j) => (j === i ? { ...x, ...p } : x)));
                return (
                  <Table.Tr key={i}>
                    <Table.Td>
                      <Select
                        size="xs"
                        searchable
                        aria-label="Material"
                        data={(materialList.data ?? []).map((x) => ({
                          value: x.id,
                          label: `${x.materialCode} · ${x.name}`,
                        }))}
                        value={m.materialId}
                        onChange={(v) =>
                          set({
                            materialId: v,
                            uom: materialList.data?.find((x) => x.id === v)?.baseUom ?? m.uom,
                          })
                        }
                      />
                    </Table.Td>
                    <Table.Td>
                      <NumberInput
                        size="xs"
                        aria-label="Quantity"
                        min={0}
                        value={m.qty}
                        onChange={(v) => set({ qty: v === '' ? '' : Number(v) })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <TextInput
                        size="xs"
                        aria-label="UOM"
                        w={70}
                        value={m.uom}
                        onChange={(e) => set({ uom: e.currentTarget.value.toUpperCase() })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <NumberInput
                        size="xs"
                        aria-label="Unit price"
                        min={0}
                        decimalScale={4}
                        value={m.unitPrice}
                        onChange={(v) => set({ unitPrice: v === '' ? '' : Number(v) })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <ActionIcon
                        variant="subtle"
                        color="red"
                        aria-label="Remove line"
                        onClick={() => setMaterials((ms) => ms.filter((_, j) => j !== i))}
                      >
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Section>
      )}

      {poType === 'service' && (
        <Section
          title="Service lines"
          actions={
            <Button
              size="xs"
              variant="light"
              onClick={() => setServices((s) => [...s, { description: '', qty: 1, unitPrice: '' }])}
            >
              Add line
            </Button>
          }
        >
          <Table fz="sm" aria-label="Service lines">
            <Table.Tbody>
              {services.map((x, i) => {
                const set = (p: Partial<ServiceLine>) =>
                  setServices((ss) => ss.map((y, j) => (j === i ? { ...y, ...p } : y)));
                return (
                  <Table.Tr key={i}>
                    <Table.Td>
                      <TextInput
                        size="xs"
                        aria-label="Description"
                        value={x.description}
                        onChange={(e) => set({ description: e.currentTarget.value })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <NumberInput
                        size="xs"
                        aria-label="Quantity"
                        min={0}
                        value={x.qty}
                        onChange={(v) => set({ qty: v === '' ? '' : Number(v) })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <NumberInput
                        size="xs"
                        aria-label="Unit price"
                        min={0}
                        decimalScale={2}
                        value={x.unitPrice}
                        onChange={(v) => set({ unitPrice: v === '' ? '' : Number(v) })}
                      />
                    </Table.Td>
                    <Table.Td>
                      <ActionIcon
                        variant="subtle"
                        color="red"
                        aria-label="Remove line"
                        onClick={() => setServices((ss) => ss.filter((_, j) => j !== i))}
                      >
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Section>
      )}

      {!can('org.location.view') && (
        <Alert color="orange">
          You need location access (org.location.view) to choose a ship-to location.
        </Alert>
      )}
      <Group justify="flex-end">
        <Button loading={busy} disabled={!supplierId || !shipTo} onClick={() => void submit()}>
          Create draft PO
        </Button>
      </Group>
    </Stack>
  );
}
