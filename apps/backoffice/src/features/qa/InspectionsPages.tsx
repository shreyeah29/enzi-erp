import { Alert, Badge, Button, Code, Select, Stack, Table, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  formatDate,
  formatDateTime,
  formatNumber,
  FormDrawer,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type Inspection, type InspectionDetail, type InspectionResult, useQaApi } from './api.js';

export function ResultBadge({ result }: { result: InspectionResult }) {
  const color = result === 'pass' ? 'green' : result === 'fail' ? 'red' : 'gray';
  return (
    <Badge size="sm" radius="sm" variant="filled" color={color}>
      {humanize(result)}
    </Badge>
  );
}

/** Inspection log (spec §4.5, UI-10). */
export function InspectionsPage() {
  const api = useQaApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const filter = { status: status ?? undefined, result: result ?? undefined, type: type ?? undefined };
  const q = useQuery({ queryKey: ['qa', 'inspections', filter], queryFn: () => api.inspections(filter) });

  const columns: Column<Inspection>[] = [
    {
      key: 'inspectionNo',
      header: 'Inspection',
      render: (r) => <Code>{r.inspectionNo}</Code>,
      accessor: (r) => r.inspectionNo,
    },
    {
      key: 'inspectionType',
      header: 'Type',
      render: (r) => humanize(r.inspectionType),
      accessor: (r) => r.inspectionType,
    },
    { key: 'inspectorName', header: 'Inspector', accessor: (r) => r.inspectorName ?? '' },
    {
      key: 'scheduledOn',
      header: 'Scheduled',
      render: (r) => formatDate(r.scheduledOn),
      accessor: (r) => r.scheduledOn,
    },
    { key: 'lotQty', header: 'Lot', align: 'right', render: (r) => formatNumber(r.lotQty) },
    { key: 'sampleSize', header: 'Sample', align: 'right' },
    {
      key: 'defects',
      header: 'Crit / Maj / Min',
      align: 'right',
      accessor: (r) => `${r.criticalCount} / ${r.majorCount} / ${r.minorCount}`,
    },
    { key: 'result', header: 'Result', render: (r) => <ResultBadge result={r.result} /> },
    {
      key: 'disposition',
      header: 'Disposition',
      render: (r) => humanize(r.disposition ?? ''),
      accessor: (r) => r.disposition ?? '',
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <StatusBadge
          status={r.releasedAt ? 'approved' : r.status}
          label={r.releasedAt ? 'Released' : undefined}
        />
      ),
      accessor: (r) => (r.releasedAt ? 'released' : r.status),
    },
  ];

  return (
    <ListPage
      title="Inspections"
      description="Material, inline, final and receipt inspections against AQL sampling plans."
      label="Inspections"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/quality/inspections/$id', params: { id: r.id } })}
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={['planned', 'in_progress', 'submitted', 'closed', 'cancelled'].map((s) => ({
              value: s,
              label: humanize(s),
            }))}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Result"
            placeholder="Any"
            clearable
            data={['pending', 'pass', 'fail'].map((s) => ({ value: s, label: humanize(s) }))}
            value={result}
            onChange={setResult}
          />
          <Select
            size="xs"
            label="Type"
            placeholder="Any"
            clearable
            data={['material', 'inline', 'final', 'receipt', 're_inspection'].map((s) => ({
              value: s,
              label: humanize(s),
            }))}
            value={type}
            onChange={setType}
          />
        </>
      }
    />
  );
}

export function InspectionDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useQaApi();
  const q = useQuery({ queryKey: ['qa', 'inspection', id], queryFn: () => api.inspection(id) });
  return <QueryState query={q}>{(i) => <InspectionView i={i} />}</QueryState>;
}

type Act = 'dispose' | 'override' | 'reinspect' | 'cancel' | null;

/**
 * Inspection result (read-only in the Back Office: inspectors record it in ENZI Field) with the QC Manager's
 * decisions: release a passed lot, dispose of a failed lot, override, re-inspect after rework.
 */
