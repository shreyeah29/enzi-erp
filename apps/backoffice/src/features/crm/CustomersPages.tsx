import { Button, Code, Select, Stack, Table, Text, TextInput } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  FormDrawer,
  formatDate,
  formatDateTime,
  humanize,
  InfoGrid,
  ListPage,
  MaskedValue,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';
import { type Customer, type CustomerDetail, maskEmail, maskName, maskPhone, useCrmApi } from './api.js';
import { MembershipPanel } from './MembershipPages.js';

const VIEW_PII = 'crm.customer.view_pii';

export function CustomersPage() {
  const crm = useCrmApi();
  const navigate = useNavigate();
  const [phone, setPhone] = useState('');
  const [customerNo, setCustomerNo] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const filter = {
    phone: phone || undefined,
    customerNo: customerNo || undefined,
    status: status ?? undefined,
  };
  const q = useQuery({ queryKey: ['crm', 'customers', filter], queryFn: () => crm.customers(filter) });
  const columns: Column<Customer>[] = [
    {
      key: 'customerNo',
      header: 'Customer',
      render: (r) => <Code>{r.customerNo}</Code>,
      accessor: (r) => r.customerNo,
    },
    { key: 'name', header: 'Name', accessor: (r) => [r.firstName, r.lastName].filter(Boolean).join(' ') },
    { key: 'phone', header: 'Phone', accessor: (r) => r.phone ?? '' },
    { key: 'email', header: 'E-mail', accessor: (r) => r.email ?? '' },
    { key: 'createdChannel', header: 'Channel', render: (r) => humanize(r.createdChannel) },
    {
      key: 'createdAt',
      header: 'Created',
      render: (r) => formatDate(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Customers"
      description="Lists are always masked (spec §13.1). Search by the full phone number or customer number."
      label="Customers"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/customers/list/$id', params: { id: r.id } })}
      filters={
        <>
          <TextInput
            size="xs"
            label="Phone"
            value={phone}
            onChange={(e) => setPhone(e.currentTarget.value)}
          />
          <TextInput
            size="xs"
            label="Customer no."
            value={customerNo}
            onChange={(e) => setCustomerNo(e.currentTarget.value.toUpperCase())}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(['active', 'merged', 'anonymised'], humanize)}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    />
  );
}

export function CustomerDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const crm = useCrmApi();
  // Clear values (view_pii holders) are not cached after the page closes.
  const q = useQuery({ queryKey: ['crm', 'customer', id], queryFn: () => crm.customer(id), gcTime: 0 });
  return <QueryState query={q}>{(c) => <CustomerView c={c} />}</QueryState>;
}

/**
 * Customer detail. Personal fields are always shown masked first; "Reveal" is offered only with
 * crm.customer.view_pii. The API returns clear values (audited as view_sensitive) only to view_pii holders, so the
 * reveal shows what that audited read returned and other users never receive the clear value.
 */
function CustomerView({ c }: { c: CustomerDetail }) {
  const { can } = useAuth();
  const crm = useCrmApi();
  const invalidate = useInvalidate();
  const [deleting, setDeleting] = useState(false);
  const canReveal = can(VIEW_PII) && !c.piiMasked;
  const masked = (v: string | null, mask: (s: string | null) => string | null, label: string) => (
    <MaskedValue
      label={label}
      masked={c.piiMasked ? v : mask(v)}
      canReveal={canReveal}
      reveal={() => Promise.resolve(v)}
    />
  );
  return (
    <Stack>
      <PageHeader
        title={`Customer ${c.customerNo}`}
        description={c.firstName ?? undefined}
        actions={
          <>
            <StatusBadge status={c.status} />
            {can('crm.privacy.deletion.manage') && c.status === 'active' && (
              <Button size="xs" color="red" variant="light" onClick={() => setDeleting(true)}>
                Deletion request
              </Button>
            )}
            <BackButton to="/customers/list" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['First name', c.firstName],
          ['Last name', masked(c.lastName, maskName, 'last name')],
          ['Phone', masked(c.phone, maskPhone, 'phone')],
          ['E-mail', masked(c.email, maskEmail, 'e-mail')],
          [
            'Birthday',
            c.piiMasked ? 'Hidden' : masked(c.birthDate, (v) => (v ? '••-••-••••' : null), 'birthday'),
          ],
          ['Preferred channel', humanize(c.preferredChannel)],
          ['Created', `${formatDate(c.createdAt)} · ${humanize(c.createdChannel)}`],
          ['Anonymised', formatDateTime(c.anonymisedAt)],
        ]}
      />
      <Section title="Consents">
        {c.consents.length === 0 ? (
          <Text fz="sm" c="dimmed">
            No consents captured.
          </Text>
        ) : (
          <Table fz="sm" aria-label="Consents">
            <Table.Tbody>
              {c.consents.map((k) => (
                <Table.Tr key={`${k.channel}-${k.purpose}`}>
                  <Table.Td>{humanize(k.channel)}</Table.Td>
                  <Table.Td>{humanize(k.purpose)}</Table.Td>
                  <Table.Td>
                    <StatusBadge status={k.granted ? 'granted' : 'denied'} />
                  </Table.Td>
                  <Table.Td>{formatDateTime(k.capturedAt)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>
      {c.addresses.length > 0 && (
        <Section title="Addresses">
          <DataGrid
            label="Addresses"
            rows={c.addresses}
            rowKey={(a) => a.id}
            searchable={false}
            columns={[
              { key: 'type', header: 'Type', render: (a) => humanize(a.type) },
              {
                key: 'line1',
                header: 'Address',
                accessor: (a) => [a.line1, a.line2, a.line3].filter(Boolean).join(', '),
              },
              { key: 'city', header: 'City' },
              { key: 'postalCode', header: 'PIN' },
              { key: 'stateCode', header: 'State' },
              { key: 'isDefault', header: 'Default', accessor: (a) => (a.isDefault ? 'Yes' : '') },
            ]}
          />
        </Section>
      )}
      {can('crm.member.view') && <MembershipPanel customerId={c.id} />}
      <FormDrawer
        opened={deleting}
        onClose={() => setDeleting(false)}
        title={`Deletion request for ${c.customerNo}`}
        intro={
          <Text fz="sm" c="dimmed">
            The request is verified (OTP, document or in person) before the customer is anonymised (AC-47).
          </Text>
        }
        fields={[
          {
            name: 'requestChannel',
            label: 'Received via',
            kind: 'select',
            required: true,
            options: options(['store', 'online', 'email', 'phone', 'back_office'], humanize),
          },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ requestChannel: 'back_office', note: '' }}
        submitLabel="Record request"
        onSubmit={async (v) => {
          await crm.createDeletion({ ...v, customerId: c.id });
          notifySuccess('Deletion request recorded.');
          await invalidate(['crm']);
        }}
      />
    </Stack>
  );
}
