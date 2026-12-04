import {
  ActionIcon,
  Alert,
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
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { isApiError } from '../../api/client.js';
import {
  BackButton,
  ErrorAlert,
  formatMoney,
  humanize,
  isoToday,
  notifySuccess,
  PageHeader,
  Section,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';
import { useFinApi } from './api.js';
import { useEntityFilter } from './shared.js';

/** SupplierInvoiceIn.invoiceType (apps/api fin.schemas.ts). */
export const INVOICE_TYPES = ['fg', 'material', 'freight', 'customs_broker', 'carrier', 'other'] as const;
const TYPE_LABEL: Record<string, string> = { fg: 'Finished goods' };

interface LineDraft {
  description: string;
  qty: number | '';
  unitPrice: number | '';
  expectedUnitPrice: number | '';
  receivedQty: number | '';
}
const emptyLine = (): LineDraft => ({
  description: '',
  qty: '',
  unitPrice: '',
  expectedUnitPrice: '',
  receivedQty: '',
});

/** Rounded to 4 places like the API (amount = qty × unit price). */
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
export const lineAmount = (l: Pick<LineDraft, 'qty' | 'unitPrice'>) =>
  round4(Number(l.qty || 0) * Number(l.unitPrice || 0));

/**
 * New supplier invoice (AP, spec §6 W5). Lines carry the PO unit price and received quantity when known, so the API
 * can run the 3-way match; a variance puts the invoice on hold. Saved as a draft for approval.
 */
export function SupplierInvoiceCreatePage() {
  const api = useApi();
  const fin = useFinApi();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const { legalEntityId, select } = useEntityFilter();
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [invoiceType, setInvoiceType] = useState<string>('fg');
  const [invoiceDate, setInvoiceDate] = useState(isoToday());
  const [dueDate, setDueDate] = useState('');
  const [amountTax, setAmountTax] = useState<number | ''>('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([emptyLine()]);
  const [problem, setProblem] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const suppliers = useQuery({ queryKey: ['src', 'suppliers', {}], queryFn: () => api.src.suppliers() });
  const supplier = suppliers.data?.find((s) => s.id === supplierId);
  const currency = supplier?.currency ?? 'INR';

  const patch = (i: number, p: Partial<LineDraft>) =>
    setLines((ls) => ls.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const filled = lines.filter((l) => l.description.trim() && Number(l.qty) > 0 && l.unitPrice !== '');
  const net = round4(filled.reduce((t, l) => t + lineAmount(l), 0));
  const total = round4(net + Number(amountTax || 0));
  const canSubmit =
    !!legalEntityId &&
    !!supplierId &&
    !!supplierInvoiceNo.trim() &&
    !!invoiceDate &&
    filled.length > 0 &&
    total > 0;

  const submit = async () => {
    setProblem(null);
    setBusy(true);
    try {
      const inv = await fin.createInvoice({
        legalEntityId,
        supplierId,
        supplierInvoiceNo: supplierInvoiceNo.trim(),
        invoiceType,
        invoiceDate,
        ...(dueDate ? { dueDate } : {}),
        currency,
        amountTax: String(amountTax || 0),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        lines: filled.map((l) => ({
          description: l.description.trim(),
          qty: String(l.qty),
          unitPrice: String(l.unitPrice),
          ...(l.expectedUnitPrice !== '' ? { expectedUnitPrice: String(l.expectedUnitPrice) } : {}),
          ...(l.receivedQty !== '' ? { receivedQty: String(l.receivedQty) } : {}),
        })),
      });
      notifySuccess(
        inv.hold
          ? `Invoice ${inv.supplierInvoiceNo} entered and put on hold: the 3-way match found a variance.`
          : `Invoice ${inv.supplierInvoiceNo} entered.`,
      );
      await invalidate(['fin']);
      void navigate({ to: '/finance/supplier-invoices/$id', params: { id: inv.id } });
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };

  const duplicate = isApiError(problem) && problem.code === 'FIN_DUPLICATE_SUPPLIER_INVOICE';

  return (
    <Stack>
      <PageHeader
        title="New supplier invoice"
        description="Enter the invoice as the supplier issued it. Add the PO price and received quantity per line for the 3-way match."
        actions={<BackButton to="/finance/supplier-invoices" />}
      />
      {duplicate ? (
        <Alert color="orange" role="alert" title="Invoice already entered">
          Invoice {supplierInvoiceNo.trim()} is already entered for {supplier?.legalName ?? 'this supplier'}.
          Check the supplier invoice number, or open the existing invoice from the list.
        </Alert>
      ) : (
        problem !== null && <ErrorAlert error={problem} />
      )}
      <Section title="Header">
        <Group align="flex-end" gap="sm">
          {select}
          <Select
            label="Supplier"
            size="xs"
            withAsterisk
            searchable
            w={280}
            data={(suppliers.data ?? [])
              .filter((s) => s.status !== 'blocked')
              .map((s) => ({ value: s.id, label: `${s.supplierCode} · ${s.legalName}` }))}
            value={supplierId}
            onChange={setSupplierId}
          />
          <TextInput
            label="Supplier invoice no"
            size="xs"
            withAsterisk
            maxLength={50}
            value={supplierInvoiceNo}
            onChange={(e) => setSupplierInvoiceNo(e.currentTarget.value)}
          />
          <Select
            label="Type"
            size="xs"
            allowDeselect={false}
            data={options(INVOICE_TYPES, (t) => TYPE_LABEL[t] ?? humanize(t))}
            value={invoiceType}
            onChange={(v) => setInvoiceType(v ?? 'fg')}
          />
          <TextInput
            label="Invoice date"
            size="xs"
            type="date"
            withAsterisk
            value={invoiceDate}
            onChange={(e) => setInvoiceDate(e.currentTarget.value)}
          />
          <TextInput
            label="Due date"
            size="xs"
            type="date"
            description="Blank: from the supplier's payment terms"
            value={dueDate}
            onChange={(e) => setDueDate(e.currentTarget.value)}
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
      <Section
        title="Lines"
        actions={
          <Button size="xs" variant="light" onClick={() => setLines((ls) => [...ls, emptyLine()])}>
            Add line
          </Button>
        }
      >
        <Table fz="sm" aria-label="Invoice lines">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Description</Table.Th>
              <Table.Th>Qty</Table.Th>
              <Table.Th>Unit price</Table.Th>
              <Table.Th>PO unit price</Table.Th>
              <Table.Th>Received qty</Table.Th>
              <Table.Th ta="right">Amount</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {lines.map((l, i) => {
              const n = i + 1;
              const num = (key: keyof LineDraft, label: string) => (
                <NumberInput
                  size="xs"
                  w={110}
                  min={0}
                  decimalScale={4}
                  hideControls
                  aria-label={`${label} line ${n}`}
                  value={l[key] as number | ''}
                  onChange={(v) => patch(i, { [key]: v === '' ? '' : Number(v) })}
                />
              );
              return (
                <Table.Tr key={i}>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      aria-label={`Description line ${n}`}
                      value={l.description}
                      onChange={(e) => patch(i, { description: e.currentTarget.value })}
                    />
                  </Table.Td>
                  <Table.Td>{num('qty', 'Qty')}</Table.Td>
                  <Table.Td>{num('unitPrice', 'Unit price')}</Table.Td>
                  <Table.Td>{num('expectedUnitPrice', 'PO unit price')}</Table.Td>
                  <Table.Td>{num('receivedQty', 'Received qty')}</Table.Td>
                  <Table.Td ta="right">{formatMoney(lineAmount(l), currency)}</Table.Td>
                  <Table.Td>
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={`Remove line ${n}`}
                      disabled={lines.length === 1}
                      onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
        <Group justify="flex-end" gap="lg" align="flex-end">
          <NumberInput
            size="xs"
            w={140}
            min={0}
            decimalScale={4}
            hideControls
            label="Tax amount"
            value={amountTax}
            onChange={(v) => setAmountTax(v === '' ? '' : Number(v))}
          />
          <Text fz="sm" aria-label="Net amount">
            Net {formatMoney(net, currency)}
          </Text>
          <Text fz="sm" fw={600} aria-label="Invoice total">
            Total {formatMoney(total, currency)}
          </Text>
        </Group>
      </Section>
      <Group>
        <Button loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
          Save invoice
        </Button>
      </Group>
    </Stack>
  );
}
