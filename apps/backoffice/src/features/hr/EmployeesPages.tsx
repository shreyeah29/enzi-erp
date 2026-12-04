import { Button, Code, Select, Stack, TextInput } from '@mantine/core';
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
  formatMoney,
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
import { options, useInvalidate, useLegalEntityOptions, useLocationOptions } from '../org/hooks.js';
import { type Compensation, type Employee, type EmployeeDetail, useHrApi } from './api.js';

const EMPLOYMENT_TYPES = ['full_time', 'contract', 'per_visit_inspector'] as const;

export function EmployeesPage() {
  const hr = useHrApi();
  const navigate = useNavigate();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const les = useLegalEntityOptions();
  const locs = useLocationOptions();
  const [status, setStatus] = useState<string | null>('active');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const filter = { status: status ?? undefined, search: search || undefined };
  const q = useQuery({ queryKey: ['hr', 'employees', filter], queryFn: () => hr.employees(filter) });

  const columns: Column<Employee>[] = [
    {
      key: 'employeeNo',
      header: 'No.',
      render: (r) => <Code>{r.employeeNo}</Code>,
      accessor: (r) => r.employeeNo,
    },
    { key: 'fullName', header: 'Name' },
    { key: 'jobTitle', header: 'Job title' },
    { key: 'department', header: 'Department' },
    {
      key: 'employmentType',
      header: 'Type',
      render: (r) => humanize(r.employmentType),
      accessor: (r) => r.employmentType,
    },
    { key: 'managerName', header: 'Manager', accessor: (r) => r.managerName ?? '' },
    { key: 'personalPhone', header: 'Phone', accessor: (r) => r.personalPhone ?? '' },
    {
      key: 'startDate',
      header: 'Start',
      render: (r) => formatDate(r.startDate),
      accessor: (r) => r.startDate,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Employees"
      description="Staff records (spec §4.17). Personal contact details are masked; pay is restricted."
      label="Employees"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/people/employees/$id', params: { id: r.id } })}
      actions={
        can('hr.employee.manage') && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New employee
          </Button>
        )
      }
      filters={
        <>
          <TextInput
            size="xs"
            label="Search"
            placeholder="Number or name"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={options(['active', 'inactive', 'exited'], humanize)}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New employee"
        fields={[
          { name: 'employeeNo', label: 'Employee number', required: true, uppercase: true },
          { name: 'fullName', label: 'Full name', required: true },
          {
            name: 'legalEntityId',
            label: 'Legal entity',
            kind: 'select',
            options: les.options,
            required: true,
          },
          {
            name: 'employmentType',
            label: 'Employment type',
            kind: 'select',
            options: options(EMPLOYMENT_TYPES, humanize),
            required: true,
          },
          { name: 'jobTitle', label: 'Job title' },
          { name: 'department', label: 'Department' },
          { name: 'locationId', label: 'Location', kind: 'select', options: locs.options },
          { name: 'countryCode', label: 'Country', required: true, uppercase: true, placeholder: 'IN' },
          { name: 'startDate', label: 'Start date', kind: 'date', required: true },
          { name: 'personalPhone', label: 'Personal phone' },
          { name: 'personalEmail', label: 'Personal e-mail' },
        ]}
        initialValues={{
          employeeNo: '',
          fullName: '',
          legalEntityId: '',
          employmentType: 'full_time',
          jobTitle: '',
          department: '',
          locationId: '',
          countryCode: 'IN',
          startDate: '',
          personalPhone: '',
          personalEmail: '',
        }}
        submitLabel="Create"
        onSubmit={async (v) => {
          const e = await hr.createEmployee(v);
          notifySuccess(`Employee ${e.employeeNo} created.`);
          await invalidate(['hr', 'employees']);
        }}
      />
    </ListPage>
  );
}

export function EmployeeDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const hr = useHrApi();
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['hr', 'employee', id], queryFn: () => hr.employee(id) });
  return (
    <QueryState query={q}>
      {(e) => (
        <Stack>
          <PageHeader
            title={`${e.employeeNo} · ${e.fullName}`}
            description={[e.jobTitle, e.department].filter(Boolean).join(' · ')}
            actions={
              <>
                <StatusBadge status={e.status} />
                <BackButton to="/people/employees" />
              </>
            }
          />
          <InfoGrid
            items={[
              ['Employment type', humanize(e.employmentType)],
              ['Start date', formatDate(e.startDate)],
              ['End date', formatDate(e.endDate)],
              ['Country', e.countryCode],
              ['Manager', e.manager ? `${e.manager.employeeNo} · ${e.manager.fullName}` : null],
              ['Personal phone', e.personalPhone],
              ['Personal e-mail', e.personalEmail],
              ['Linked user', e.userId ? 'Yes' : 'No'],
            ]}
          />
          {/* RESTRICTED (§13.1, AC-45): neither shown nor fetched without hr.compensation.view. */}
          {can('hr.compensation.view') && <CompensationSection employee={e} />}
        </Stack>
      )}
    </QueryState>
  );
}

function CompensationSection({ employee }: { employee: EmployeeDetail }) {
  const hr = useHrApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [adding, setAdding] = useState(false);
  const q = useQuery({
    queryKey: ['hr', 'compensation', employee.id],
    queryFn: () => hr.compensation(employee.id),
    // Restricted data is not kept in the cache longer than the screen needs it.
    gcTime: 0,
  });
  const columns: Column<Compensation>[] = [
    {
      key: 'effectiveFrom',
      header: 'Effective from',
      render: (r) => formatDate(r.effectiveFrom),
      accessor: (r) => r.effectiveFrom,
    },
    {
      key: 'payBasis',
      header: 'Pay basis',
      render: (r) => humanize(r.payBasis),
      accessor: (r) => r.payBasis,
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      render: (r) => formatMoney(r.amount, r.currency),
      accessor: (r) => Number(r.amount),
    },
    { key: 'note', header: 'Note' },
  ];
  return (
    <Section
      title="Compensation (restricted)"
      actions={
        can('hr.compensation.manage') && (
          <Button size="xs" variant="light" onClick={() => setAdding(true)}>
            Record compensation
          </Button>
        )
      }
    >
      <DataGrid
        label="Compensation history"
        rows={q.data}
        loading={q.isPending}
        error={q.error}
        columns={columns}
        rowKey={(r) => r.id}
        searchable={false}
        emptyText="No compensation recorded."
      />
      <div>
        Bank account:{' '}
        <MaskedValue
          label="bank account"
          masked="••••••••"
          canReveal
          reveal={async () => {
            const b = await hr.bank(employee.id);
            return b ? `${b.bankName} · ${b.accountNo} · ${b.ifscSwift}` : 'No bank details';
          }}
        />
      </div>
      <FormDrawer
        opened={adding}
        onClose={() => setAdding(false)}
        title="Record compensation"
        fields={[
          {
            name: 'payBasis',
            label: 'Pay basis',
            kind: 'select',
            options: options(['monthly', 'per_visit', 'daily'], humanize),
            required: true,
          },
          { name: 'amount', label: 'Amount', required: true },
          { name: 'currency', label: 'Currency', required: true, uppercase: true },
          { name: 'effectiveFrom', label: 'Effective from', kind: 'date', required: true },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ payBasis: 'monthly', amount: '', currency: 'INR', effectiveFrom: '', note: '' }}
        onSubmit={async (v) => {
          await hr.recordCompensation(employee.id, v);
          notifySuccess('Compensation recorded.');
          await invalidate(['hr', 'compensation', employee.id]);
        }}
      />
    </Section>
  );
}
