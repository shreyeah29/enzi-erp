import { Alert, Badge, Button, Code, Select, Stack, Table, Text, TextInput } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import {
  type Supplier,
  SUPPLIER_TYPES,
  type SupplierBankMasked,
  type SupplierDetail,
} from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  FormDrawer,
  formatDate,
  humanize,
  InfoGrid,
  ListPage,
  MaskedValue,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';

const SUPPLIER_STATUSES = ['prospect', 'approved', 'blocked', 'inactive'];

/** Supplier master list (spec §4.4). */
export function SuppliersPage() {
  const api = useApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [status, setStatus] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const filter = { status: status ?? undefined, type: type ?? undefined, search: search || undefined };
  const q = useQuery({ queryKey: ['src', 'suppliers', filter], queryFn: () => api.src.suppliers(filter) });
  const terms = useQuery({
    queryKey: ['src', 'payment-terms'],
    queryFn: () => api.src.paymentTerms(),
    enabled: creating,
  });

  const columns: Column<Supplier>[] = [
    {
      key: 'supplierCode',
      header: 'Code',
      render: (r) => <Code>{r.supplierCode}</Code>,
      accessor: (r) => r.supplierCode,
    },
    { key: 'legalName', header: 'Name' },
    {
      key: 'supplierType',
      header: 'Type',
      render: (r) => humanize(r.supplierType),
      accessor: (r) => r.supplierType,
    },
    { key: 'countryCode', header: 'Country' },
    { key: 'currency', header: 'Currency' },
    { key: 'paymentTermCode', header: 'Terms', accessor: (r) => r.paymentTermCode ?? '' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Suppliers"
      description="Factories, mills, trim suppliers and service providers."
      label="Suppliers"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/sourcing/suppliers/$id', params: { id: r.id } })}
      actions={
        can('src.supplier.manage') && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New supplier
          </Button>
        )
      }
      filters={
        <>
          <TextInput
            size="xs"
            label="Code or name"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(SUPPLIER_STATUSES, humanize)}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Type"
            placeholder="Any"
            clearable
            data={options(SUPPLIER_TYPES, humanize)}
            value={type}
            onChange={setType}
          />
        </>
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New supplier"
        intro={
          <Text fz="xs" c="dimmed">
            New suppliers start as prospects; approve them before raising POs.
          </Text>
        }
        fields={[
          { name: 'supplierCode', label: 'Supplier code', required: true, uppercase: true },
          { name: 'legalName', label: 'Legal name', required: true },
          {
            name: 'supplierType',
            label: 'Type',
            kind: 'select',
            required: true,
            options: options(SUPPLIER_TYPES, humanize),
          },
          { name: 'countryCode', label: 'Country (ISO 2)', required: true, uppercase: true },
          { name: 'currency', label: 'Currency', required: true, uppercase: true },
          {
            name: 'paymentTermId',
            label: 'Payment terms',
            kind: 'select',
            options: (terms.data ?? []).map((t) => ({ value: t.id, label: `${t.code} · ${t.description}` })),
          },
          { name: 'taxId', label: 'Tax ID (GSTIN)' },
          { name: 'defaultIncoterm', label: 'Default incoterm', uppercase: true },
          {
            name: 'sourcingModelDefault',
            label: 'Default sourcing model',
            kind: 'select',
            options: options(['enzi_supplies_fabric', 'factory_sources_fabric'], humanize),
          },
          { name: 'email', label: 'E-mail' },
        ]}
        initialValues={{
          supplierCode: '',
          legalName: '',
          supplierType: 'factory',
          countryCode: 'IN',
          currency: 'INR',
          paymentTermId: null,
          taxId: '',
          defaultIncoterm: '',
          sourcingModelDefault: null,
          email: '',
        }}
        submitLabel="Create"
        onSubmit={async (v) => {
          const s = await api.src.createSupplier(v);
          notifySuccess(`Supplier ${s.supplierCode} created.`);
          await invalidate(['src', 'suppliers']);
        }}
      />
    </ListPage>
  );
}

