import { Button, Checkbox, Code, Group, Select, Stack, Tabs, Text, TextInput } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  DataGrid,
  ErrorAlert,
  formatDateTime,
  formatMoney,
  formatNumber,
  humanize,
  ListPage,
  PageHeader,
  shortId,
  StatusBadge,
} from '../../components/index.js';
import {
  type GroupEnquiry,
  type StockBalance,
  STOCK_STATUSES,
  type StockMovement,
  useInvApi,
} from './api.js';
import { LocationFilter, signed, StatusFilter, useLocationLabel } from './shared.js';

/** SKU codes of a style (from PIM), so balances filtered by style show codes rather than ids. */
function useStyleSkuCodes(styleId: string | null) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['pim', 'style', styleId],
    queryFn: () => api.pim.style(styleId!),
    enabled: !!styleId && can('pim.style.view'),
  });
  return new Map((q.data?.skus ?? []).map((s) => [s.id, s.skuCode]));
}

function StyleFilter({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['pim', 'styles', {}],
    queryFn: () => api.pim.styles(),
    enabled: can('pim.style.view'),
  });
  if (!can('pim.style.view')) return null;
  return (
    <Select
      size="xs"
      label="Style"
      placeholder="Any"
      clearable
      searchable
      data={(q.data ?? []).map((s) => ({ value: s.id, label: `${s.styleCode} · ${s.name}` }))}
      value={value}
      onChange={onChange}
      w={240}
    />
  );
}

function BalancesTab() {
  const inv = useInvApi();
  const loc = useLocationLabel();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [styleId, setStyleId] = useState<string | null>(null);
  const [includeZero, setIncludeZero] = useState(false);
  const codes = useStyleSkuCodes(styleId);
  const filter = {
    locationId: locationId ?? undefined,
    status: status ?? undefined,
    styleId: styleId ?? undefined,
    includeZero: includeZero || undefined,
  };
  const q = useQuery({ queryKey: ['inv', 'stock', filter], queryFn: () => inv.stock(filter) });
  const item = (r: StockBalance) =>
    r.skuId ? (codes.get(r.skuId) ?? shortId(r.skuId)) : `Material ${shortId(r.materialId)}`;
  const columns: Column<StockBalance>[] = [
    { key: 'item', header: 'Item', render: (r) => <Code>{item(r)}</Code>, accessor: item },
    { key: 'location', header: 'Location', accessor: (r) => loc(r.locationId) },
    { key: 'binCode', header: 'Bin' },
    { key: 'stockStatus', header: 'Status', render: (r) => <StatusBadge status={r.stockStatus} /> },
    {
      key: 'qtyOnHand',
      header: 'On hand',
      align: 'right',
      render: (r) => formatNumber(r.qtyOnHand),
      accessor: (r) => Number(r.qtyOnHand),
    },
    {
      key: 'qtyReserved',
      header: 'Reserved',
      align: 'right',
      render: (r) => formatNumber(r.qtyReserved),
      accessor: (r) => Number(r.qtyReserved),
    },
    {
      key: 'qtyFree',
      header: 'Free',
      align: 'right',
      render: (r) => formatNumber(r.qtyFree),
      accessor: (r) => Number(r.qtyFree),
    },
    { key: 'updatedAt', header: 'Last change', render: (r) => formatDateTime(r.updatedAt) },
  ];
  return (
    <Stack gap="xs">
      <Group gap="sm" align="flex-end">
        <LocationFilter value={locationId} onChange={setLocationId} />
        <StatusFilter statuses={STOCK_STATUSES} value={status} onChange={setStatus} />
        <StyleFilter value={styleId} onChange={setStyleId} />
        <Checkbox
          size="xs"
          label="Include zero"
          checked={includeZero}
          onChange={(e) => setIncludeZero(e.currentTarget.checked)}
        />
      </Group>
      <DataGrid
        label="Stock balances"
        rows={q.data}
        loading={q.isPending}
        error={q.error}
        columns={columns}
        rowKey={(r) => r.id}
        emptyText="No stock for these filters."
      />
    </Stack>
  );
}

