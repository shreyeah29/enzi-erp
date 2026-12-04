import { Badge, Button, Code, Drawer, Group, Stack, Table, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  FormDrawer,
  ListPage,
  notifySuccess,
  QueryState,
  StatusBadge,
  useAction,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type SamplingPlan, useQaApi } from './api.js';

/** AQL sampling plans (spec §4.5 (a)): bands by lot size, accept/reject numbers per defect class. */
export function SamplingPlansPage() {
  const api = useQaApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['qa', 'plans'], queryFn: () => api.plans() });
  const manage = can('qa.setup.manage');
  const update = useAction(
    (v: { p: SamplingPlan; b: Record<string, unknown> }) => api.updatePlan(v.p.id, v.b, v.p.rowVersion),
    { success: 'Sampling plan updated.', invalidate: [['qa', 'plans']] },
  );

  const columns: Column<SamplingPlan>[] = [
    {
      key: 'code',
      header: 'Code',
      render: (r) => (
        <Group gap={4} wrap="nowrap">
          <Code>{r.code}</Code>
          {r.isDefault && (
            <Badge size="xs" variant="light">
              Default
            </Badge>
          )}
        </Group>
      ),
      accessor: (r) => r.code,
    },
    { key: 'name', header: 'Name' },
    { key: 'aql', header: 'AQL major', align: 'right' },
    { key: 'aqlMinor', header: 'AQL minor', align: 'right' },
    { key: 'inspectionLevel', header: 'Level' },
    { key: 'acceptCritical', header: 'Accept critical', align: 'right' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Sampling plans"
      description="ISO 2859-1 single sampling, normal severity. The default plan applies when none is chosen."
      label="Sampling plans"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setOpenId(r.id)}
      actions={
        manage && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New plan
          </Button>
        )
      }
      rowActions={(p) =>
        manage && (
          <>
            {!p.isDefault && p.status === 'active' && (
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() => update.mutate({ p, b: { isDefault: true } })}
              >
                Make default
              </Button>
            )}
            {!p.isDefault && (
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() =>
                  update.mutate({ p, b: { status: p.status === 'active' ? 'inactive' : 'active' } })
                }
              >
                {p.status === 'active' ? 'Deactivate' : 'Activate'}
              </Button>
            )}
          </>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New sampling plan"
        fields={[
          { name: 'code', label: 'Code', required: true, uppercase: true },
          { name: 'name', label: 'Name', required: true },
          { name: 'aql', label: 'AQL (major)', kind: 'number', required: true, min: 0 },
          { name: 'aqlMinor', label: 'AQL (minor)', kind: 'number', min: 0 },
          {
            name: 'inspectionLevel',
            label: 'Inspection level',
            kind: 'select',
            required: true,
            options: ['S-1', 'S-2', 'S-3', 'S-4', 'I', 'II', 'III'].map((v) => ({ value: v, label: v })),
          },
          { name: 'acceptCritical', label: 'Accept critical', kind: 'number', min: 0 },
          { name: 'isDefault', label: 'Default plan', kind: 'checkbox' },
        ]}
        initialValues={{
          code: '',
          name: '',
          aql: 4,
          aqlMinor: '',
          inspectionLevel: 'II',
          acceptCritical: 0,
          isDefault: false,
        }}
        submitLabel="Create"
        onSubmit={async (v) => {
          await api.createPlan(v);
          notifySuccess('Sampling plan created.');
          await invalidate(['qa', 'plans']);
        }}
      />
      <Drawer
        opened={openId !== null}
        onClose={() => setOpenId(null)}
        title="Sampling plan bands"
        position="right"
        size="lg"
      >
        {openId && <PlanBands id={openId} />}
      </Drawer>
    </ListPage>
  );
}

function PlanBands({ id }: { id: string }) {
  const api = useQaApi();
  const q = useQuery({ queryKey: ['qa', 'plan', id], queryFn: () => api.plan(id) });
  return (
    <QueryState query={q}>
      {(p) => (
        <Stack gap="xs">
          <Text fz="sm" fw={600}>
            {p.code} · {p.name}
          </Text>
          <Table fz="xs" withTableBorder aria-label="Sampling bands">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Lot size</Table.Th>
                <Table.Th>Code</Table.Th>
                <Table.Th style={{ textAlign: 'right' }}>Sample</Table.Th>
                <Table.Th style={{ textAlign: 'right' }}>Major Ac/Re</Table.Th>
                <Table.Th style={{ textAlign: 'right' }}>Minor Ac/Re</Table.Th>
                <Table.Th style={{ textAlign: 'right' }}>Critical Ac</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {p.bands.map((b) => (
                <Table.Tr key={b.id}>
                  <Table.Td>
                    {b.lotMin}–{b.lotMax ?? '∞'}
                  </Table.Td>
                  <Table.Td>{b.codeLetter}</Table.Td>
                  <Table.Td style={{ textAlign: 'right' }}>{b.sampleSize}</Table.Td>
                  <Table.Td style={{ textAlign: 'right' }}>
                    {b.acceptMajor}/{b.rejectMajor}
                  </Table.Td>
                  <Table.Td style={{ textAlign: 'right' }}>
                    {b.acceptMinor}/{b.rejectMinor}
                  </Table.Td>
                  <Table.Td style={{ textAlign: 'right' }}>{b.acceptCritical}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Stack>
      )}
    </QueryState>
  );
}
