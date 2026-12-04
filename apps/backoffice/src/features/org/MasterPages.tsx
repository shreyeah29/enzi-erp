import { Button, Code, Select, Stack, Tabs, TextInput } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import {
  type Currency,
  type FxRate,
  type NumberSeries,
  REASON_DOMAINS,
  type ReasonCode,
  type Uom,
  type UomConversion,
} from '../../api/types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  DataGrid,
  FormDrawer,
  formatDate,
  formatNumber,
  humanize,
  isoToday,
  ListPage,
  notifySuccess,
  PageHeader,
  StatusBadge,
} from '../../components/index.js';
import { options, useInvalidate, useLegalEntityOptions, useLocationOptions } from './hooks.js';

const decimal = z
  .union([z.string(), z.number()])
  .refine((v) => /^\d+(\.\d{1,8})?$/.test(String(v)) && Number(v) > 0, 'A positive number, up to 8 decimals');

// ---------------------------------------------------------------- currencies and FX rates

export function CurrenciesPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [dateFrom, setDateFrom] = useState('');
  const [recording, setRecording] = useState(false);
  const currencies = useQuery({ queryKey: ['org', 'currencies'], queryFn: () => api.org.currencies() });
  const filter = { from: from ?? undefined, to: to ?? undefined, dateFrom: dateFrom || undefined };
  const rates = useQuery({ queryKey: ['org', 'fx-rates', filter], queryFn: () => api.org.fxRates(filter) });
  const ccyOptions = (currencies.data ?? []).map((c) => ({ value: c.code, label: c.code }));

  const currencyColumns: Column<Currency>[] = [
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'name', header: 'Name' },
    { key: 'minorUnits', header: 'Minor units', align: 'right' },
  ];
  const rateColumns: Column<FxRate>[] = [
    { key: 'rateDate', header: 'Date', render: (r) => formatDate(r.rateDate), accessor: (r) => r.rateDate },
    { key: 'fromCurrency', header: 'From' },
    { key: 'toCurrency', header: 'To' },
    {
      key: 'rate',
      header: 'Rate',
      align: 'right',
      render: (r) => formatNumber(r.rate),
      accessor: (r) => Number(r.rate),
    },
    { key: 'rateType', header: 'Type', render: (r) => humanize(r.rateType), accessor: (r) => r.rateType },
    { key: 'source', header: 'Source' },
  ];

  return (
    <Stack gap="xs">
      <PageHeader
        title="Currencies & FX rates"
        description="Rates are stored as 1 unit of the from-currency in the to-currency."
        actions={
          can('org.fx.manage') && (
            <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setRecording(true)}>
              Record FX rate
            </Button>
          )
        }
      />
      <Tabs defaultValue="rates" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="rates">FX rates</Tabs.Tab>
          <Tabs.Tab value="currencies">Currencies</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="rates" pt="xs">
          <Stack gap="xs">
            <Stack gap={0}>
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                <Select
                  size="xs"
                  label="From"
                  placeholder="Any"
                  clearable
                  data={ccyOptions}
                  value={from}
                  onChange={setFrom}
                  w={110}
                />
                <Select
                  size="xs"
                  label="To"
                  placeholder="Any"
                  clearable
                  data={ccyOptions}
                  value={to}
                  onChange={setTo}
                  w={110}
                />
                <TextInput
                  size="xs"
                  type="date"
                  label="From date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.currentTarget.value)}
                />
              </div>
            </Stack>
            <DataGrid
              label="FX rates"
              rows={rates.data}
              loading={rates.isPending}
              error={rates.error}
              columns={rateColumns}
              rowKey={(r) => r.id}
              emptyText="No rates recorded for this filter."
            />
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="currencies" pt="xs">
          <DataGrid
            label="Currencies"
            rows={currencies.data}
            loading={currencies.isPending}
            error={currencies.error}
            columns={currencyColumns}
            rowKey={(r) => r.code}
          />
        </Tabs.Panel>
      </Tabs>
      <FormDrawer
        opened={recording}
        onClose={() => setRecording(false)}
        title="Record FX rate"
        schema={z.object({ rate: decimal })}
        fields={[
          {
            name: 'fromCurrency',
            label: 'From currency',
            kind: 'select',
            required: true,
            options: ccyOptions,
          },
          { name: 'toCurrency', label: 'To currency', kind: 'select', required: true, options: ccyOptions },
          { name: 'rateDate', label: 'Rate date', kind: 'date', required: true },
          { name: 'rate', label: 'Rate', required: true, description: 'Up to 8 decimals, e.g. 0.01605000' },
          {
            name: 'rateType',
            label: 'Rate type',
            kind: 'select',
            required: true,
            options: options(['reference', 'bank_actual', 'customs'], humanize),
          },
          { name: 'source', label: 'Source', placeholder: 'manual' },
        ]}
        initialValues={{
          fromCurrency: 'SGD',
          toCurrency: 'INR',
          rateDate: isoToday(),
          rate: '',
          rateType: 'reference',
          source: 'manual',
        }}
        onSubmit={async (v) => {
          await api.org.recordFxRate(v);
          notifySuccess(`${String(v.fromCurrency)}→${String(v.toCurrency)} rate recorded.`);
          await invalidate(['org', 'fx-rates']);
        }}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------- UOMs

