import { Button, Checkbox, Code, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  FormDrawer,
  formatDate,
  formatDateTime,
  formatNumber,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  shortId,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { LocationFilter, StatusFilter, useLocationLabel } from '../inv/shared.js';
import { type Manifest, type ManifestDetail, type Package, type PackageDetail, useWmsApi } from './api.js';

const packageColumns = (loc: (id: string) => string): Column<Package>[] => [
  {
    key: 'packageNo',
    header: 'Package',
    render: (k) => <Code>{k.packageNo}</Code>,
    accessor: (k) => k.packageNo,
  },
  {
    key: 'packageType',
    header: 'Type',
    render: (k) => humanize(k.packageType),
    accessor: (k) => k.packageType,
  },
  { key: 'location', header: 'Location', accessor: (k) => loc(k.locationId) },
  { key: 'units', header: 'Units', align: 'right', accessor: (k) => k.units ?? '' },
  {
    key: 'weightKg',
    header: 'Weight (kg)',
    align: 'right',
    render: (k) => formatNumber(k.weightKg),
    accessor: (k) => Number(k.weightKg ?? 0),
  },
  {
    key: 'courier',
    header: 'Courier / AWB',
    accessor: (k) => [k.courierCode, k.courierAwb].filter(Boolean).join(' · '),
  },
  { key: 'manifest', header: 'Manifest', accessor: (k) => (k.manifestId ? 'Yes' : '') },
  { key: 'status', header: 'Status', render: (k) => <StatusBadge status={k.status} /> },
];

/** Packed parcels and cartons; parcels of one warehouse can be put on a courier manifest. */
export function PackagesPage() {
  const wms = useWmsApi();
  const navigate = useNavigate();
  const { can } = useAuth();
  const loc = useLocationLabel();
  const invalidate = useInvalidate();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>('packed');
  const [selected, setSelected] = useState<string[]>([]);
  const [manifesting, setManifesting] = useState(false);
  const filter = { locationId: locationId ?? undefined, status: status ?? undefined };
  const q = useQuery({ queryKey: ['wms', 'packages', filter], queryFn: () => wms.packages(filter) });
  // Manifests are per warehouse: selection needs a location filter.
  const selectable = (k: Package) =>
    !!locationId && k.packageType === 'parcel' && !k.manifestId && k.status !== 'cancelled';
  const canManifest = can('wms.dispatch') && !!locationId;
  const columns: Column<Package>[] = [
    ...(canManifest
      ? [
          {
            key: 'select',
            header: '',
            sortable: false,
            render: (k: Package) =>
              selectable(k) ? (
                <Checkbox
                  size="xs"
                  aria-label={`Select ${k.packageNo}`}
                  checked={selected.includes(k.id)}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    setSelected((s) => (e.currentTarget.checked ? [...s, k.id] : s.filter((x) => x !== k.id)))
                  }
                />
              ) : null,
          } satisfies Column<Package>,
        ]
      : []),
    ...packageColumns(loc),
  ];
  return (
    <ListPage
      title="Packages"
      description="Packed parcels (online) and cartons (transfers)."
      label="Packages"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(k) => k.id}
      onRowClick={(k) => void navigate({ to: '/warehouse/packages/$id', params: { id: k.id } })}
      actions={
        canManifest && (
          <Button size="xs" disabled={!selected.length} onClick={() => setManifesting(true)}>
            Create manifest ({selected.length})
          </Button>
        )
      }
      filters={
        <>
          <LocationFilter
            value={locationId}
            onChange={(v) => {
              setLocationId(v);
              setSelected([]);
            }}
          />
          <StatusFilter
            statuses={['packed', 'dispatched', 'cancelled']}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    >
      <FormDrawer
        opened={manifesting}
        onClose={() => setManifesting(false)}
        title="Create courier manifest"
        intro={
          <Text fz="sm">
            {selected.length} parcel(s). Packed parcels are dispatched as they go on the manifest.
          </Text>
        }
        fields={[{ name: 'courierCode', label: 'Courier code', required: true, uppercase: true }]}
        initialValues={{ courierCode: '' }}
        submitLabel="Create manifest"
        onSubmit={async (v) => {
          const m = await wms.createManifest({
            locationId: locationId!,
            courierCode: String(v.courierCode),
            packageIds: selected,
          });
          notifySuccess(`Manifest ${m.manifestNo} created.`);
          setSelected([]);
          await invalidate(['wms']);
        }}
      />
    </ListPage>
  );
}

export function PackageDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const wms = useWmsApi();
  const q = useQuery({ queryKey: ['wms', 'package', id], queryFn: () => wms.package(id) });
  return <QueryState query={q}>{(k) => <PackageView k={k} />}</QueryState>;
}

