import { Button, Code, Select } from '@mantine/core';
import { IconPencil, IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import { type LegalEntity, type Location, LOCATION_TYPES, type TaxRegistration } from '../../api/types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  type FieldDef,
  FormDrawer,
  type FormValues,
  formatDate,
  humanize,
  ListPage,
  notifySuccess,
  StatusBadge,
} from '../../components/index.js';
import { options, useInvalidate, useLegalEntityOptions } from './hooks.js';

const code = (max: number) =>
  z
    .string()
    .min(1, 'Required')
    .max(max)
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/, 'Use upper-case letters, digits, - and _');

// ---------------------------------------------------------------- legal entities

const LegalEntitySchema = z.object({
  code: code(10),
  name: z.string().min(1).max(200),
  countryCode: z.string().length(2, 'Two-letter ISO country code'),
  functionalCurrency: z.string().length(3, 'Three-letter ISO currency code'),
  timezone: z.string().min(3).max(40),
});

export function LegalEntitiesPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [editing, setEditing] = useState<LegalEntity | 'new' | null>(null);
  const q = useQuery({ queryKey: ['org', 'legal-entities'], queryFn: () => api.org.legalEntities() });
  const currencies = useQuery({
    queryKey: ['org', 'currencies'],
    queryFn: () => api.org.currencies(),
    enabled: can('org.fx.view'),
  });
  const manage = can('org.legal_entity.manage');
  const isNew = editing === 'new';
  const current = editing && editing !== 'new' ? editing : null;

  const fields: FieldDef[] = [
    ...(isNew
      ? [{ name: 'code', label: 'Code', required: true, uppercase: true, description: 'e.g. ENZ-IN' }]
      : []),
    { name: 'name', label: 'Name', required: true },
    { name: 'countryCode', label: 'Country (ISO 3166)', required: true, uppercase: true },
    currencies.data
      ? {
          name: 'functionalCurrency',
          label: 'Functional currency',
          kind: 'select',
          required: true,
          options: currencies.data.map((c) => ({ value: c.code, label: `${c.code} · ${c.name}` })),
        }
      : { name: 'functionalCurrency', label: 'Functional currency', required: true, uppercase: true },
    { name: 'timezone', label: 'Time zone', required: true, placeholder: 'Asia/Kolkata' },
    { name: 'registrationNo', label: 'Company registration no.' },
    { name: 'holdsStock', label: 'Holds stock', kind: 'checkbox' },
    ...(!isNew
      ? [
          {
            name: 'status',
            label: 'Status',
            kind: 'select' as const,
            required: true,
            options: options(['active', 'inactive'], humanize),
          },
        ]
      : []),
  ];

  const columns: Column<LegalEntity>[] = [
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'name', header: 'Name' },
    { key: 'countryCode', header: 'Country' },
    { key: 'functionalCurrency', header: 'Currency' },
    { key: 'timezone', header: 'Time zone' },
    { key: 'holdsStock', header: 'Holds stock', render: (r) => (r.holdsStock ? 'Yes' : 'No') },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  const save = async (v: FormValues) => {
    if (current) {
      const { code: _c, ...patch } = v;
      await api.org.updateLegalEntity(current.id, { holdsStock: false, ...patch }, current.rowVersion);
      notifySuccess(`Legal entity ${current.code} updated.`);
    } else {
      await api.org.createLegalEntity({ holdsStock: false, ...v });
      notifySuccess(`Legal entity ${String(v.code)} created.`);
    }
    await invalidate(['org', 'legal-entities']);
  };

  return (
    <ListPage
      title="Legal entities"
      description="Companies that own stock, issue invoices and keep books."
      label="Legal entities"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={manage ? (r) => setEditing(r) : undefined}
      rowActions={
        manage
          ? (r) => (
              <Button
                size="compact-xs"
                variant="subtle"
                leftSection={<IconPencil size={12} />}
                onClick={() => setEditing(r)}
              >
                Edit
              </Button>
            )
          : undefined
      }
      actions={
        manage && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing('new')}>
            New legal entity
          </Button>
        )
      }
    >
      <FormDrawer
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={current ? `Edit ${current.code}` : 'New legal entity'}
        fields={fields}
        schema={isNew ? LegalEntitySchema : LegalEntitySchema.omit({ code: true })}
        initialValues={
          current
            ? {
                name: current.name,
                countryCode: current.countryCode,
                functionalCurrency: current.functionalCurrency,
                timezone: current.timezone,
                registrationNo: current.registrationNo ?? '',
                holdsStock: current.holdsStock,
                status: current.status,
              }
            : {
                code: '',
                name: '',
                countryCode: 'IN',
                functionalCurrency: 'INR',
                timezone: 'Asia/Kolkata',
                registrationNo: '',
                holdsStock: true,
              }
        }
        onSubmit={save}
      />
    </ListPage>
  );
}