export function UomsPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [adding, setAdding] = useState(false);
  const uoms = useQuery({ queryKey: ['org', 'uoms'], queryFn: () => api.org.uoms() });
  const conv = useQuery({ queryKey: ['org', 'uom-conversions'], queryFn: () => api.org.uomConversions() });
  const uomOptions = (uoms.data ?? []).map((u) => ({ value: u.code, label: `${u.code} · ${u.name}` }));

  const uomColumns: Column<Uom>[] = [
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'name', header: 'Name' },
    {
      key: 'dimension',
      header: 'Dimension',
      render: (r) => humanize(r.dimension),
      accessor: (r) => r.dimension,
    },
  ];
  const convColumns: Column<UomConversion>[] = [
    { key: 'fromUom', header: 'From' },
    { key: 'toUom', header: 'To' },
    {
      key: 'factor',
      header: 'Factor',
      align: 'right',
      render: (r) => formatNumber(r.factor),
      accessor: (r) => Number(r.factor),
    },
    {
      key: 'materialId',
      header: 'Scope',
      accessor: (r) => (r.materialId ? `Material ${r.materialId.slice(0, 8)}` : 'Global'),
    },
  ];

  return (
    <Stack gap="xs">
      <PageHeader
        title="Units of measure"
        description="Units and conversion factors (1 from-unit = factor × to-unit)."
        actions={
          can('org.master.manage') && (
            <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)}>
              Add conversion
            </Button>
          )
        }
      />
      <Tabs defaultValue="uoms" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="uoms">Units</Tabs.Tab>
          <Tabs.Tab value="conversions">Conversions</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="uoms" pt="xs">
          <DataGrid
            label="Units of measure"
            rows={uoms.data}
            loading={uoms.isPending}
            error={uoms.error}
            columns={uomColumns}
            rowKey={(r) => r.code}
          />
        </Tabs.Panel>
        <Tabs.Panel value="conversions" pt="xs">
          <DataGrid
            label="UOM conversions"
            rows={conv.data}
            loading={conv.isPending}
            error={conv.error}
            columns={convColumns}
            rowKey={(r) => r.id}
          />
        </Tabs.Panel>
      </Tabs>
      <FormDrawer
        opened={adding}
        onClose={() => setAdding(false)}
        title="Add or update a conversion"
        intro="Saving an existing from/to pair updates its factor."
        schema={z.object({ factor: decimal })}
        fields={[
          { name: 'fromUom', label: 'From unit', kind: 'select', required: true, options: uomOptions },
          { name: 'toUom', label: 'To unit', kind: 'select', required: true, options: uomOptions },
          { name: 'factor', label: 'Factor', required: true },
        ]}
        initialValues={{ fromUom: '', toUom: '', factor: '' }}
        onSubmit={async (v) => {
          await api.org.upsertUomConversion(v);
          notifySuccess('Conversion saved.');
          await invalidate(['org', 'uom-conversions']);
        }}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------- reason codes

