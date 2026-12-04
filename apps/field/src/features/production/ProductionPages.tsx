import {
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  NativeSelect,
  Stack,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { ProductionOrderDetail, ProgressIn } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { PhotoCapture } from '../../components/PhotoCapture.js';
import { ActionError, fmtDate, PageTitle, QueryState, StatusBadge, today } from '../../components/ui.js';

/** Production updates (spec §12.2): factory orders in planned or in-production status. */
export function OrdersPage() {
  const api = useApi();
  const q = useQuery({ queryKey: ['prd', 'orders'], queryFn: () => api.prd.orders() });
  return (
    <>
      <PageTitle title="Production orders" />
      <QueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <Text c="dimmed">No open production orders.</Text>
          ) : (
            <Stack gap="xs">
              {rows.map((o) => {
                const next = o.milestones?.find((m) => m.status !== 'done');
                return (
                  <Card key={o.poId} withBorder padding="sm" component={Link} to={`/production/${o.poId}`}>
                    <Group justify="space-between" wrap="nowrap">
                      <Text fw={600}>{o.poNo}</Text>
                      <Group gap={4}>
                        {o.daysLate ? (
                          <Badge color="red" variant="light">
                            {o.daysLate} days late
                          </Badge>
                        ) : null}
                        <StatusBadge status={o.status} />
                      </Group>
                    </Group>
                    <Text fz="sm">{o.supplierName}</Text>
                    <Text fz="sm" c="dimmed">
                      Ex-factory {fmtDate(o.exFactoryDate)}
                      {o.forecastExFactoryDate ? ` · forecast ${fmtDate(o.forecastExFactoryDate)}` : ''}
                    </Text>
                    {next && (
                      <Text fz="sm" c="dimmed">
                        Next: {next.name} (planned {fmtDate(next.plannedDate)})
                      </Text>
                    )}
                  </Card>
                );
              })}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}

export function OrderDetailPage() {
  const { poId } = useParams({ strict: false }) as { poId: string };
  const api = useApi();
  const q = useQuery({ queryKey: ['prd', 'order', poId], queryFn: () => api.prd.order(poId) });
  return <QueryState q={q}>{(o) => <OrderDetail order={o} />}</QueryState>;
}

function OrderDetail({ order: o }: { order: ProductionOrderDetail }) {
  return (
    <Stack>
      <Card withBorder padding="sm">
        <Group justify="space-between" wrap="nowrap">
          <Title order={1} fz="h3">
            {o.poNo}
          </Title>
          <StatusBadge status={o.status} />
        </Group>
        <Text fz="sm">{o.supplierName}</Text>
        <Text fz="sm" c="dimmed">
          Ex-factory {fmtDate(o.exFactoryDate)} · late after {fmtDate(o.lateAfter)}
          {o.forecastExFactoryDate ? ` · forecast ${fmtDate(o.forecastExFactoryDate)}` : ''}
        </Text>
        {o.openDelay && (
          <Badge color="red" variant="light" mt={4}>
            Delay open: {o.openDelay.daysLate} days late
          </Badge>
        )}
      </Card>
      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Milestones
        </Title>
        <Stack gap={4}>
          {o.milestones.map((m) => (
            <Group key={m.code} justify="space-between" wrap="nowrap">
              <div>
                <Text fz="sm" fw={500}>
                  {m.name}
                </Text>
                <Text fz="xs" c="dimmed">
                  planned {fmtDate(m.plannedDate)}
                  {m.forecastDate ? ` · forecast ${fmtDate(m.forecastDate)}` : ''}
                  {m.actualDate ? ` · actual ${fmtDate(m.actualDate)}` : ''} · qty {m.qtyCompleted}
                </Text>
              </div>
              <StatusBadge status={m.status} />
            </Group>
          ))}
        </Stack>
      </Card>
      <ProgressForm order={o} />
      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Updates
        </Title>
        {o.progressUpdates.length === 0 ? (
          <Text c="dimmed" fz="sm">
            No updates yet.
          </Text>
        ) : (
          <Stack gap="xs">
            {o.progressUpdates.map((u) => (
              <div key={u.id}>
                <Text fz="sm" fw={500}>
                  {fmtDate(u.reportDate)} · {u.milestoneName} · qty {u.qtyCompleted}
                </Text>
                <Text fz="xs" c="dimmed">
                  {u.enteredByName ?? ''}
                  {u.attachments.length ? ` · ${u.attachments.length} photo(s)` : ''}
                  {u.remarks ? ` · ${u.remarks}` : ''}
                </Text>
              </div>
            ))}
          </Stack>
        )}
      </Card>
    </Stack>
  );
}

/** Progress update with photos and forecast dates (spec §4.6 progress updates, §8.2 field/prd). */
function ProgressForm({ order: o }: { order: ProductionOrderDetail }) {
  const api = useApi();
  const qc = useQueryClient();
  const firstOpen = o.milestones.find((m) => m.status !== 'done') ?? o.milestones[0];
  const [form, setForm] = useState({
    milestoneCode: firstOpen?.code ?? '',
    reportDate: today(),
    qtyCompleted: '',
    milestoneDone: false,
    forecastDate: '',
    forecastExFactoryDate: '',
    remarks: '',
  });
  const [photos, setPhotos] = useState<{ id: string; name: string }[]>([]);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    // A changed form is a new action: do not reuse the key of a failed attempt with other data.
    post.reset();
  };

  const post = useIdempotentAction((key: string) => {
    const body: ProgressIn = {
      milestoneCode: form.milestoneCode,
      reportDate: form.reportDate,
      qtyCompleted: Number(form.qtyCompleted || 0),
      milestoneDone: form.milestoneDone,
      photoFileIds: photos.map((p) => p.id),
    };
    if (form.forecastDate && !form.milestoneDone) body.forecastDate = form.forecastDate;
    if (form.forecastExFactoryDate) body.forecastExFactoryDate = form.forecastExFactoryDate;
    if (form.remarks.trim()) body.remarks = form.remarks.trim();
    return api.prd.addProgress(o.poId, body, key);
  });

  const save = async () => {
    try {
      await post.run();
      notifySuccess('Progress update posted');
      setForm((f) => ({ ...f, qtyCompleted: '', remarks: '', milestoneDone: false, forecastDate: '' }));
      setPhotos([]);
      await qc.invalidateQueries({ queryKey: ['prd'] });
    } catch {
      // shown inline
    }
  };

  return (
    <Card withBorder padding="sm">
      <Title order={2} fz="h4" mb="xs">
        Post an update
      </Title>
      <Stack gap="sm">
        <NativeSelect
          label="Milestone"
          value={form.milestoneCode}
          onChange={(e) => set('milestoneCode', e.currentTarget.value)}
          data={o.milestones.map((m) => ({ value: m.code, label: m.name }))}
        />
        <TextInput
          label="Report date"
          type="date"
          value={form.reportDate}
          onChange={(e) => set('reportDate', e.currentTarget.value)}
        />
        <TextInput
          label="Quantity completed"
          inputMode="numeric"
          value={form.qtyCompleted}
          onChange={(e) => set('qtyCompleted', e.currentTarget.value.replace(/\D/g, ''))}
        />
        <Checkbox
          label="Milestone finished"
          checked={form.milestoneDone}
          onChange={(e) => set('milestoneDone', e.currentTarget.checked)}
        />
        {!form.milestoneDone && (
          <TextInput
            label="Forecast date for this milestone"
            type="date"
            value={form.forecastDate}
            onChange={(e) => set('forecastDate', e.currentTarget.value)}
          />
        )}
        <TextInput
          label="Forecast ex-factory date"
          type="date"
          value={form.forecastExFactoryDate}
          onChange={(e) => set('forecastExFactoryDate', e.currentTarget.value)}
        />
        <Textarea
          label="Remarks"
          autosize
          minRows={2}
          value={form.remarks}
          onChange={(e) => set('remarks', e.currentTarget.value)}
        />
        {photos.length > 0 && (
          <Text fz="sm">
            {photos.length} photo(s) ready: {photos.map((p) => p.name).join(', ')}
          </Text>
        )}
        <PhotoCapture
          owner={`prd:${o.poId}`}
          channel="prd"
          onUploaded={async (file) => {
            setPhotos((p) => [...p, { id: file.id, name: file.originalName }]);
            post.reset();
          }}
        />
        <ActionError error={post.error} />
        <Button size="md" loading={post.busy} disabled={!form.milestoneCode} onClick={() => void save()}>
          {post.error ? 'Retry update' : 'Post update'}
        </Button>
      </Stack>
    </Card>
  );
}
