import {
  Alert,
  Anchor,
  Button,
  Code,
  Drawer,
  Group,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
} from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { PriceChange } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  describeError,
  formatDate,
  formatMoney,
  humanize,
  isoToday,
  ListPage,
  notifySuccess,
  shortId,
  StatusBadge,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';

const STATUSES = ['pending_approval', 'approved', 'rejected', 'cancelled', 'draft'];
const MONEY = /^\d+(\.\d{1,4})?$/;

/** Price change documents: proposed by merchandising, applied only after PRICE_CHANGE approval. */
export function PriceChangesPage() {
  const api = useApi();
  const { can } = useAuth();
  const [status, setStatus] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);
  const q = useQuery({
    queryKey: ['pim', 'price-changes', status],
    queryFn: () => api.pim.priceChanges(status ?? undefined),
  });
  const detail = useQuery({
    queryKey: ['pim', 'price-change', selectedId],
    queryFn: () => api.pim.priceChange(selectedId!),
    enabled: !!selectedId,
  });

  const columns: Column<PriceChange>[] = [
    { key: 'docNo', header: 'Document', render: (r) => <Code>{r.docNo}</Code>, accessor: (r) => r.docNo },
    { key: 'priceListCode', header: 'Price list' },
    {
      key: 'validFrom',
      header: 'Valid from',
      render: (r) => formatDate(r.validFrom),
      accessor: (r) => r.validFrom,
    },
    { key: 'lineCount', header: 'Lines', align: 'right', accessor: (r) => r.lineCount ?? 0 },
    { key: 'reason', header: 'Reason', accessor: (r) => r.reason ?? '' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  const d = detail.data;

  return (
    <ListPage
      title="Price changes"
      description="Retail and member price changes. They take effect only after approval."
      label="Price changes"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setSelectedId(r.id)}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
          value={status}
          onChange={setStatus}
        />
      }
      actions={
        can('pim.price.propose') && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setProposing(true)}>
            Propose price change
          </Button>
        )
      }
    >
      <Drawer
        opened={selectedId !== null}
        onClose={() => setSelectedId(null)}
        title={d ? `Price change ${d.docNo}` : 'Price change'}
        position="right"
        size="lg"
      >
        {d && (
          <Stack>
            <Group gap="xs">
              <StatusBadge status={d.status} />
              <Text fz="sm">
                {d.priceListCode} · valid from {formatDate(d.validFrom)}
              </Text>
            </Group>
            {d.reason && <Text fz="sm">{d.reason}</Text>}
            {d.approvalRequestId && (
              <Anchor component={Link} to={`/approvals/${d.approvalRequestId}`} fz="sm">
                Open approval request
              </Anchor>
            )}
            <Table fz="sm" withTableBorder striped aria-label="Price change lines">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>#</Table.Th>
                  <Table.Th>Level</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th style={{ textAlign: 'right' }}>Price</Table.Th>
                  <Table.Th style={{ textAlign: 'right' }}>MRP</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {d.lines.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.lineNo}</Table.Td>
                    <Table.Td>{l.skuId ? 'SKU' : 'Colourway'}</Table.Td>
                    <Table.Td>
                      <Code>{shortId(l.skuId ?? l.styleColourId)}</Code>
                    </Table.Td>
                    <Table.Td style={{ textAlign: 'right' }}>{formatMoney(l.price)}</Table.Td>
                    <Table.Td style={{ textAlign: 'right' }}>{formatMoney(l.mrp)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Stack>
        )}
      </Drawer>
      <ProposePriceChange opened={proposing} onClose={() => setProposing(false)} />
    </ListPage>
  );
}

interface LineDraft {
  price: string;
  mrp: string;
}