export function ReasonCodesPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [domain, setDomain] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const q = useQuery({
    queryKey: ['org', 'reason-codes', domain],
    queryFn: () => api.org.reasonCodes(domain ?? undefined),
  });
  const domainOptions = options(REASON_DOMAINS, humanize);
  const columns: Column<ReasonCode>[] = [
    { key: 'domain', header: 'Domain', render: (r) => humanize(r.domain), accessor: (r) => r.domain },
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'description', header: 'Description' },
    { key: 'requiresNote', header: 'Note required', render: (r) => (r.requiresNote ? 'Yes' : 'No') },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Reason codes"
      description="Reasons users pick for adjustments, variances, returns, cancellations and other exceptions."
      label="Reason codes"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      filters={
        <Select
          size="xs"
          label="Domain"
          placeholder="All domains"
          clearable
          data={domainOptions}
          value={domain}
          onChange={setDomain}
        />
      }
      actions={
        can('org.master.manage') && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)}>
            New reason code
          </Button>
        )
      }
    >
      <FormDrawer
        opened={adding}
        onClose={() => setAdding(false)}
        title="New reason code"
        fields={[
          { name: 'domain', label: 'Domain', kind: 'select', required: true, options: domainOptions },
          { name: 'code', label: 'Code', required: true, uppercase: true },
          { name: 'description', label: 'Description', required: true },
          { name: 'requiresNote', label: 'User must add a note', kind: 'checkbox' },
        ]}
        initialValues={{ domain: domain ?? 'adjustment', code: '', description: '', requiresNote: false }}
        onSubmit={async (v) => {
          await api.org.createReasonCode(v);
          notifySuccess(`Reason code ${String(v.code)} created.`);
          await invalidate(['org', 'reason-codes']);
        }}
      />
    </ListPage>
  );
}

// ---------------------------------------------------------------- number series

export function NumberSeriesPage() {
  const api = useApi();
  const invalidate = useInvalidate();
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const le = useLegalEntityOptions();
  const loc = useLocationOptions();
  const q = useQuery({
    queryKey: ['org', 'number-series', legalEntityId],
    queryFn: () => api.org.numberSeries(legalEntityId ?? undefined),
  });
  const columns: Column<NumberSeries>[] = [
    {
      key: 'docType',
      header: 'Document type',
      render: (r) => <Code>{r.docType}</Code>,
      accessor: (r) => r.docType,
    },
    {
      key: 'legalEntityId',
      header: 'Legal entity',
      accessor: (r) => le.byId.get(r.legalEntityId)?.code ?? '',
    },
    {
      key: 'locationId',
      header: 'Location',
      accessor: (r) => (r.locationId ? (loc.byId.get(r.locationId)?.code ?? '') : ''),
    },
    { key: 'fiscalYear', header: 'Fiscal year' },
    { key: 'prefix', header: 'Prefix' },
    {
      key: 'next',
      header: 'Next number',
      accessor: (r) => `${r.prefix}${String(r.nextValue).padStart(r.padWidth, '0')}`,
    },
    { key: 'gapFree', header: 'Gap-free', render: (r) => (r.gapFree ? 'Yes' : 'No') },
  ];
  return (
    <ListPage
      title="Number series"
      description="Document numbering per document type, legal entity, optional location and fiscal year."
      label="Number series"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      filters={
        <Select
          size="xs"
          label="Legal entity"
          placeholder="All"
          clearable
          data={le.options}
          value={legalEntityId}
          onChange={setLegalEntityId}
        />
      }
      actions={
        <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)}>
          New series
        </Button>
      }
    >
      <FormDrawer
        opened={adding}
        onClose={() => setAdding(false)}
        title="New number series"
        schema={z.object({
          docType: z
            .string()
            .regex(/^[A-Z][A-Z0-9_]*$/, 'Upper-case letters, digits and _')
            .min(2)
            .max(40),
          fiscalYear: z.string().regex(/^\d{4}(-\d{2})?$/, 'e.g. 2026-27'),
          prefix: z
            .string()
            .regex(/^[A-Z0-9/-]+$/, 'Upper-case letters, digits, / and -')
            .max(16),
        })}
        fields={[
          { name: 'docType', label: 'Document type', required: true, uppercase: true, placeholder: 'PO' },
          {
            name: 'legalEntityId',
            label: 'Legal entity',
            kind: 'select',
            required: true,
            options: le.options,
          },
          { name: 'locationId', label: 'Location', kind: 'select', options: loc.options },
          { name: 'fiscalYear', label: 'Fiscal year', required: true, placeholder: '2026-27' },
          { name: 'prefix', label: 'Prefix', required: true, uppercase: true, placeholder: 'PO/26-27/' },
          { name: 'padWidth', label: 'Digits', kind: 'number', min: 1, max: 12 },
          { name: 'nextValue', label: 'Next value', kind: 'number', min: 1 },
          { name: 'gapFree', label: 'Gap-free (statutory documents)', kind: 'checkbox' },
        ]}
        initialValues={{
          docType: '',
          legalEntityId: legalEntityId ?? '',
          locationId: '',
          fiscalYear: '',
          prefix: '',
          padWidth: 5,
          nextValue: 1,
          gapFree: false,
        }}
        onSubmit={async (v) => {
          await api.org.createNumberSeries(v);
          notifySuccess(`Series ${String(v.docType)} created.`);
          await invalidate(['org', 'number-series']);
        }}
      />
    </ListPage>
  );
}
