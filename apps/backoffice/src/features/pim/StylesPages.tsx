import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import type { Sku, StyleAction, StyleDetail, StyleListItem } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  describeError,
  FormDrawer,
  humanize,
  ListPage,
  notifySuccess,
  PageHeader,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { SizeColourMatrix } from '../../components/SizeColourMatrix.js';
import { useInvalidate } from '../org/hooks.js';

const STYLE_STATUSES = ['draft', 'in_development', 'approved', 'active', 'discontinued'];
const GENDERS = ['men', 'women', 'unisex', 'na'];

const ACTION_LABELS: Record<StyleAction, string> = {
  start_development: 'Start development',
  approve: 'Approve',
  activate: 'Activate',
  discontinue: 'Discontinue',
  reopen: 'Reopen',
};
/** Actions the API exposes as POST /styles/:id/actions/:action (approve is reached through DEV sample approval). */
const API_ACTIONS: StyleAction[] = ['start_development', 'activate', 'discontinue', 'reopen'];

function usePimLookups(enabled = true) {
  const api = useApi();
  const seasons = useQuery({ queryKey: ['pim', 'seasons'], queryFn: () => api.pim.seasons(), enabled });
  const categories = useQuery({
    queryKey: ['pim', 'categories'],
    queryFn: () => api.pim.categories(),
    enabled,
  });
  const scales = useQuery({ queryKey: ['pim', 'size-scales'], queryFn: () => api.pim.sizeScales(), enabled });
  const colours = useQuery({ queryKey: ['pim', 'colours'], queryFn: () => api.pim.colours(), enabled });
  return { seasons, categories, scales, colours };
}