/** Propose new prices for the colourways of one style; submitting raises the approval request. */
export function ProposePriceChange({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const api = useApi();
  const invalidate = useInvalidate();
  const [priceList, setPriceList] = useState<string | null>('RETAIL_INR');
  const [validFrom, setValidFrom] = useState(isoToday());
  const [reason, setReason] = useState('');
  const [styleId, setStyleId] = useState<string | null>(null);
  const [lines, setLines] = useState<Record<string, LineDraft>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const styles = useQuery({
    queryKey: ['pim', 'styles', {}],
    queryFn: () => api.pim.styles(),
    enabled: opened,
  });
  const style = useQuery({
    queryKey: ['pim', 'style', styleId],
    queryFn: () => api.pim.style(styleId!),
    enabled: !!styleId,
  });

  const set = (id: string, k: keyof LineDraft, v: string) =>
    setLines((l) => ({ ...l, [id]: { price: '', mrp: '', ...l[id], [k]: v } }));

  const submit = async () => {
    setError(null);
    const out = Object.entries(lines)
      .filter(([, l]) => l.price.trim())
      .map(([styleColourId, l]) => ({
        styleColourId,
        price: l.price.trim(),
        ...(l.mrp.trim() ? { mrp: l.mrp.trim() } : {}),
      }));
    if (!out.length) return setError('Enter a price for at least one colourway.');
    const bad = out.find((l) => !MONEY.test(l.price) || (l.mrp && !MONEY.test(l.mrp)));
    if (bad) return setError('Prices must be positive numbers with up to 4 decimals.');
    const low = out.find((l) => l.mrp && Number(l.mrp) < Number(l.price));
    if (low) return setError('MRP cannot be lower than the price.');
    setBusy(true);
    try {
      const pc = await api.pim.proposePriceChange({
        priceList,
        validFrom,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        lines: out,
      });
      notifySuccess(`${pc.docNo} sent for approval.`, 'Price change proposed');
      await invalidate(['pim', 'price-changes'], ['approvals']);
      setLines({});
      setStyleId(null);
      setReason('');
      onClose();
    } catch (e) {
      const dd = describeError(e);
      setError(dd.code ? `${dd.title} (${dd.code})${dd.message ? `: ${dd.message}` : ''}` : dd.title);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer opened={opened} onClose={onClose} title="Propose price change" position="right" size="lg">
      <Stack>
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <Group grow>
          <Select
            label="Price list"
            data={[
              { value: 'RETAIL_INR', label: 'Retail (INR)' },
              { value: 'MEMBER_INR', label: 'Member (INR)' },
            ]}
            value={priceList}
            onChange={setPriceList}
            allowDeselect={false}
          />
          <TextInput
            label="Valid from"
            type="date"
            value={validFrom}
            onChange={(e) => setValidFrom(e.currentTarget.value)}
          />
        </Group>
        <Textarea
          label="Reason"
          autosize
          minRows={2}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <Select
          label="Style"
          placeholder="Search styles"
          searchable
          data={(styles.data ?? []).map((s) => ({ value: s.id, label: `${s.styleCode} · ${s.name}` }))}
          value={styleId}
          onChange={(v) => {
            setStyleId(v);
            setLines({});
          }}
        />
        {style.data && (
          <Table fz="sm" withTableBorder aria-label="Colourway prices">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Colourway</Table.Th>
                <Table.Th>Price (₹, incl. tax)</Table.Th>
                <Table.Th>MRP (₹)</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {style.data.colours.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td>
                    {c.code} · {c.colourName}
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      aria-label={`Price for ${c.code}`}
                      inputMode="decimal"
                      value={lines[c.id]?.price ?? ''}
                      onChange={(e) => set(c.id, 'price', e.currentTarget.value)}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      aria-label={`MRP for ${c.code}`}
                      inputMode="decimal"
                      value={lines[c.id]?.mrp ?? ''}
                      onChange={(e) => set(c.id, 'mrp', e.currentTarget.value)}
                    />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {style.data && style.data.colours.length === 0 && (
          <Text c="dimmed" fz="sm">
            This style has no colourways yet.
          </Text>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} loading={busy}>
            Submit for approval
          </Button>
        </Group>
      </Stack>
    </Drawer>
  );
}
