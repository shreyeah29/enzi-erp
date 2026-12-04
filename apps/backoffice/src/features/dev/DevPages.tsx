import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  ScrollArea,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Textarea,
} from '@mantine/core';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { BomLine, Sample, TechPack } from '../../api/module-types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  DataGrid,
  describeError,
  FormDrawer,
  formatDate,
  formatDateTime,
  formatNumber,
  humanize,
  ListPage,
  notifySuccess,
  PageHeader,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';

function Failure({ error }: { error: unknown }) {
  const d = describeError(error);
  return (
    <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
      {d.message}
    </Alert>
  );
}

/** Style code lookup for DEV lists (tech packs and samples carry the style id only). */
function useStyleCodes() {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['pim', 'styles', {}],
    queryFn: () => api.pim.styles(),
    enabled: can('pim.style.view'),
  });
  const byId = new Map((q.data ?? []).map((s) => [s.id, s]));
  return (id: string | undefined) => (id ? (byId.get(id)?.styleCode ?? id.slice(0, 8)) : '');
}

// ---------------------------------------------------------------- tech packs

export function TechPacksPage() {
  const api = useApi();
  const navigate = useNavigate();
  const styleCode = useStyleCodes();
  const [status, setStatus] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['dev', 'tech-packs', status],
    queryFn: () => api.dev.techPacks({ status: status ?? undefined }),
  });
  const columns: Column<TechPack>[] = [
    { key: 'style', header: 'Style', accessor: (r) => styleCode(r.styleId) },
    { key: 'versionNo', header: 'Version', align: 'right' },
    { key: 'pomCount', header: 'POMs', align: 'right', accessor: (r) => r.pomCount ?? 0 },
    { key: 'bomLineCount', header: 'BOM lines', align: 'right', accessor: (r) => r.bomLineCount ?? 0 },
    {
      key: 'releasedAt',
      header: 'Released',
      render: (r) => formatDateTime(r.releasedAt),
      accessor: (r) => r.releasedAt,
    },
    { key: 'releasedByName', header: 'Released by', accessor: (r) => r.releasedByName ?? '' },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Tech packs"
      description="Versioned specifications per style: measurements (POM × size) and BOM."
      label="Tech packs"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/design/tech-packs/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={['draft', 'released', 'superseded'].map((s) => ({ value: s, label: humanize(s) }))}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function TechPackDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const styleCode = useStyleCodes();
  const q = useQuery({ queryKey: ['dev', 'tech-pack', id], queryFn: () => api.dev.techPack(id) });
  const release = useMutation({
    mutationFn: () => api.dev.releaseTechPack(id),
    onSuccess: () => notifySuccess('Tech pack released.'),
    onSettled: () => invalidate(['dev']),
  });
  if (q.isPending) return <Loader aria-label="Loading" />;
  if (q.isError) return <Failure error={q.error} />;
  const t = q.data;
  const m = t.measurements;
  const bomColumns: Column<BomLine>[] = [
    {
      key: 'materialCode',
      header: 'Material',
      render: (b) => <Code>{b.materialCode}</Code>,
      accessor: (b) => b.materialCode,
    },
    { key: 'materialName', header: 'Name' },
    { key: 'placement', header: 'Placement', accessor: (b) => b.placement ?? '' },
    { key: 'styleColourCode', header: 'Colourway', accessor: (b) => b.styleColourCode ?? 'All' },
    {
      key: 'consumptionPerUnit',
      header: 'Consumption',
      align: 'right',
      accessor: (b) => (b.consumptionPerUnit ? `${formatNumber(b.consumptionPerUnit)} ${b.uom ?? ''}` : '–'),
    },
    { key: 'wastagePct', header: 'Wastage %', align: 'right', accessor: (b) => formatNumber(b.wastagePct) },
    { key: 'suppliedBy', header: 'Supplied by', accessor: (b) => humanize(b.suppliedBy) },
  ];
  return (
    <Stack>
      <PageHeader
        title={`Tech pack ${styleCode(t.styleId)} v${t.versionNo}`}
        description={t.notes ?? undefined}
        actions={
          <>
            <StatusBadge status={t.status} />
            {t.allowedActions.includes('release') && can('dev.techpack.release') && (
              <Button
                size="xs"
                loading={release.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: 'Release this tech pack?',
                      message:
                        'The released version is used for samples and POs; the previous one is superseded.',
                      confirmLabel: 'Release',
                    })
                  )
                    release.mutate();
                }}
              >
                Release
              </Button>
            )}
            <Button size="xs" variant="subtle" component={Link} to="/design/tech-packs">
              Back
            </Button>
          </>
        }
      />
      <Card withBorder padding="sm">
        <Text fw={600} mb="xs">
          Measurements (cm)
        </Text>
        {m.points.length === 0 ? (
          <Text c="dimmed" fz="sm">
            No points of measure yet.
          </Text>
        ) : (
          <ScrollArea type="auto">
            <Table
              withTableBorder
              withColumnBorders
              fz="xs"
              verticalSpacing={4}
              aria-label="Measurement grid"
            >
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>POM</Table.Th>
                  <Table.Th>Description</Table.Th>
                  <Table.Th>Tol −/+</Table.Th>
                  {m.sizes.map((s) => (
                    <Table.Th key={s.id} style={{ textAlign: 'right' }}>
                      {s.code}
                    </Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {m.points.map((p) => (
                  <Table.Tr key={p.id}>
                    <Table.Td>
                      <Code>{p.pomCode}</Code>
                    </Table.Td>
                    <Table.Td>{p.description}</Table.Td>
                    <Table.Td>
                      {formatNumber(p.toleranceMinusCm)} / {formatNumber(p.tolerancePlusCm)}
                    </Table.Td>
                    {m.sizes.map((s) => (
                      <Table.Td key={s.id} style={{ textAlign: 'right' }}>
                        {formatNumber(p.values[s.code] ?? null)}
                      </Table.Td>
                    ))}
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </ScrollArea>
        )}
      </Card>
      <Text fw={600}>Bill of materials</Text>
      <DataGrid label="BOM" rows={t.bom} columns={bomColumns} rowKey={(b) => b.id} searchable={false} />
    </Stack>
  );
}

// ---------------------------------------------------------------- samples

export function SamplesPage() {
  const api = useApi();
  const navigate = useNavigate();
  const styleCode = useStyleCodes();
  const [status, setStatus] = useState<string | null>('open');
  const q = useQuery({
    queryKey: ['dev', 'samples', status],
    queryFn: () => api.dev.samples({ status: status ?? undefined }),
  });
  const columns: Column<Sample>[] = [
    {
      key: 'sampleNo',
      header: 'Sample',
      render: (r) => <Code>{r.sampleNo}</Code>,
      accessor: (r) => r.sampleNo,
    },
    { key: 'style', header: 'Style', accessor: (r) => styleCode(r.styleId) },
    {
      key: 'sampleType',
      header: 'Type',
      render: (r) => humanize(r.sampleType),
      accessor: (r) => r.sampleType,
    },
    {
      key: 'gatesBulk',
      header: 'Gates bulk',
      render: (r) => (r.gatesBulk ? <Badge size="xs">Bulk gate</Badge> : ''),
      accessor: (r) => r.gatesBulk,
    },
    {
      key: 'requestedOn',
      header: 'Requested',
      render: (r) => formatDate(r.requestedOn),
      accessor: (r) => r.requestedOn,
    },
    {
      key: 'dueOn',
      header: 'Due',
      render: (r) => (
        <Text fz="sm" c={r.overdue ? 'red' : undefined}>
          {formatDate(r.dueOn)}
        </Text>
      ),
      accessor: (r) => r.dueOn,
    },
    {
      key: 'designerDecision',
      header: 'Designer',
      render: (r) => <StatusBadge status={r.designerDecision} />,
    },
    { key: 'founderDecision', header: 'Founder', render: (r) => <StatusBadge status={r.founderDecision} /> },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Samples"
      description="Proto, fit and pre-production samples with designer and founder reviews (spec UI-06)."
      label="Samples"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/design/samples/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={[
            'open',
            'requested',
            'received',
            'under_review',
            'approved',
            'changes_required',
            'rejected',
          ].map((s) => ({ value: s, label: humanize(s) }))}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function SampleDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [comment, setComment] = useState('');
  const [reviewRole, setReviewRole] = useState<'designer' | 'founder' | null>(null);
  const q = useQuery({ queryKey: ['dev', 'sample', id], queryFn: () => api.dev.sample(id) });
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => notifySuccess('Sample updated.'),
    onSettled: () => invalidate(['dev']),
  });
  if (q.isPending) return <Loader aria-label="Loading" />;
  if (q.isError) return <Failure error={q.error} />;
  const s = q.data;
  const reviewable = ['received', 'under_review', 'changes_required'].includes(s.status);
  const roles = (['designer', 'founder'] as const).filter((r) => can(`dev.sample.review.${r}`));

  return (
    <Stack>
      <PageHeader
        title={`Sample ${s.sampleNo}`}
        description={`${humanize(s.sampleType)} · quantity ${s.quantity}${s.gatesBulk ? ' · gates bulk approval' : ''}`}
        actions={
          <>
            <StatusBadge status={s.status} />
            {s.status === 'requested' && (can('dev.sample.manage') || can('dev.sample.request')) && (
              <Button size="xs" onClick={() => run.mutate(() => api.dev.receiveSample(s.id))}>
                Mark received
              </Button>
            )}
            {reviewable &&
              roles.map((r) => (
                <Button key={r} size="xs" variant="light" onClick={() => setReviewRole(r)}>
                  Review as {r}
                </Button>
              ))}
            <Button size="xs" variant="subtle" component={Link} to="/design/samples">
              Back
            </Button>
          </>
        }
      />
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Stack>
          <Card withBorder padding="sm">
            <Table fz="sm" verticalSpacing={2}>
              <Table.Tbody>
                <Table.Tr>
                  <Table.Th>Requested</Table.Th>
                  <Table.Td>{formatDate(s.requestedOn)}</Table.Td>
                </Table.Tr>
                <Table.Tr>
                  <Table.Th>Due</Table.Th>
                  <Table.Td>{formatDate(s.dueOn) || '–'}</Table.Td>
                </Table.Tr>
                <Table.Tr>
                  <Table.Th>Received</Table.Th>
                  <Table.Td>{formatDate(s.receivedOn) || '–'}</Table.Td>
                </Table.Tr>
                <Table.Tr>
                  <Table.Th>Tech pack</Table.Th>
                  <Table.Td>
                    <Link to="/design/tech-packs/$id" params={{ id: s.techPackId }}>
                      Open tech pack
                    </Link>
                  </Table.Td>
                </Table.Tr>
              </Table.Tbody>
            </Table>
            {s.instructions && (
              <Text fz="sm" mt="xs">
                {s.instructions}
              </Text>
            )}
          </Card>
          <Card withBorder padding="sm">
            <Text fw={600} mb="xs">
              Reviews
            </Text>
            {s.reviews.length === 0 ? (
              <Text c="dimmed" fz="sm">
                No reviews yet. Bulk approval needs both the designer and the founder.
              </Text>
            ) : (
              <Table fz="sm" aria-label="Sample reviews">
                <Table.Tbody>
                  {s.reviews.map((r) => (
                    <Table.Tr key={r.id}>
                      <Table.Td>{humanize(r.reviewerRole)}</Table.Td>
                      <Table.Td>
                        <StatusBadge status={r.decision} />
                      </Table.Td>
                      <Table.Td>{r.reviewerName}</Table.Td>
                      <Table.Td>{r.comments}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
        </Stack>
        <Card withBorder padding="sm">
          <Text fw={600} mb="xs">
            Comments
          </Text>
          <Stack gap={6}>
            {s.comments.map((c) => (
              <div key={c.id}>
                <Text fz="xs" c="dimmed">
                  {formatDateTime(c.at)} · {c.byName ?? 'system'}
                </Text>
                <Text fz="sm">{c.body}</Text>
              </div>
            ))}
            <Textarea
              aria-label="New comment"
              placeholder="Add a fit or factory comment"
              autosize
              minRows={2}
              value={comment}
              onChange={(e) => setComment(e.currentTarget.value)}
            />
            <Group justify="flex-end">
              <Button
                size="xs"
                variant="default"
                disabled={!comment.trim()}
                onClick={() =>
                  run.mutate(() => api.dev.commentSample(s.id, comment.trim()), {
                    onSuccess: () => setComment(''),
                  })
                }
              >
                Add comment
              </Button>
            </Group>
          </Stack>
        </Card>
      </SimpleGrid>
      <FormDrawer
        opened={reviewRole !== null}
        onClose={() => setReviewRole(null)}
        title={`Review as ${reviewRole ?? ''}`}
        fields={[
          {
            name: 'decision',
            label: 'Decision',
            kind: 'select',
            required: true,
            options: ['approved', 'changes_required', 'rejected'].map((d) => ({
              value: d,
              label: humanize(d),
            })),
          },
          { name: 'comments', label: 'Comments', kind: 'textarea', description: 'Required unless approving' },
        ]}
        initialValues={{ decision: 'approved', comments: '' }}
        submitLabel="Record review"
        onSubmit={async (v) => {
          if (v.decision !== 'approved' && !v.comments)
            throw new Error('Comments are required unless you approve.');
          await api.dev.reviewSample(s.id, {
            role: reviewRole!,
            decision: String(v.decision),
            ...(v.comments ? { comments: String(v.comments) } : {}),
          });
          notifySuccess('Review recorded.');
          await invalidate(['dev']);
        }}
      />
    </Stack>
  );
}