function InspectionView({ i }: { i: InspectionDetail }) {
  const api = useQaApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [act, setAct] = useState<Act>(null);
  const d = i.disposition;
  const submitted = i.status === 'submitted' && !i.releasedAt;
  const openDisposition = !d || d.status === 'rejected';
  const specialUseApproved = d?.outcome === 'special_use' && d.status === 'approved';
  const canRelease = can('qa.release') && submitted && (i.result === 'pass' || specialUseApproved);
  const canDispose = can('qa.disposition.decide') && submitted && i.result === 'fail' && openDisposition;
  const canOverride = can('qa.inspection.override') && submitted && openDisposition;
  const canReinspect =
    can('qa.inspection.reinspect') &&
    i.result === 'fail' &&
    d?.outcome === 'rework' &&
    !i.reInspections.some((r) => r.status !== 'cancelled');
  const canCancel = can('qa.inspection.assign') && i.allowedActions.includes('cancel');
  const released = i.lots.reduce((s, l) => s + l.releasedQty, 0);

  const release = useAction(() => api.release(i.id), {
    success: `${i.inspectionNo} released.`,
    invalidate: [['qa']],
  });
  const done = async (msg: string) => {
    notifySuccess(msg);
    await invalidate(['qa']);
  };

  return (
    <Stack>
      <PageHeader
        title={`Inspection ${i.inspectionNo}`}
        description={`${humanize(i.inspectionType)} · ${i.inspectorName ?? ''}`}
        actions={
          <>
            <StatusBadge status={i.status} />
            <ResultBadge result={i.result} />
            {canRelease && (
              <Button
                size="xs"
                loading={release.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Release ${i.inspectionNo}?`,
                      message: `${formatNumber(i.lotQty)} unit(s) become available to ship.`,
                      confirmLabel: 'Release',
                    })
                  )
                    release.mutate(undefined);
                }}
              >
                Release
              </Button>
            )}
            {canDispose && (
              <Button size="xs" color="orange" onClick={() => setAct('dispose')}>
                Dispose
              </Button>
            )}
            {canOverride && (
              <Button size="xs" variant="light" onClick={() => setAct('override')}>
                Override result
              </Button>
            )}
            {canReinspect && (
              <Button size="xs" variant="light" onClick={() => setAct('reinspect')}>
                Re-inspect
              </Button>
            )}
            {canCancel && (
              <Button size="xs" color="red" variant="light" onClick={() => setAct('cancel')}>
                Cancel
              </Button>
            )}
            <BackButton to="/quality/inspections" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Lot quantity', formatNumber(i.lotQty)],
          ['Sample (code letter)', `${i.sampleSize} (${i.codeLetter})`],
          ['Sample inspected', formatNumber(i.sampleInspected)],
          ['Scheduled', formatDate(i.scheduledOn)],
          ['Critical', `${i.criticalCount} (accept ≤ ${i.acceptCritical})`],
          ['Major', `${i.majorCount} (accept ≤ ${i.acceptMajor}, reject ≥ ${i.rejectMajor})`],
          ['Minor', `${i.minorCount} (accept ≤ ${i.acceptMinor}, reject ≥ ${i.rejectMinor})`],
          ['Measurement defects', formatNumber(i.measurementDefects)],
          ['Performed', formatDateTime(i.performedAt)],
          ['Computed result', humanize(i.computedResult)],
          ['Released', i.releasedAt ? `${formatNumber(released)} on ${formatDateTime(i.releasedAt)}` : null],
          ['Production site', i.actualProductionSite],
        ]}
      />
      {i.failedClasses.length > 0 && (
        <Alert color="red" title="Failed">
          Failed on: {i.failedClasses.map(humanize).join(', ')}
        </Alert>
      )}
      {i.resultOverriddenAt && (
        <Alert color="yellow" title="Result overridden">
          {i.overrideReason} ({formatDateTime(i.resultOverriddenAt)})
        </Alert>
      )}
      {d && (
        <Section title="Disposition">
          <Text fz="sm">
            {humanize(d.outcome)} · <StatusBadge status={d.status} /> · {formatDateTime(d.decidedAt)}
          </Text>
          {d.note && <Text fz="sm">{d.note}</Text>}
          {d.approvalRequestId && d.status === 'pending_approval' && (
            <Link to="/approvals/$id" params={{ id: d.approvalRequestId }}>
              Open the approval request
            </Link>
          )}
        </Section>
      )}
      <Section title="Lots">
        <Table fz="sm" aria-label="Inspection lots" withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>PO line</Table.Th>
              <Table.Th style={{ textAlign: 'right' }}>Lot qty</Table.Th>
              <Table.Th style={{ textAlign: 'right' }}>Released</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {i.lots.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>
                  <Code>{l.poLineId.slice(0, 8)}</Code>
                </Table.Td>
                <Table.Td style={{ textAlign: 'right' }}>{formatNumber(l.lotQty)}</Table.Td>
                <Table.Td style={{ textAlign: 'right' }}>{formatNumber(l.releasedQty)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Section>
      <Section title="Defects">
        {i.defects.length === 0 ? (
          <Text fz="sm" c="dimmed">
            No defects recorded.
          </Text>
        ) : (
          <Table fz="sm" aria-label="Defects" withTableBorder>
            <Table.Tbody>
              {i.defects.map((x) => (
                <Table.Tr key={x.id}>
                  <Table.Td>
                    <Code>{x.defectCode}</Code> {x.defectName}
                  </Table.Td>
                  <Table.Td>{humanize(x.defectClass)}</Table.Td>
                  <Table.Td style={{ textAlign: 'right' }}>{x.qty}</Table.Td>
                  <Table.Td>{x.note}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {i.measurements.length > 0 && (
          <Text fz="xs" c="dimmed">
            {i.measurements.length} measurement value(s) recorded.
          </Text>
        )}
      </Section>
      {i.reInspections.length > 0 && (
        <Section title="Re-inspections">
          {i.reInspections.map((r) => (
            <Text key={r.id} fz="sm">
              <Link to="/quality/inspections/$id" params={{ id: r.id }}>
                {r.inspectionNo}
              </Link>{' '}
              · {humanize(r.status)} · {humanize(r.result)}
            </Text>
          ))}
        </Section>
      )}
      {i.notes && (
        <Text fz="sm" c="dimmed">
          Notes: {i.notes}
        </Text>
      )}

      <FormDrawer
        opened={act === 'dispose'}
        onClose={() => setAct(null)}
        title={`Dispose of ${i.inspectionNo}`}
        fields={[
          {
            name: 'outcome',
            label: 'Outcome',
            kind: 'select',
            required: true,
            options: [
              { value: 'send_back_to_supplier', label: 'Send back to supplier' },
              { value: 'rework', label: 'Rework (then re-inspect)' },
              ...(i.rootInspectionType === 'final'
                ? [{ value: 'special_use', label: 'Special use (needs approval)' }]
                : []),
            ],
          },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ outcome: '', note: '' }}
        submitLabel="Record disposition"
        onSubmit={async (v) => {
          await api.dispose(i.id, v as { outcome: 'rework'; note?: string });
          await done('Disposition recorded.');
        }}
      />
      <FormDrawer
        opened={act === 'override'}
        onClose={() => setAct(null)}
        title={`Override result of ${i.inspectionNo}`}
        intro={
          <Text fz="sm" c="dimmed">
            You cannot override your own inspection. The reason is kept in the audit log.
          </Text>
        }
        fields={[
          {
            name: 'result',
            label: 'New result',
            kind: 'select',
            required: true,
            options: (['pass', 'fail'] as const)
              .filter((r) => r !== i.result)
              .map((r) => ({ value: r, label: humanize(r) })),
          },
          { name: 'reason', label: 'Reason', kind: 'textarea', required: true },
        ]}
        initialValues={{ result: i.result === 'pass' ? 'fail' : 'pass', reason: '' }}
        submitLabel="Override"
        onSubmit={async (v) => {
          await api.override(i.id, { result: v.result as 'pass' | 'fail', reason: String(v.reason) });
          await done('Result overridden.');
        }}
      />
      <FormDrawer
        opened={act === 'reinspect'}
        onClose={() => setAct(null)}
        title={`Re-inspect ${i.inspectionNo}`}
        fields={[
          { name: 'scheduledOn', label: 'Scheduled on', kind: 'date' },
          { name: 'notes', label: 'Notes', kind: 'textarea' },
        ]}
        initialValues={{ scheduledOn: '', notes: '' }}
        submitLabel="Create re-inspection"
        onSubmit={async (v) => {
          await api.reInspect(i.id, v);
          await done('Re-inspection created.');
        }}
      />
      <FormDrawer
        opened={act === 'cancel'}
        onClose={() => setAct(null)}
        title={`Cancel ${i.inspectionNo}`}
        fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
        initialValues={{ reason: '' }}
        submitLabel="Cancel inspection"
        onSubmit={async (v) => {
          await api.cancel(i.id, String(v.reason));
          await done('Inspection cancelled.');
        }}
      />
    </Stack>
  );
}
