import { Alert, Button, Menu, Select } from '@mantine/core';
import { IconChevronDown, IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import type { FiscalPeriod, PeriodStatus } from '../../api/types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  FormDrawer,
  formatDate,
  humanize,
  ListPage,
  notifySuccess,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate, useLegalEntityOptions } from './hooks.js';

const STATUSES: PeriodStatus[] = ['open', 'soft_closed', 'closed'];

/** Fiscal calendar per legal entity: create a fiscal year (12 periods + period 13), open / soft-close / close. */
export function FiscalPeriodsPage() {
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const le = useLegalEntityOptions();
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const manage = can('fin.period.manage');

  // Default to the first legal entity.
  useEffect(() => {
    if (!legalEntityId && le.options[0]) setLegalEntityId(le.options[0].value);
  }, [legalEntityId, le.options]);

  const q = useQuery({
    queryKey: ['org', 'fiscal-periods', legalEntityId],
    queryFn: () => api.org.fiscalPeriods(legalEntityId!),
    enabled: !!legalEntityId,
  });

  const setStatus = useMutation({
    mutationFn: (v: { p: FiscalPeriod; status: PeriodStatus }) =>
      api.org.setPeriodStatus(v.p.id, v.status, v.p.rowVersion),
    onSuccess: (p) =>
      notifySuccess(`Period ${p.fiscalYear}/${p.periodNo} is now ${humanize(p.status).toLowerCase()}.`),
    onSettled: () => invalidate(['org', 'fiscal-periods']),
  });

  const change = async (p: FiscalPeriod, status: PeriodStatus) => {
    const ok = await confirm({
      title: `${humanize(status)} period ${p.fiscalYear}/${p.periodNo}?`,
      message:
        status === 'closed'
          ? 'No postings will be accepted into a closed period.'
          : status === 'soft_closed'
            ? 'Only Finance can post into a soft-closed period.'
            : 'The period will accept postings again.',
      confirmLabel: humanize(status),
      danger: status === 'closed',
    });
    if (ok) setStatus.mutate({ p, status });
  };

  const columns: Column<FiscalPeriod>[] = [
    { key: 'fiscalYear', header: 'Fiscal year' },
    {
      key: 'periodNo',
      header: 'Period',
      align: 'right',
      render: (r) => (r.periodNo === 13 ? '13 (adjustments)' : r.periodNo),
    },
    {
      key: 'startDate',
      header: 'Start',
      render: (r) => formatDate(r.startDate),
      accessor: (r) => r.startDate,
    },
    { key: 'endDate', header: 'End', render: (r) => formatDate(r.endDate), accessor: (r) => r.endDate },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Fiscal periods"
      description="Accounting periods per legal entity. Closing a period stops postings into it."
      label="Fiscal periods"
      rows={legalEntityId ? q.data : []}
      loading={!!legalEntityId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      initialSort={{ key: 'startDate', dir: 'asc' }}
      pageSize={25}
      emptyText={
        legalEntityId ? 'No fiscal year has been created for this legal entity.' : 'Choose a legal entity.'
      }
      filters={
        <Select
          size="xs"
          label="Legal entity"
          data={le.options}
          value={legalEntityId}
          onChange={setLegalEntityId}
          allowDeselect={false}
          w={280}
        />
      }
      actions={
        manage &&
        legalEntityId && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            Create fiscal year
          </Button>
        )
      }
      rowActions={
        manage
          ? (p) => (
              <Menu withinPortal position="bottom-end">
                <Menu.Target>
                  <Button size="compact-xs" variant="subtle" rightSection={<IconChevronDown size={12} />}>
                    Status
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  {STATUSES.filter((s) => s !== p.status).map((s) => (
                    <Menu.Item key={s} onClick={() => void change(p, s)}>
                      {s === 'open' ? 'Reopen' : humanize(s)}
                    </Menu.Item>
                  ))}
                </Menu.Dropdown>
              </Menu>
            )
          : undefined
      }
    >
      {le.query.isSuccess && le.options.length === 0 && (
        <Alert color="yellow">Create a legal entity first.</Alert>
      )}
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="Create fiscal year"
        intro="Creates one period per month plus period 13 for year-end adjustments."
        schema={z.object({ fiscalYear: z.string().regex(/^\d{4}(-\d{2})?$/, 'e.g. 2026-27') })}
        fields={[
          { name: 'fiscalYear', label: 'Fiscal year', required: true, placeholder: '2026-27' },
          { name: 'startDate', label: 'Start date', kind: 'date', required: true },
          { name: 'months', label: 'Months', kind: 'number', min: 1, max: 18 },
        ]}
        initialValues={{ fiscalYear: '', startDate: '', months: 12 }}
        onSubmit={async (v) => {
          await api.org.createFiscalYear({ ...v, legalEntityId });
          notifySuccess(`Fiscal year ${String(v.fiscalYear)} created.`);
          await invalidate(['org', 'fiscal-periods']);
        }}
      />
    </ListPage>
  );
}