// ---------------------------------------------------------------- tax registrations

export function TaxRegistrationsPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const le = useLegalEntityOptions();
  const q = useQuery({
    queryKey: ['org', 'tax-registrations', legalEntityId],
    queryFn: () => api.org.taxRegistrations(legalEntityId ?? undefined),
  });
  const manage = can('org.legal_entity.manage');

  const columns: Column<TaxRegistration>[] = [
    {
      key: 'registrationNo',
      header: 'Registration no.',
      render: (r) => <Code>{r.registrationNo}</Code>,
      accessor: (r) => r.registrationNo,
    },
    { key: 'taxType', header: 'Type' },
    {
      key: 'legalEntityId',
      header: 'Legal entity',
      accessor: (r) => le.byId.get(r.legalEntityId)?.code ?? r.legalEntityId,
    },
    { key: 'stateCode', header: 'State' },
    { key: 'effectiveFrom', header: 'From', render: (r) => formatDate(r.effectiveFrom) },
    { key: 'effectiveTo', header: 'To', render: (r) => formatDate(r.effectiveTo) },
  ];

  return (
    <ListPage
      title="Tax registrations"
      description="GSTINs and other tax registrations per legal entity. A GSTIN's first two digits are its state code."
      label="Tax registrations"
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
        manage && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            New registration
          </Button>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New tax registration"
        fields={[
          {
            name: 'legalEntityId',
            label: 'Legal entity',
            kind: 'select',
            required: true,
            options: le.options,
          },
          {
            name: 'taxType',
            label: 'Tax type',
            kind: 'select',
            required: true,
            options: options(['IN_GST', 'SG_GST', 'OTHER']),
          },
          {
            name: 'registrationNo',
            label: 'Registration no.',
            required: true,
            uppercase: true,
            description: 'GSTIN: 15 characters, e.g. 27AAACE1234F1Z5',
          },
          { name: 'stateCode', label: 'State code', description: 'Two digits; defaults from the GSTIN' },
          { name: 'effectiveFrom', label: 'Effective from', kind: 'date' },
          { name: 'effectiveTo', label: 'Effective to', kind: 'date' },
        ]}
        initialValues={{
          legalEntityId: legalEntityId ?? '',
          taxType: 'IN_GST',
          registrationNo: '',
          stateCode: '',
          effectiveFrom: '',
          effectiveTo: '',
        }}
        onSubmit={async (v) => {
          await api.org.createTaxRegistration(v);
          notifySuccess(`Registration ${String(v.registrationNo)} created.`);
          await invalidate(['org', 'tax-registrations']);
        }}
      />
    </ListPage>
  );
}

// ---------------------------------------------------------------- locations

const LocationSchema = z.object({
  code: code(20).optional(),
  name: z.string().min(1).max(200),
  stateCode: z.string().length(2, 'Two characters').optional(),
  countryCode: z.string().length(2, 'Two-letter ISO country code').optional(),
});