function PackageView({ k }: { k: PackageDetail }) {
  const wms = useWmsApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const loc = useLocationLabel();
  const invalidate = useInvalidate();
  const [labelling, setLabelling] = useState(false);
  const act = useAction((a: 'dispatch' | 'cancel') => wms.packageAction(k.id, a), {
    success: (r) => `Package ${r.packageNo} is now ${humanize(r.status).toLowerCase()}.`,
    invalidate: [['wms'], ['inv']],
  });
  const packed = k.status === 'packed';
  return (
    <Stack>
      <PageHeader
        title={`Package ${k.packageNo}`}
        description={`${loc(k.locationId)} · ${humanize(k.packageType)}`}
        actions={
          <>
            <StatusBadge status={k.status} />
            {packed && k.packageType === 'parcel' && !k.courierAwb && can('wms.pack.execute') && (
              <Button size="xs" variant="light" onClick={() => setLabelling(true)}>
                Courier label
              </Button>
            )}
            {packed && can('wms.dispatch') && (
              <Button size="xs" loading={act.isPending} onClick={() => act.mutate('dispatch')}>
                Dispatch
              </Button>
            )}
            {packed && can('wms.pack.execute') && (
              <Button
                size="xs"
                color="red"
                variant="light"
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Cancel ${k.packageNo}?`,
                      message: 'The package is unpacked; its units go back to picked stock.',
                      danger: true,
                      confirmLabel: 'Cancel package',
                    })
                  )
                    act.mutate('cancel');
                }}
              >
                Cancel
              </Button>
            )}
            <BackButton to="/warehouse/packages" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Weight (kg)', formatNumber(k.weightKg)],
          ['Dimensions (cm)', k.dimsCm],
          ['Courier / AWB', [k.courierCode, k.courierAwb].filter(Boolean).join(' · ')],
          ['Dispatched', formatDateTime(k.dispatchedAt)],
        ]}
      />
      {k.manifestId && (
        <Text fz="sm">
          On manifest{' '}
          <Link to="/warehouse/manifests/$id" params={{ id: k.manifestId }}>
            {shortId(k.manifestId)}
          </Link>
        </Text>
      )}
      <DataGrid
        label="Package lines"
        rows={k.lines}
        columns={[
          { key: 'skuCode', header: 'SKU', accessor: (l) => l.skuCode ?? shortId(l.skuId) },
          { key: 'qty', header: 'Qty', align: 'right' },
        ]}
        rowKey={(l) => l.id}
        searchable={false}
      />
      <FormDrawer
        opened={labelling}
        onClose={() => setLabelling(false)}
        title={`Courier label for ${k.packageNo}`}
        intro={<Text fz="sm">Leave the AWB empty to book one with the courier integration.</Text>}
        fields={[
          { name: 'courierCode', label: 'Courier code', uppercase: true },
          { name: 'courierAwb', label: 'AWB' },
        ]}
        initialValues={{ courierCode: k.courierCode ?? '', courierAwb: '' }}
        submitLabel="Save label"
        onSubmit={async (v) => {
          await wms.labelPackage(k.id, v as { courierCode?: string; courierAwb?: string });
          notifySuccess(`Label recorded for ${k.packageNo}.`);
          await invalidate(['wms']);
        }}
      />
    </Stack>
  );
}

export function ManifestsPage() {
  const wms = useWmsApi();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [locationId, setLocationId] = useState<string | null>(null);
  const filter = { locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['wms', 'manifests', filter], queryFn: () => wms.manifests(filter) });
  const columns: Column<Manifest>[] = [
    {
      key: 'manifestNo',
      header: 'Manifest',
      render: (m) => <Code>{m.manifestNo}</Code>,
      accessor: (m) => m.manifestNo,
    },
    { key: 'location', header: 'Location', accessor: (m) => loc(m.locationId) },
    { key: 'courierCode', header: 'Courier' },
    { key: 'packageCount', header: 'Parcels', align: 'right' },
    {
      key: 'createdAt',
      header: 'Created',
      render: (m) => formatDate(m.createdAt),
      accessor: (m) => m.createdAt,
    },
    {
      key: 'handedOverAt',
      header: 'Handed over',
      render: (m) => formatDateTime(m.handedOverAt),
      accessor: (m) => m.handedOverAt,
    },
  ];
  return (
    <ListPage
      title="Manifests"
      description="Courier hand-over manifests. Create one from the packages list."
      label="Manifests"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(m) => m.id}
      onRowClick={(m) => void navigate({ to: '/warehouse/manifests/$id', params: { id: m.id } })}
      filters={<LocationFilter value={locationId} onChange={setLocationId} />}
    />
  );
}

export function ManifestDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const wms = useWmsApi();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const q = useQuery({ queryKey: ['wms', 'manifest', id], queryFn: () => wms.manifest(id) });
  return (
    <QueryState query={q}>
      {(m: ManifestDetail) => (
        <Stack>
          <PageHeader
            title={`Manifest ${m.manifestNo}`}
            description={`${loc(m.locationId)} → ${m.courierCode}`}
            actions={<BackButton to="/warehouse/manifests" />}
          />
          <InfoGrid
            items={[
              ['Parcels', m.packageCount],
              ['Created', formatDateTime(m.createdAt)],
              ['Handed over', formatDateTime(m.handedOverAt)],
              ['Document', m.fileId ? 'Generated' : '–'],
            ]}
          />
          <DataGrid
            label="Manifest parcels"
            rows={m.packages}
            columns={packageColumns(loc)}
            rowKey={(k) => k.id}
            onRowClick={(k) => void navigate({ to: '/warehouse/packages/$id', params: { id: k.id } })}
            searchable={false}
          />
        </Stack>
      )}
    </QueryState>
  );
}