export function StylesPage() {
  const api = useApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [seasonId, setSeasonId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const lk = usePimLookups();
  const filter = {
    search: search || undefined,
    status: status ?? undefined,
    seasonId: seasonId ?? undefined,
  };
  const q = useQuery({ queryKey: ['pim', 'styles', filter], queryFn: () => api.pim.styles(filter) });
  const seasonOptions = (lk.seasons.data ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }));

  const columns: Column<StyleListItem>[] = [
    {
      key: 'styleCode',
      header: 'Style',
      render: (r) => <Code>{r.styleCode}</Code>,
      accessor: (r) => r.styleCode,
    },
    { key: 'name', header: 'Name' },
    { key: 'categoryCode', header: 'Category' },
    { key: 'seasonCode', header: 'Season', accessor: (r) => r.seasonCode ?? '' },
    { key: 'gender', header: 'Gender', render: (r) => humanize(r.gender), accessor: (r) => r.gender },
    { key: 'sizeScaleCode', header: 'Size scale' },
    { key: 'colourCount', header: 'Colours', align: 'right', accessor: (r) => r.colourCount ?? 0 },
    { key: 'hsnCode', header: 'HSN', accessor: (r) => r.hsnCode ?? '' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Styles"
      description="Style master: colourways and SKUs per size (spec UI-05)."
      label="Styles"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/pim/styles/$id', params: { id: r.id } })}
      filters={
        <>
          <TextInput
            size="xs"
            label="Search"
            placeholder="Code or name"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={STYLE_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Season"
            placeholder="Any"
            clearable
            data={seasonOptions}
            value={seasonId}
            onChange={setSeasonId}
          />
        </>
      }
      actions={
        can('pim.style.manage') && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            New style
          </Button>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New style"
        schema={z.object({
          styleCode: z
            .string()
            .regex(/^[A-Z0-9][A-Z0-9-]*$/, 'Upper-case letters, digits and -')
            .max(20),
        })}
        fields={[
          { name: 'styleCode', label: 'Style code', required: true, uppercase: true },
          { name: 'name', label: 'Name', required: true },
          {
            name: 'categoryId',
            label: 'Category',
            kind: 'select',
            required: true,
            searchable: true,
            description: 'Choose a leaf category',
            options: (lk.categories.data ?? []).map((c) => ({ value: c.id, label: `${c.path} · ${c.name}` })),
          },
          {
            name: 'gender',
            label: 'Gender',
            kind: 'select',
            required: true,
            options: GENDERS.map((g) => ({ value: g, label: humanize(g) })),
          },
          { name: 'seasonId', label: 'Season', kind: 'select', required: true, options: seasonOptions },
          {
            name: 'sizeScaleId',
            label: 'Size scale',
            kind: 'select',
            required: true,
            options: (lk.scales.data ?? []).map((s) => ({
              value: s.id,
              label: `${s.code} (${s.sizes.map((z) => z.code).join(' ')})`,
            })),
          },
          { name: 'description', label: 'Description', kind: 'textarea' },
          { name: 'careInstructions', label: 'Care instructions', kind: 'textarea' },
          { name: 'isApparel', label: 'Apparel (needs size-based GST)', kind: 'checkbox' },
        ]}
        initialValues={{
          styleCode: '',
          name: '',
          categoryId: '',
          gender: 'unisex',
          seasonId: seasonId ?? '',
          sizeScaleId: '',
          description: '',
          careInstructions: '',
          isApparel: true,
        }}
        onSubmit={async (v) => {
          const s = await api.pim.createStyle(v);
          notifySuccess(`Style ${s.styleCode} created.`);
          await invalidate(['pim', 'styles']);
          void navigate({ to: '/pim/styles/$id', params: { id: s.id } });
        }}
      />
    </ListPage>
  );
}

/** One SKU cell in the matrix: code, barcode and a status colour. */
function SkuCell({ sku }: { sku: Sku | undefined }) {
  if (!sku) return <Text c="dimmed">–</Text>;
  return (
    <Tooltip label={`${sku.skuCode}${sku.primaryBarcode ? ` · ${sku.primaryBarcode}` : ' · no barcode'}`}>
      <Stack gap={0} align="center">
        <Text fz="xs" ff="monospace">
          {sku.skuCode}
        </Text>
        <Group gap={4}>
          {sku.status !== 'active' && <StatusBadge status={sku.status} />}
          {!sku.primaryBarcode && (
            <Badge size="xs" color="orange" variant="light">
              No barcode
            </Badge>
          )}
        </Group>
      </Stack>
    </Tooltip>
  );
}

/** Style colour × size SKU matrix. */
export function SkuMatrix({ style }: { style: Pick<StyleDetail, 'colours' | 'skus'> }) {
  const sizes = new Map<string, { code: string; sort: number }>();
  for (const k of style.skus) sizes.set(k.sizeCode, { code: k.sizeCode, sort: k.sortOrder });
  const cols = [...sizes.values()]
    .sort((a, b) => a.sort - b.sort)
    .map((s) => ({ key: s.code, label: s.code }));
  const byCell = new Map(style.skus.map((k) => [`${k.styleColourId}|${k.sizeCode}`, k]));
  const rows = style.colours.map((c) => ({
    key: c.id,
    label: (
      <Group gap={6} wrap="nowrap">
        <span>
          {c.colourCode} · {c.colourName}
        </span>
        {c.bulkApproved && (
          <Badge size="xs" color="green" variant="light">
            Bulk approved
          </Badge>
        )}
      </Group>
    ),
  }));
  return (
    <SizeColourMatrix
      label="SKU matrix"
      rows={rows}
      cols={cols}
      cell={(r, c) => <SkuCell sku={byCell.get(`${r}|${c}`)} />}
      rowTotal={(r) => style.skus.filter((k) => k.styleColourId === r).length}
    />
  );
}

export function StyleDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [addingColour, setAddingColour] = useState(false);
  const q = useQuery({ queryKey: ['pim', 'style', id], queryFn: () => api.pim.style(id) });
  const completeness = useQuery({
    queryKey: ['pim', 'style', id, 'completeness'],
    queryFn: () => api.pim.completeness(id),
  });
  const manage = can('pim.style.manage');
  const lk = usePimLookups(manage);
  const action = useMutation({
    mutationFn: (a: StyleAction) => api.pim.styleAction(id, a),
    onSuccess: (s) => notifySuccess(`Style is now ${humanize(s.status).toLowerCase()}.`),
    onSettled: () => invalidate(['pim']),
  });

  if (q.isPending) return <Loader aria-label="Loading" />;
  if (q.isError) {
    const d = describeError(q.error);
    return (
      <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
        {d.message}
      </Alert>
    );
  }
  const s = q.data;
  const actions = manage ? s.allowedActions.filter((a) => API_ACTIONS.includes(a)) : [];
  const usedColours = new Set(s.colours.map((c) => c.colourId));

  return (
    <Stack>
      <PageHeader
        title={`${s.styleCode} · ${s.name}`}
        description={`${s.categoryCode} · ${humanize(s.gender)} · size scale ${s.sizeScaleCode}`}
        actions={
          <>
            <StatusBadge status={s.status} />
            {actions.map((a) => (
              <Button
                key={a}
                size="xs"
                variant={a === 'discontinue' ? 'light' : 'filled'}
                color={a === 'discontinue' ? 'red' : undefined}
                loading={action.isPending && action.variables === a}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `${ACTION_LABELS[a]} ${s.styleCode}?`,
                      message: `The style moves to the next status.`,
                      confirmLabel: ACTION_LABELS[a],
                      danger: a === 'discontinue',
                    })
                  )
                    action.mutate(a);
                }}
              >
                {ACTION_LABELS[a]}
              </Button>
            ))}
            <Button size="xs" variant="subtle" component={Link} to="/pim/styles">
              Back to styles
            </Button>
          </>
        }
      />
      {completeness.data && completeness.data.missing.length > 0 && (
        <Alert color="yellow" title="Not complete yet">
          Missing: {completeness.data.missing.map(humanize).join(', ')}
        </Alert>
      )}
      <SimpleGrid cols={{ base: 1, md: 3 }}>
        <Card withBorder padding="sm">
          <Table fz="sm" verticalSpacing={2}>
            <Table.Tbody>
              <Table.Tr>
                <Table.Th>HSN</Table.Th>
                <Table.Td>{s.hsnCode ?? '–'}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Th>Apparel</Table.Th>
                <Table.Td>{s.isApparel ? 'Yes' : 'No'}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Th>Technologies</Table.Th>
                <Table.Td>{s.technologies.map((t) => t.name).join(', ') || '–'}</Table.Td>
              </Table.Tr>
            </Table.Tbody>
          </Table>
        </Card>
        <Card withBorder padding="sm" style={{ gridColumn: 'span 2' }}>
          <Text fz="sm" fw={600}>
            Description
          </Text>
          <Text fz="sm">{s.description ?? '–'}</Text>
          <Text fz="sm" fw={600} mt="xs">
            Care
          </Text>
          <Text fz="sm">{s.careInstructions ?? '–'}</Text>
        </Card>
      </SimpleGrid>
      <Card withBorder padding="sm">
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Colourways and SKUs</Text>
          {manage && (
            <Button
              size="compact-xs"
              leftSection={<IconPlus size={12} />}
              onClick={() => setAddingColour(true)}
            >
              Add colourway
            </Button>
          )}
        </Group>
        <SkuMatrix style={s} />
      </Card>
      <FormDrawer
        opened={addingColour}
        onClose={() => setAddingColour(false)}
        title="Add colourway"
        intro="SKUs are generated for every size in the style's scale."
        fields={[
          {
            name: 'colourId',
            label: 'Colour',
            kind: 'select',
            required: true,
            searchable: true,
            options: (lk.colours.data ?? [])
              .filter((c) => !usedColours.has(c.id))
              .map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` })),
          },
          { name: 'unitWeightKg', label: 'Unit weight (kg)', placeholder: '0.250' },
        ]}
        initialValues={{ colourId: '', unitWeightKg: '' }}
        onSubmit={async (v) => {
          await api.pim.addStyleColour(id, v);
          notifySuccess('Colourway added and SKUs generated.');
          await invalidate(['pim', 'style', id]);
        }}
      />
    </Stack>
  );
}
