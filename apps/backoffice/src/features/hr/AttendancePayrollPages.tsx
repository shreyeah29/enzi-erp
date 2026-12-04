import { Alert, Anchor, Button, Code, Group, Select, Stack, TextInput } from '@mantine/core';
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
  formatMoney,
  formatNumber,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  NoAccess,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';

import { useInvalidate, useLegalEntityOptions } from '../org/hooks.js';
import {
  type AttendanceDay,
  type PayrollInput,
  type PayrollPeriod,
  type PayrollPeriodDetail,
  type PayrollResult,
  useHrApi,
} from './api.js';

const hours = (min: number) => (min ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m` : '');

function monthStart(today = isoToday()) {
  return `${today.slice(0, 7)}-01`;
}

/** Attendance register (spec §8.2 HR "/attendance", OD-43): derived days per employee for a date range. */
export function AttendancePage() {
  const hr = useHrApi();
  const { can } = useAuth();
  const les = useLegalEntityOptions();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(isoToday());
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const filter = { from, to, legalEntityId: legalEntityId ?? undefined };
  const q = useQuery({
    queryKey: ['hr', 'attendance', filter],
    queryFn: () => hr.attendance(filter),
    enabled: Boolean(from && to),
  });
  const derive = useAction(() => hr.derive({ legalEntityId, from, to }), {
    success: 'Attendance recalculated from punches.',
    invalidate: [['hr', 'attendance']],
  });
  const columns: Column<AttendanceDay>[] = [
    { key: 'workDate', header: 'Date', render: (r) => formatDate(r.workDate), accessor: (r) => r.workDate },
    { key: 'employeeNo', header: 'Employee', accessor: (r) => `${r.employeeNo} · ${r.employeeName}` },
    {
      key: 'firstIn',
      header: 'First in',
      render: (r) => formatDateTime(r.firstIn),
      accessor: (r) => r.firstIn,
    },
    {
      key: 'lastOut',
      header: 'Last out',
      render: (r) => formatDateTime(r.lastOut),
      accessor: (r) => r.lastOut,
    },
    { key: 'workedMinutes', header: 'Worked', align: 'right', render: (r) => hours(r.workedMinutes) },
    { key: 'overtimeMinutes', header: 'Overtime', align: 'right', render: (r) => hours(r.overtimeMinutes) },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Attendance register"
      description="Days derived from punches (app, store, biometric, manual); corrections keep both times (AC-46)."
      label="Attendance register"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      actions={
        can('hr.attendance.manage') && (
          <Button
            size="xs"
            variant="light"
            disabled={!legalEntityId}
            title={legalEntityId ? undefined : 'Choose a legal entity first'}
            loading={derive.isPending}
            onClick={() => derive.mutate(undefined)}
          >
            Recalculate
          </Button>
        )
      }
      filters={
        <>
          <TextInput
            size="xs"
            type="date"
            label="From"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
          />
          <TextInput
            size="xs"
            type="date"
            label="To"
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Legal entity"
            placeholder="Any"
            clearable
            data={les.options}
            value={legalEntityId}
            onChange={setLegalEntityId}
          />
        </>
      }
    />
  );
}

/** Payroll periods (OD-12): list for hr.payroll.manage or hr.compensation.view holders (the API accepts either). */
export function PayrollPeriodsPage() {
  const hr = useHrApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const les = useLegalEntityOptions();
  const [creating, setCreating] = useState(false);
  const allowed = can('hr.payroll.manage') || can('hr.compensation.view');
  const q = useQuery({ queryKey: ['hr', 'payroll'], queryFn: () => hr.payrollPeriods(), enabled: allowed });
  if (!allowed) return <NoAccess />;
  const columns: Column<PayrollPeriod>[] = [
    {
      key: 'periodMonth',
      header: 'Month',
      render: (r) => <Code>{r.periodMonth.slice(0, 7)}</Code>,
      accessor: (r) => r.periodMonth,
    },
    {
      key: 'legalEntityId',
      header: 'Legal entity',
      accessor: (r) => les.byId.get(r.legalEntityId)?.code ?? '',
    },
    { key: 'inputsLockedAt', header: 'Inputs locked', render: (r) => formatDateTime(r.inputsLockedAt) },
    { key: 'exportedAt', header: 'Exported', render: (r) => formatDateTime(r.exportedAt) },
    {
      key: 'resultsImportedAt',
      header: 'Results imported',
      render: (r) => formatDateTime(r.resultsImportedAt),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Payroll periods"
      description="Monthly payroll inputs for the external payroll provider (restricted, spec §13.1)."
      label="Payroll periods"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={
        can('hr.compensation.view')
          ? (r) => void navigate({ to: '/people/payroll/$id', params: { id: r.id } })
          : undefined
      }
      actions={
        can('hr.payroll.manage') && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New period
          </Button>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New payroll period"
        fields={[
          {
            name: 'legalEntityId',
            label: 'Legal entity',
            kind: 'select',
            options: les.options,
            required: true,
          },
          { name: 'month', label: 'Month (YYYY-MM)', required: true, placeholder: isoToday().slice(0, 7) },
        ]}
        initialValues={{ legalEntityId: '', month: isoToday().slice(0, 7) }}
        submitLabel="Create"
        onSubmit={async (v) => {
          await hr.createPayrollPeriod(v);
          notifySuccess('Payroll period created.');
          await invalidate(['hr', 'payroll']);
        }}
      />
    </ListPage>
  );
}

export function PayrollPeriodDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const hr = useHrApi();
  const q = useQuery({ queryKey: ['hr', 'payroll', id], queryFn: () => hr.payrollPeriod(id), gcTime: 0 });
  return <QueryState query={q}>{(p) => <PayrollPeriodView p={p} />}</QueryState>;
}

function PayrollPeriodView({ p }: { p: PayrollPeriodDetail }) {
  const hr = useHrApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const allowed = new Set(p.allowedActions);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const inv = [['hr', 'payroll']];
  const act = useAction((a: 'lock-inputs' | 'reopen') => hr.payrollAction(p.id, a), {
    success: (r) => `Period is now ${humanize(r.status).toLowerCase()}.`,
    invalidate: inv,
  });
  const exp = useAction(() => hr.exportPayroll(p.id), {
    success: (r) => `Export file created for ${r.employees} employees.`,
    invalidate: inv,
  });
  const showResults = p.status === 'results_imported' || p.status === 'posted';
  const results = useQuery({
    queryKey: ['hr', 'payroll', p.id, 'results'],
    queryFn: () => hr.payrollResults(p.id),
    enabled: showResults,
    gcTime: 0,
  });
  const inputColumns: Column<PayrollInput>[] = [
    { key: 'employeeNo', header: 'Employee', accessor: (r) => `${r.employeeNo} · ${r.employeeName}` },
    { key: 'inputType', header: 'Input', render: (r) => humanize(r.inputType), accessor: (r) => r.inputType },
    {
      key: 'amountOrQty',
      header: 'Amount / qty',
      align: 'right',
      render: (r) => (r.currency ? formatMoney(r.amountOrQty, r.currency) : formatNumber(r.amountOrQty)),
      accessor: (r) => Number(r.amountOrQty),
    },
    {
      key: 'sourceType',
      header: 'Source',
      render: (r) => humanize(r.sourceType),
      accessor: (r) => r.sourceType,
    },
  ];
  const resultColumns: Column<PayrollResult>[] = [
    { key: 'employeeNo', header: 'Employee', accessor: (r) => `${r.employeeNo} · ${r.fullName}` },
    { key: 'gross', header: 'Gross', align: 'right', render: (r) => formatMoney(r.gross, r.currency) },
    { key: 'net', header: 'Net', align: 'right', render: (r) => formatMoney(r.net, r.currency) },
    {
      key: 'employerCost',
      header: 'Employer cost',
      align: 'right',
      render: (r) => formatMoney(r.employerCost, r.currency),
    },
    { key: 'providerRef', header: 'Provider ref' },
  ];
  return (
    <Stack>
      <PageHeader
        title={`Payroll ${p.periodMonth.slice(0, 7)}`}
        description="Restricted: every view is audited."
        actions={
          <>
            <StatusBadge status={p.status} />
            {allowed.has('lock') && can('hr.payroll.manage') && (
              <Button
                size="xs"
                loading={act.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: 'Lock payroll inputs?',
                      message:
                        'Attendance, approved claims and allowances for the month are frozen as inputs.',
                      confirmLabel: 'Lock inputs',
                    })
                  )
                    act.mutate('lock-inputs');
                }}
              >
                Lock inputs
              </Button>
            )}
            {allowed.has('reopen') && can('hr.payroll.manage') && (
              <Button size="xs" variant="light" loading={act.isPending} onClick={() => act.mutate('reopen')}>
                Reopen
              </Button>
            )}
            {allowed.has('export') && can('hr.compensation.view') && (
              <Button
                size="xs"
                loading={exp.isPending}
                onClick={() =>
                  exp.mutate(undefined, {
                    onSuccess: (r) => setFileUrl(r.file.url),
                  })
                }
              >
                {p.status === 'exported' ? 'Export again' : 'Export'}
              </Button>
            )}
            {p.exportFileId && can('hr.compensation.view') && (
              <Button
                size="xs"
                variant="light"
                onClick={async () => setFileUrl((await hr.payrollExportFile(p.id)).url)}
              >
                Get export file
              </Button>
            )}
            <BackButton to="/people/payroll" />
          </>
        }
      />
      {fileUrl && (
        <Alert color="green">
          <Group gap="xs">
            Export file ready:
            <Anchor href={fileUrl} target="_blank" rel="noreferrer">
              Download CSV
            </Anchor>
          </Group>
        </Alert>
      )}
      <InfoGrid
        items={[
          ['Inputs locked', formatDateTime(p.inputsLockedAt)],
          ['Exported', formatDateTime(p.exportedAt)],
          ['Results imported', formatDateTime(p.resultsImportedAt)],
          ['Inputs', String(p.inputs.length)],
        ]}
      />
      <Section title="Inputs">
        <DataGrid
          label="Payroll inputs"
          rows={p.inputs}
          columns={inputColumns}
          rowKey={(r) => r.id}
          emptyText="Inputs appear when the period is locked."
        />
      </Section>
      {showResults && (
        <Section title="Results">
          <DataGrid
            label="Payroll results"
            rows={results.data}
            loading={results.isPending}
            error={results.error}
            columns={resultColumns}
            rowKey={(r) => r.id}
          />
        </Section>
      )}
    </Stack>
  );
}