function GroupEnquiryTab() {
  const inv = useInvApi();
  const [barcode, setBarcode] = useState('');
  const [query, setQuery] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['inv', 'group-enquiry', query],
    queryFn: () => inv.groupEnquiry({ barcode: query! }),
    enabled: !!query,
  });
  const columns: Column<GroupEnquiry['locations'][number]>[] = [
    { key: 'code', header: 'Location', accessor: (r) => `${r.code} · ${r.name}` },
    { key: 'type', header: 'Type', render: (r) => humanize(r.type), accessor: (r) => r.type },
    { key: 'city', header: 'City', accessor: (r) => r.city ?? '' },
    { key: 'available', header: 'Available', align: 'right' },
    { key: 'reserved', header: 'Reserved', align: 'right' },
    { key: 'free', header: 'Free', align: 'right' },
    { key: 'damaged', header: 'Damaged', align: 'right' },
    { key: 'inTransit', header: 'In transit', align: 'right' },
  ];
  return (
    <Stack gap="xs">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(barcode.trim() || null);
        }}
      >
        <Group gap="sm" align="flex-end">
          <TextInput
            size="xs"
            label="Barcode"
            placeholder="Scan or type a barcode"
            value={barcode}
            onChange={(e) => setBarcode(e.currentTarget.value)}
            w={260}
          />
          <Button size="xs" type="submit">
            Find
          </Button>
        </Group>
      </form>
      {q.isError && <ErrorAlert error={q.error} />}
      {q.data && (
        <>
          <Text fz="sm">
            <Code>{q.data.sku.skuCode}</Code> {q.data.sku.styleName ?? ''} · free across the group:{' '}
            <b>{formatNumber(q.data.totalFree)}</b>
          </Text>
          <DataGrid
            label="Group stock"
            rows={q.data.locations}
            columns={columns}
            rowKey={(r) => r.locationId}
            searchable={false}
          />
        </>
      )}
    </Stack>
  );
}

/** Stock enquiry (spec §4.8): balances by location, bin and status; group enquiry for one SKU everywhere. */
export function StockPage() {
  const { can } = useAuth();
  return (
    <Stack gap="xs">
      <PageHeader title="Stock" description="Balances by location, bin and status." />
      <Tabs defaultValue="balances" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="balances">Balances</Tabs.Tab>
          {can('inv.stock.group_enquiry') && <Tabs.Tab value="group">Group enquiry</Tabs.Tab>}
        </Tabs.List>
        <Tabs.Panel value="balances" pt="xs">
          <BalancesTab />
        </Tabs.Panel>
        {can('inv.stock.group_enquiry') && (
          <Tabs.Panel value="group" pt="xs">
            <GroupEnquiryTab />
          </Tabs.Panel>
        )}
      </Tabs>
    </Stack>
  );
}

/** Stock ledger: the newest movements first. */
export function MovementsPage() {
  const inv = useInvApi();
  const loc = useLocationLabel();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [sourceType, setSourceType] = useState('');
  const filter = { locationId: locationId ?? undefined, sourceType: sourceType || undefined };
  const q = useQuery({ queryKey: ['inv', 'movements', filter], queryFn: () => inv.movements(filter) });
  const columns: Column<StockMovement>[] = [
    { key: 'movementNo', header: 'No.', align: 'right', accessor: (r) => Number(r.movementNo) },
    { key: 'postedAt', header: 'Posted', render: (r) => formatDateTime(r.postedAt) },
    {
      key: 'movementType',
      header: 'Type',
      render: (r) => humanize(r.movementType),
      accessor: (r) => r.movementType,
    },
    {
      key: 'item',
      header: 'Item',
      accessor: (r) => (r.skuId ? shortId(r.skuId) : `Material ${shortId(r.materialId)}`),
    },
    { key: 'location', header: 'Location', accessor: (r) => loc(r.locationId) },
    { key: 'stockStatus', header: 'Status', render: (r) => <StatusBadge status={r.stockStatus} /> },
    {
      key: 'qty',
      header: 'Qty',
      align: 'right',
      render: (r) => `${signed(r.qty)} ${r.uom}`,
      accessor: (r) => Number(r.qty),
    },
    {
      key: 'value',
      header: 'Value',
      align: 'right',
      render: (r) => formatMoney(r.value, r.currency),
      accessor: (r) => Number(r.value),
    },
    { key: 'source', header: 'Source', accessor: (r) => `${humanize(r.sourceType)} ${shortId(r.sourceId)}` },
  ];
  return (
    <ListPage
      title="Stock movements"
      description="The stock ledger, newest first (up to 200 rows)."
      label="Stock movements"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => `${r.id}`}
      filters={
        <>
          <LocationFilter value={locationId} onChange={setLocationId} />
          <TextInput
            size="xs"
            label="Source type"
            placeholder="e.g. inv.transfer_order"
            value={sourceType}
            onChange={(e) => setSourceType(e.currentTarget.value)}
          />
        </>
      }
    />
  );
}