export function LocationsPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [type, setType] = useState<string | null>(null);
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Location | 'new' | null>(null);
  const le = useLegalEntityOptions();
  const filter = { type: type ?? undefined, legalEntityId: legalEntityId ?? undefined };
  const q = useQuery({ queryKey: ['org', 'locations', filter], queryFn: () => api.org.locations(filter) });
  const taxRegs = useQuery({
    queryKey: ['org', 'tax-registrations', null],
    queryFn: () => api.org.taxRegistrations(),
    enabled: can('org.legal_entity.view'),
  });
  const manage = can('org.location.manage');
  const current = editing && editing !== 'new' ? editing : null;
  const taxOptions = (taxRegs.data ?? []).map((t) => ({
    value: t.id,
    label: `${t.registrationNo} (${le.byId.get(t.legalEntityId)?.code ?? ''})`,
  }));

  const fields: FieldDef[] = [
    ...(current
      ? []
      : ([
          { name: 'code', label: 'Code', required: true, uppercase: true, description: 'e.g. ST-MUM-01' },
          {
            name: 'type',
            label: 'Type',
            kind: 'select',
            required: true,
            options: options(LOCATION_TYPES, humanize),
          },
          {
            name: 'legalEntityId',
            label: 'Legal entity',
            kind: 'select',
            required: true,
            options: le.options,
          },
        ] satisfies FieldDef[])),
    { name: 'name', label: 'Name', required: true },
    {
      name: 'taxRegistrationId',
      label: 'GST registration',
      kind: 'select',
      options: taxOptions,
      description: 'Required for Indian warehouses and stores',
    },
    { name: 'addressLine1', label: 'Address line 1' },
    { name: 'addressLine2', label: 'Address line 2' },
    { name: 'city', label: 'City', description: 'Required for stores' },
    { name: 'stateCode', label: 'State code', uppercase: true },
    { name: 'postalCode', label: 'Postal code' },
    { name: 'countryCode', label: 'Country', uppercase: true },
    { name: 'isOnlineFulfilment', label: 'Fulfils online orders', kind: 'checkbox' },
    { name: 'isSellable', label: 'Sellable stock', kind: 'checkbox' },
    { name: 'openedOn', label: 'Opened on', kind: 'date' },
    ...(current ? [{ name: 'closedOn', label: 'Closed on', kind: 'date' as const }] : []),
    {
      name: 'status',
      label: 'Status',
      kind: 'select',
      required: true,
      options: options(['planned', 'active', 'closed'], humanize),
    },
  ];

  const columns: Column<Location>[] = [
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'name', header: 'Name' },
    { key: 'type', header: 'Type', render: (r) => humanize(r.type), accessor: (r) => r.type },
    {
      key: 'legalEntityId',
      header: 'Legal entity',
      accessor: (r) => le.byId.get(r.legalEntityId)?.code ?? '',
    },
    { key: 'city', header: 'City' },
    { key: 'stateCode', header: 'State' },
    { key: 'isSellable', header: 'Sellable', render: (r) => (r.isSellable ? 'Yes' : 'No') },
    { key: 'isOnlineFulfilment', header: 'Online', render: (r) => (r.isOnlineFulfilment ? 'Yes' : 'No') },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  const str = (v: string | null) => v ?? '';
  return (
    <ListPage
      title="Locations"
      description="Warehouses, stores, offices and other places that hold or move stock."
      label="Locations"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={manage ? (r) => setEditing(r) : undefined}
      filters={
        <>
          <Select
            size="xs"
            label="Type"
            placeholder="All types"
            clearable
            data={options(LOCATION_TYPES, humanize)}
            value={type}
            onChange={setType}
          />
          <Select
            size="xs"
            label="Legal entity"
            placeholder="All"
            clearable
            data={le.options}
            value={legalEntityId}
            onChange={setLegalEntityId}
          />
        </>
      }
      actions={
        manage && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing('new')}>
            New location
          </Button>
        )
      }
    >
      <FormDrawer
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={current ? `Edit ${current.code}` : 'New location'}
        fields={fields}
        schema={LocationSchema}
        initialValues={
          current
            ? {
                name: current.name,
                taxRegistrationId: str(current.taxRegistrationId),
                addressLine1: str(current.addressLine1),
                addressLine2: str(current.addressLine2),
                city: str(current.city),
                stateCode: str(current.stateCode),
                postalCode: str(current.postalCode),
                countryCode: str(current.countryCode),
                isOnlineFulfilment: current.isOnlineFulfilment,
                isSellable: current.isSellable,
                openedOn: str(current.openedOn),
                closedOn: str(current.closedOn),
                status: current.status,
              }
            : {
                code: '',
                type: type ?? 'store',
                legalEntityId: legalEntityId ?? '',
                name: '',
                taxRegistrationId: '',
                addressLine1: '',
                addressLine2: '',
                city: '',
                stateCode: '',
                postalCode: '',
                countryCode: 'IN',
                isOnlineFulfilment: false,
                isSellable: true,
                openedOn: '',
                status: 'active',
              }
        }
        onSubmit={async (v) => {
          if (current) {
            await api.org.updateLocation(current.id, v, current.rowVersion);
            notifySuccess(`Location ${current.code} updated.`);
          } else {
            await api.org.createLocation(v);
            notifySuccess(`Location ${String(v.code)} created.`);
          }
          await invalidate(['org', 'locations']);
        }}
      />
    </ListPage>
  );
}