function BankRow({
  label,
  b,
  canReveal,
  reveal,
}: {
  label: string;
  b: SupplierBankMasked;
  canReveal: boolean;
  reveal?: () => Promise<{ accountNo: string; iban: string | null }>;
}) {
  return (
    <Table.Tr>
      <Table.Td>
        <StatusBadge status={b.status} label={label} />
      </Table.Td>
      <Table.Td>{b.bankName}</Table.Td>
      <Table.Td>{b.accountName ?? '–'}</Table.Td>
      <Table.Td>
        {reveal ? (
          <MaskedValue
            label="account number"
            masked={b.accountNoMasked}
            canReveal={canReveal}
            reveal={async () => (await reveal()).accountNo}
          />
        ) : (
          <Text fz="sm" ff="monospace">
            {b.accountNoMasked}
          </Text>
        )}
      </Table.Td>
      <Table.Td>
        {b.ibanMasked ? (
          reveal ? (
            <MaskedValue
              label="IBAN"
              masked={b.ibanMasked}
              canReveal={canReveal}
              reveal={async () => (await reveal()).iban}
            />
          ) : (
            b.ibanMasked
          )
        ) : (
          '–'
        )}
      </Table.Td>
      <Table.Td>{b.swiftBic ?? '–'}</Table.Td>
      <Table.Td>{b.currency}</Table.Td>
    </Table.Tr>
  );
}

function BankSection({ s }: { s: SupplierDetail }) {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [editing, setEditing] = useState(false);
  const { active, pending } = s.bankAccount;
  const verify = useAction(() => api.src.verifyBankChange(s.id), {
    success: 'Bank details verified.',
    invalidate: [['src', 'supplier', s.id], ['approvals']],
  });
  // The API checks src.supplier.bank.view on reveal and audits every reveal (spec §13.3).
  const canReveal = can('src.supplier.bank.view');
  return (
    <Section
      title="Bank details"
      actions={
        <>
          {pending && can('src.supplier.bank.verify') && (
            <Button size="xs" loading={verify.isPending} onClick={() => verify.mutate(undefined)}>
              Verify pending change
            </Button>
          )}
          {!pending && can('src.supplier.bank.manage') && (
            <Button size="xs" variant="light" onClick={() => setEditing(true)}>
              {active ? 'Change bank details' : 'Add bank details'}
            </Button>
          )}
        </>
      }
    >
      {!active && !pending ? (
        <Text c="dimmed" fz="sm">
          No bank details on file.
        </Text>
      ) : (
        <Table fz="sm" aria-label="Bank accounts">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>State</Table.Th>
              <Table.Th>Bank</Table.Th>
              <Table.Th>Account name</Table.Th>
              <Table.Th>Account no.</Table.Th>
              <Table.Th>IBAN</Table.Th>
              <Table.Th>SWIFT</Table.Th>
              <Table.Th>Currency</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {active && (
              <BankRow
                label="Active"
                b={active}
                canReveal={canReveal}
                reveal={() => api.src.revealSupplierBank(s.id)}
              />
            )}
            {/* Only the active account can be revealed; a pending one is verified through the approval. */}
            {pending && <BankRow label="Pending verification" b={pending} canReveal={false} />}
          </Table.Tbody>
        </Table>
      )}
      {pending?.approvalRequestId && (
        <Alert color="yellow">
          A bank detail change waits for a second person to verify it.{' '}
          <Link to="/approvals/$id" params={{ id: pending.approvalRequestId }}>
            Open the approval request
          </Link>
        </Alert>
      )}
      <FormDrawer
        opened={editing}
        onClose={() => setEditing(false)}
        title={`Bank details for ${s.supplierCode}`}
        intro={
          <Alert color="blue">
            The new account stays pending until another person verifies it. Payments keep using the current
            account meanwhile.
          </Alert>
        }
        fields={[
          { name: 'bankName', label: 'Bank name', required: true },
          { name: 'accountName', label: 'Account name' },
          { name: 'accountNo', label: 'Account number', required: true },
          { name: 'swiftBic', label: 'SWIFT / BIC', uppercase: true },
          { name: 'iban', label: 'IBAN', uppercase: true },
          { name: 'currency', label: 'Currency', required: true, uppercase: true },
        ]}
        initialValues={{
          bankName: '',
          accountName: '',
          accountNo: '',
          swiftBic: '',
          iban: '',
          currency: s.currency,
        }}
        submitLabel="Request change"
        onSubmit={async (v) => {
          await api.src.requestBankChange(s.id, v);
          notifySuccess('Bank detail change sent for verification.');
          await invalidate(['src', 'supplier', s.id], ['approvals']);
        }}
      />
    </Section>
  );
}

