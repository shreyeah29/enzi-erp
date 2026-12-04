import { Button, Code, Drawer, Group, Select, Stack, Table, Text, TextInput } from '@mantine/core';
import { IconPencil, IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import type { Material, MaterialType } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  type FieldDef,
  FormDrawer,
  formatNumber,
  humanize,
  ListPage,
  notifySuccess,
  StatusBadge,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';

const TYPES: MaterialType[] = ['fabric', 'trim', 'label', 'packaging', 'other'];

export function MaterialsPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [type, setType] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Material | 'new' | null>(null);
  const filter = { type: type ?? undefined, search: search || undefined };
  const q = useQuery({ queryKey: ['pim', 'materials', filter], queryFn: () => api.pim.materials(filter) });
  const detail = useQuery({
    queryKey: ['pim', 'material', selectedId],
    queryFn: () => api.pim.material(selectedId!),
    enabled: !!selectedId,
  });
  const uoms = useQuery({ queryKey: ['org', 'uoms'], queryFn: () => api.org.uoms() });
  const manage = can('pim.material.manage');
  const current = editing && editing !== 'new' ? editing : null;

  const columns: Column<Material>[] = [
    {
      key: 'materialCode',
      header: 'Code',
      render: (r) => <Code>{r.materialCode}</Code>,
      accessor: (r) => r.materialCode,
    },
    { key: 'name', header: 'Name' },
    {
      key: 'materialType',
      header: 'Type',
      render: (r) => humanize(r.materialType),
      accessor: (r) => r.materialType,
    },
    { key: 'composition', header: 'Composition', accessor: (r) => r.composition ?? '' },
    {
      key: 'gsm',
      header: 'GSM',
      align: 'right',
      render: (r) => formatNumber(r.gsm),
      accessor: (r) => Number(r.gsm ?? 0),
    },
    { key: 'widthCm', header: 'Width (cm)', align: 'right', render: (r) => formatNumber(r.widthCm) },
    { key: 'baseUom', header: 'UOM' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  const fields: FieldDef[] = [
    ...(current ? [] : [{ name: 'materialCode', label: 'Code', required: true, uppercase: true }]),
    { name: 'name', label: 'Name', required: true },
    {
      name: 'materialType',
      label: 'Type',
      kind: 'select',
      required: true,
      options: TYPES.map((t) => ({ value: t, label: humanize(t) })),
    },
    { name: 'composition', label: 'Composition', placeholder: '88% polyamide, 12% elastane' },
    { name: 'construction', label: 'Construction', placeholder: 'Single jersey' },
    { name: 'gsm', label: 'GSM', hidden: (v) => v.materialType !== 'fabric' },
    { name: 'widthCm', label: 'Width (cm)', hidden: (v) => v.materialType !== 'fabric' },
    {
      name: 'baseUom',
      label: 'Base UOM',
      kind: 'select',
      required: true,
      options: (uoms.data ?? []).map((u) => ({ value: u.code, label: `${u.code} · ${u.name}` })),
    },
    ...(current
      ? [
          {
            name: 'status',
            label: 'Status',
            kind: 'select' as const,
            required: true,
            options: ['active', 'inactive'].map((s) => ({ value: s, label: humanize(s) })),
          },
        ]
      : []),
  ];

  const m = detail.data;
  return (
    <ListPage
      title="Materials"
      description="Fabrics, trims, labels and packaging used in BOMs and material POs."
      label="Materials"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setSelectedId(r.id)}
      filters={
        <>
          <TextInput
            size="xs"
            label="Search"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Type"
            placeholder="Any"
            clearable
            data={TYPES.map((t) => ({ value: t, label: humanize(t) }))}
            value={type}
            onChange={setType}
          />
        </>
      }
      actions={
        manage && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing('new')}>
            New material
          </Button>
        )
      }
    >
      <Drawer
        opened={selectedId !== null}
        onClose={() => setSelectedId(null)}
        title={m ? `${m.materialCode} · ${m.name}` : 'Material'}
        position="right"
        size="lg"
      >
        {m && (
          <Stack>
            <Group gap="xs">
              <StatusBadge status={m.status} />
              <Text fz="sm">{humanize(m.materialType)}</Text>
              {manage && (
                <Button
                  size="compact-xs"
                  variant="light"
                  leftSection={<IconPencil size={12} />}
                  onClick={() => setEditing(m)}
                >
                  Edit
                </Button>
              )}
            </Group>
            <Table fz="sm" verticalSpacing={2}>
              <Table.Tbody>
                {(
                  [
                    ['Composition', m.composition],
                    ['Construction', m.construction],
                    ['GSM', formatNumber(m.gsm)],
                    ['Width (cm)', formatNumber(m.widthCm)],
                    ['Base UOM', m.baseUom],
                    ['Technologies', m.technologies.map((t) => t.name).join(', ')],
                  ] as const
                ).map(([k, v]) => (
                  <Table.Tr key={k}>
                    <Table.Th w="35%">{k}</Table.Th>
                    <Table.Td>{v || '–'}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            <Text fw={600} fz="sm">
              UOM conversions
            </Text>
            {m.conversions.length === 0 ? (
              <Text c="dimmed" fz="sm">
                None (global conversions apply).
              </Text>
            ) : (
              <Table fz="sm" withTableBorder aria-label="Material conversions">
                <Table.Tbody>
                  {m.conversions.map((c) => (
                    <Table.Tr key={c.id}>
                      <Table.Td>
                        1 {c.fromUom} = {formatNumber(c.factor)} {c.toUom}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Stack>
        )}
      </Drawer>
      <FormDrawer
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={current ? `Edit ${current.materialCode}` : 'New material'}
        schema={z.object({
          materialCode: z
            .string()
            .regex(/^[A-Z0-9][A-Z0-9-]*$/, 'Upper-case letters, digits and -')
            .optional(),
          gsm: z
            .string()
            .regex(/^\d+(\.\d{1,2})?$/, 'A number')
            .optional(),
          widthCm: z
            .string()
            .regex(/^\d+(\.\d{1,2})?$/, 'A number')
            .optional(),
        })}
        fields={fields}
        initialValues={
          current
            ? {
                name: current.name,
                materialType: current.materialType,
                composition: current.composition ?? '',
                construction: current.construction ?? '',
                gsm: current.gsm ?? '',
                widthCm: current.widthCm ?? '',
                baseUom: current.baseUom,
                status: current.status,
              }
            : {
                materialCode: '',
                name: '',
                materialType: 'fabric',
                composition: '',
                construction: '',
                gsm: '',
                widthCm: '',
                baseUom: 'M',
              }
        }
        onSubmit={async (v) => {
          if (current) {
            await api.pim.updateMaterial(current.id, v, current.rowVersion);
            notifySuccess(`Material ${current.materialCode} updated.`);
          } else {
            await api.pim.createMaterial(v);
            notifySuccess(`Material ${String(v.materialCode)} created.`);
          }
          await invalidate(['pim', 'materials'], ['pim', 'material']);
        }}
      />
    </ListPage>
  );
}