export function SupplierDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState<'site' | 'contact' | null>(null);
  const q = useQuery({ queryKey: ['src', 'supplier', id], queryFn: () => api.src.supplier(id) });
  const contracts = useQuery({
    queryKey: ['src', 'contracts', { supplierId: id }],
    queryFn: () => api.src.contracts({ supplierId: id }),
  });
  const setStatus = useAction(
    (v: { status: string; rowVersion: number }) =>
      api.src.updateSupplier(id, { status: v.status }, v.rowVersion),
    { success: (s) => `Supplier is now ${humanize(s.status).toLowerCase()}.`, invalidate: [['src']] },
  );
  const manage = can('src.supplier.manage');

  return (
    <QueryState query={q}>
      {(s) => (
        <Stack>
          <PageHeader
            title={`${s.supplierCode} · ${s.legalName}`}
            description={`${humanize(s.supplierType)} · ${s.countryCode} · ${s.currency}`}
            actions={
              <>
                <StatusBadge status={s.status} />
                {manage && s.status === 'prospect' && (
                  <Button
                    size="xs"
                    loading={setStatus.isPending}
                    onClick={() => setStatus.mutate({ status: 'approved', rowVersion: s.rowVersion })}
                  >
                    Approve supplier
                  </Button>
                )}
                {manage && s.status === 'approved' && (
                  <Button
                    size="xs"
                    color="red"
                    variant="light"
                    onClick={() => setStatus.mutate({ status: 'blocked', rowVersion: s.rowVersion })}
                  >
                    Block
                  </Button>
                )}
                {manage && s.status === 'blocked' && (
                  <Button
                    size="xs"
                    variant="light"
                    onClick={() => setStatus.mutate({ status: 'approved', rowVersion: s.rowVersion })}
                  >
                    Unblock
                  </Button>
                )}
                {manage && (
                  <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                )}
                <BackButton to="/sourcing/suppliers" />
              </>
            }
          />
          <InfoGrid
            items={[
              ['Tax ID', s.taxId],
              ['Default incoterm', s.defaultIncoterm],
              ['Sourcing model', humanize(s.sourcingModelDefault)],
              ['E-mail', s.email],
            ]}
          />
          <BankSection s={s} />
          <Section
            title="Sites"
            actions={
              manage && (
                <Button size="xs" variant="light" onClick={() => setAdding('site')}>
                  Add site
                </Button>
              )
            }
          >
            {s.sites.length === 0 ? (
              <Text c="dimmed" fz="sm">
                No sites.
              </Text>
            ) : (
              <Table fz="sm" aria-label="Supplier sites">
                <Table.Tbody>
                  {s.sites.map((x) => (
                    <Table.Tr key={x.id}>
                      <Table.Td>{x.name}</Table.Td>
                      <Table.Td>
                        {[x.addressLine1, x.city, x.postalCode, x.countryCode].filter(Boolean).join(', ')}
                      </Table.Td>
                      <Table.Td>{x.locationId && <Badge size="sm">Holds materials</Badge>}</Table.Td>
                      <Table.Td>
                        <StatusBadge status={x.status} />
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
          <Section
            title="Contacts"
            actions={
              manage && (
                <Button size="xs" variant="light" onClick={() => setAdding('contact')}>
                  Add contact
                </Button>
              )
            }
          >
            {s.contacts.length === 0 ? (
              <Text c="dimmed" fz="sm">
                No contacts.
              </Text>
            ) : (
              <Table fz="sm" aria-label="Supplier contacts">
                <Table.Tbody>
                  {s.contacts.map((c) => (
                    <Table.Tr key={c.id}>
                      <Table.Td>
                        {c.name} {c.isPrimary && <Badge size="xs">Primary</Badge>}
                      </Table.Td>
                      <Table.Td>{c.role ?? ''}</Table.Td>
                      <Table.Td>{c.email ?? ''}</Table.Td>
                      <Table.Td>{c.phone ?? ''}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
          <Section title="Contracts">
            {(contracts.data ?? []).length === 0 ? (
              <Text c="dimmed" fz="sm">
                No contracts.
              </Text>
            ) : (
              <Table fz="sm" aria-label="Supplier contracts">
                <Table.Tbody>
                  {(contracts.data ?? []).map((c) => (
                    <Table.Tr key={c.id}>
                      <Table.Td>
                        <Link to="/sourcing/contracts/$id" params={{ id: c.id }}>
                          {c.contractNo}
                        </Link>
                      </Table.Td>
                      <Table.Td>
                        {formatDate(c.startDate)} – {formatDate(c.endDate)}
                      </Table.Td>
                      <Table.Td>
                        <StatusBadge status={c.status} />
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
          <FormDrawer
            opened={editing}
            onClose={() => setEditing(false)}
            title={`Edit ${s.supplierCode}`}
            fields={[
              { name: 'legalName', label: 'Legal name', required: true },
              { name: 'email', label: 'E-mail' },
              { name: 'taxId', label: 'Tax ID (GSTIN)' },
              { name: 'defaultIncoterm', label: 'Default incoterm', uppercase: true },
              {
                name: 'sourcingModelDefault',
                label: 'Default sourcing model',
                kind: 'select',
                options: options(['enzi_supplies_fabric', 'factory_sources_fabric'], humanize),
              },
            ]}
            initialValues={{
              legalName: s.legalName,
              email: s.email ?? '',
              taxId: s.taxId ?? '',
              defaultIncoterm: s.defaultIncoterm ?? '',
              sourcingModelDefault: s.sourcingModelDefault,
            }}
            onSubmit={async (v) => {
              await api.src.updateSupplier(s.id, v, s.rowVersion);
              notifySuccess('Supplier saved.');
              await invalidate(['src']);
            }}
          />
          <FormDrawer
            opened={adding === 'site'}
            onClose={() => setAdding(null)}
            title="Add site"
            fields={[
              { name: 'name', label: 'Site name', required: true },
              { name: 'addressLine1', label: 'Address' },
              { name: 'city', label: 'City' },
              { name: 'postalCode', label: 'Postal code' },
              { name: 'countryCode', label: 'Country (ISO 2)', required: true, uppercase: true },
            ]}
            initialValues={{
              name: '',
              addressLine1: '',
              city: '',
              postalCode: '',
              countryCode: s.countryCode,
            }}
            onSubmit={async (v) => {
              await api.src.addSupplierSite(s.id, v);
              notifySuccess('Site added.');
              await invalidate(['src', 'supplier', s.id]);
            }}
          />
          <FormDrawer
            opened={adding === 'contact'}
            onClose={() => setAdding(null)}
            title="Add contact"
            fields={[
              { name: 'name', label: 'Name', required: true },
              { name: 'role', label: 'Role' },
              { name: 'email', label: 'E-mail' },
              { name: 'phone', label: 'Phone' },
              { name: 'isPrimary', label: 'Primary contact', kind: 'checkbox' },
            ]}
            initialValues={{ name: '', role: '', email: '', phone: '', isPrimary: false }}
            onSubmit={async (v) => {
              await api.src.addSupplierContact(s.id, v);
              notifySuccess('Contact added.');
              await invalidate(['src', 'supplier', s.id]);
            }}
          />
        </Stack>
      )}
    </QueryState>
  );
}
