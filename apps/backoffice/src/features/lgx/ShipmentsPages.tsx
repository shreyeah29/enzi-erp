import { Alert, Badge, Button, Code, Group, Select, Stack, Switch, Table, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  FormDrawer,
  humanize,
  InfoGrid,
  isoToday,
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
import {
  CHARGE_TYPES,
  type CostCharge,
  type Shipment,
  type ShipmentDetail,
  type ShipmentLine,
  SHIPMENT_STATUSES,
  useLgxApi,
} from './api.js';

const CLEARED: string[] = ['customs_cleared', 'received', 'costed', 'closed', 'cancelled'];

/** Shipments register (spec UI-11). */
export function ShipmentsPage() {
  const api = useLgxApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const [late, setLate] = useState(false);
  const filter = { status: status ?? undefined, late: late || undefined };
  const q = useQuery({ queryKey: ['lgx', 'shipments', filter], queryFn: () => api.shipments(filter) });

  const columns: Column<Shipment>[] = [
    {
      key: 'shipmentNo',
      header: 'Shipment',
      render: (r) => (
        <Group gap={4} wrap="nowrap">
          <Code>{r.shipmentNo}</Code>
          {r.isUrgent && (
            <Badge size="xs" color="red" variant="light">
              Urgent
            </Badge>
          )}
        </Group>
      ),
      accessor: (r) => r.shipmentNo,
    },
    { key: 'mode', header: 'Mode', render: (r) => humanize(r.mode), accessor: (r) => r.mode },
    {
      key: 'route',
      header: 'Route',
      accessor: (r) => `${r.originPort ?? r.originCountry ?? '?'} → ${r.destinationPort ?? '?'}`,
    },
    { key: 'blAwbNo', header: 'BL / AWB', accessor: (r) => r.blAwbNo ?? '' },
    { key: 'etd', header: 'ETD', render: (r) => formatDate(r.etd), accessor: (r) => r.etd },
    { key: 'eta', header: 'ETA', render: (r) => formatDate(r.eta), accessor: (r) => r.eta },
    { key: 'totalQty', header: 'Units', align: 'right', accessor: (r) => r.totalQty ?? 0 },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <Group gap={4} wrap="nowrap">
          <StatusBadge status={r.status} />
          {r.lateFlaggedAt && (
            <Badge size="xs" color="orange" variant="light">
              Late
            </Badge>
          )}
        </Group>
      ),
      accessor: (r) => r.status,
    },
  ];

  return (
    <ListPage
      title="Shipments"
      description="Inbound shipments from factory to warehouse: documents, customs and landed cost."
      label="Shipments"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/logistics/shipments/$id', params: { id: r.id } })}
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={SHIPMENT_STATUSES.map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
          <Switch
            size="xs"
            label="Late only"
            checked={late}
            onChange={(e) => setLate(e.currentTarget.checked)}
          />
        </>
      }
    />
  );
}

/** Landed cost worklist: received shipments wait for finalisation (spec UI-23). */
export function LandedCostPage() {
  const api = useLgxApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>('received');
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['lgx', 'shipments', filter], queryFn: () => api.shipments(filter) });
  const columns: Column<Shipment>[] = [
    { key: 'shipmentNo', header: 'Shipment', render: (r) => <Code>{r.shipmentNo}</Code> },
    { key: 'mode', header: 'Mode', render: (r) => humanize(r.mode), accessor: (r) => r.mode },
    { key: 'ata', header: 'Arrived', render: (r) => formatDate(r.ata), accessor: (r) => r.ata },
    { key: 'totalQty', header: 'Units', align: 'right', accessor: (r) => r.totalQty ?? 0 },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Landed cost"
      description="Received shipments wait here until their charges are complete and landed cost is finalised."
      label="Landed cost shipments"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/logistics/shipments/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={['customs_cleared', 'received', 'costed', 'closed'].map((s) => ({
            value: s,
            label: humanize(s),
          }))}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

type Drawer = 'book' | 'depart' | 'arrive' | 'cancel' | 'customs' | 'charge' | 'discrepancy' | null;

export function ShipmentDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useLgxApi();
  const q = useQuery({ queryKey: ['lgx', 'shipment', id], queryFn: () => api.shipment(id) });
  return <QueryState query={q}>{(s) => <ShipmentView s={s} />}</QueryState>;
}

function ShipmentView({ s }: { s: ShipmentDetail }) {
  const api = useLgxApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [drawer, setDrawer] = useState<Drawer>(null);
  const allowed = new Set(s.allowedActions);
  const manage = can('lgx.shipment.manage');
  const refresh = () => invalidate(['lgx']);

  const clear = useAction(() => api.clearCustoms(s.id), {
    success: `${s.shipmentNo} cleared customs.`,
    invalidate: [['lgx']],
  });

  const lineColumns: Column<ShipmentLine>[] = [
    { key: 'lineNo', header: '#', align: 'right' },
    { key: 'poNo', header: 'PO', render: (l) => <Code>{l.poNo}</Code>, accessor: (l) => l.poNo },
    { key: 'skuCode', header: 'SKU' },
    { key: 'qtyShipped', header: 'Shipped', align: 'right', render: (l) => formatNumber(l.qtyShipped) },
    { key: 'cartons', header: 'Cartons', align: 'right', render: (l) => formatNumber(l.cartons) },
    {
      key: 'grossWeightKg',
      header: 'Gross kg',
      align: 'right',
      render: (l) => formatNumber(l.grossWeightKg),
    },
    {
      key: 'fobValue',
      header: 'FOB value',
      align: 'right',
      render: (l) => formatMoney(l.fobValue, l.fobCurrency),
      accessor: (l) => Number(l.fobValue),
    },
    { key: 'qtyReceived', header: 'Received', align: 'right', render: (l) => formatNumber(l.qtyReceived) },
    { key: 'qtyDamaged', header: 'Damaged', align: 'right', render: (l) => formatNumber(l.qtyDamaged) },
  ];

  const ce = s.customsEntry;
  const canEditCustoms = can('lgx.customs.manage') && !CLEARED.includes(s.status);

  return (
    <Stack>
      <PageHeader
        title={`Shipment ${s.shipmentNo}`}
        description={`${humanize(s.mode)} · ${s.originPort ?? s.originCountry ?? '?'} → ${s.destinationPort ?? '?'}`}
        actions={
          <>
            <StatusBadge status={s.status} />
            {manage && allowed.has('book') && (
              <Button size="xs" onClick={() => setDrawer('book')}>
                Book
              </Button>
            )}
            {manage && allowed.has('depart') && (
              <Button size="xs" onClick={() => setDrawer('depart')}>
                Record departure
              </Button>
            )}
            {manage && allowed.has('arrive') && (
              <Button size="xs" onClick={() => setDrawer('arrive')}>
                Record arrival
              </Button>
            )}
            {can('lgx.customs.clear') && allowed.has('clear') && (
              <Button
                size="xs"
                loading={clear.isPending}
                disabled={!ce || s.missingDocuments.length > 0}
                title={
                  !ce
                    ? 'Enter the customs entry first'
                    : s.missingDocuments.length
                      ? 'All documents are needed for clearance'
                      : undefined
                }
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Clear ${s.shipmentNo} through customs?`,
                      message:
                        'Ownership passes from the buyer to the importer and stock moves from in-transit to the destination.',
                      confirmLabel: 'Clear customs',
                    })
                  )
                    clear.mutate(undefined);
                }}
              >
                Clear customs
              </Button>
            )}
            {manage && allowed.has('cancel') && (
              <Button size="xs" color="red" variant="light" onClick={() => setDrawer('cancel')}>
                Cancel shipment
              </Button>
            )}
            <BackButton to="/logistics/shipments" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['BL / AWB', s.blAwbNo],
          ['Booking ref', s.bookingRef],
          ['ETD / ATD', `${formatDate(s.etd) || '–'} / ${formatDate(s.atd) || '–'}`],
          ['ETA / ATA', `${formatDate(s.eta) || '–'} / ${formatDate(s.ata) || '–'}`],
          ['Units', formatNumber(s.totals.qtyShipped)],
          ['Cartons', formatNumber(s.totals.cartons)],
          ['Gross weight', `${formatNumber(s.totals.grossWeightKg)} kg`],
          ['Urgent', s.isUrgent ? 'Yes' : 'No'],
        ]}
      />
      <Section title="Lines">
        <DataGrid
          label="Shipment lines"
          rows={s.lines}
          columns={lineColumns}
          rowKey={(l) => l.id}
          searchable={false}
        />
      </Section>
      <Section title="Documents checklist">
        <Table fz="sm" aria-label="Documents checklist">
          <Table.Tbody>
            {s.documentChecklist.map((d) => {
              const docs = s.documents.filter((x) => x.docType === d.docType);
              return (
                <Table.Tr key={d.docType}>
                  <Table.Td>{humanize(d.docType)}</Table.Td>
                  <Table.Td>
                    <StatusBadge
                      status={d.present ? 'ok' : 'pending'}
                      label={d.present ? 'Received' : 'Missing'}
                    />
                  </Table.Td>
                  <Table.Td>{docs.map((x) => `${x.docNo} (${formatDate(x.docDate)})`).join(', ')}</Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
        {s.missingDocuments.length > 0 && (
          <Text fz="xs" c="dimmed">
            All seven documents are required before customs clearance. Documents are attached from the
            shipment workspace upload.
          </Text>
        )}
      </Section>
      <Section
        title="Customs entry"
        actions={
          canEditCustoms && (
            <Button size="xs" variant="light" onClick={() => setDrawer('customs')}>
              {ce ? 'Edit customs entry' : 'Enter customs entry'}
            </Button>
          )
        }
      >
        {ce ? (
          <InfoGrid
            items={[
              ['Bill of entry', `${ce.billOfEntryNo} · ${formatDate(ce.beDate)}`],
              ['Port', ce.portCode],
              ['Assessable value', formatMoney(ce.assessableValueInr)],
              ['BCD', formatMoney(ce.bcdAmount)],
              ['SWS', formatMoney(ce.swsAmount)],
              ['IGST', `${formatMoney(ce.igstAmount)}${ce.igstRecoverable ? ' (recoverable)' : ''}`],
              ['Other duty', formatMoney(ce.otherDutyAmount)],
              ['Cleared on', formatDate(ce.clearedOn)],
            ]}
          />
        ) : (
          <Text fz="sm" c="dimmed">
            No customs entry yet.
          </Text>
        )}
      </Section>
      <LandedCostSection s={s} onAddCharge={() => setDrawer('charge')} />
      <Section
        title="Tracking events"
        actions={
          can('lgx.discrepancy.manage') &&
          ['received', 'costed', 'customs_cleared'].includes(s.status) && (
            <Button size="xs" variant="light" onClick={() => setDrawer('discrepancy')}>
              Raise discrepancy
            </Button>
          )
        }
      >
        {s.events.length === 0 ? (
          <Text fz="sm" c="dimmed">
            No events yet.
          </Text>
        ) : (
          <Table fz="sm">
            <Table.Tbody>
              {s.events.map((e) => (
                <Table.Tr key={e.id}>
                  <Table.Td>{formatDateTime(e.eventAt)}</Table.Td>
                  <Table.Td>{humanize(e.eventCode)}</Table.Td>
                  <Table.Td>{e.locationText}</Table.Td>
                  <Table.Td>{e.note}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <Link to="/logistics/discrepancies">Discrepancies</Link>
      </Section>

      <FormDrawer
        opened={drawer === 'book'}
        onClose={() => setDrawer(null)}
        title={`Book ${s.shipmentNo}`}
        fields={[
          { name: 'bookingRef', label: 'Booking reference' },
          { name: 'etd', label: 'ETD', kind: 'date' },
          { name: 'eta', label: 'ETA', kind: 'date' },
        ]}
        initialValues={{ bookingRef: s.bookingRef ?? '', etd: s.etd ?? '', eta: s.eta ?? '' }}
        submitLabel="Book"
        onSubmit={async (v) => {
          await api.shipmentAction(s.id, 'book', v);
          notifySuccess(`${s.shipmentNo} booked.`);
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'depart'}
        onClose={() => setDrawer(null)}
        title={`Departure of ${s.shipmentNo}`}
        fields={[
          { name: 'atd', label: 'Actual departure', kind: 'date' },
          { name: 'blAwbNo', label: 'BL / AWB number' },
          { name: 'eta', label: 'ETA', kind: 'date' },
        ]}
        initialValues={{ atd: isoToday(), blAwbNo: s.blAwbNo ?? '', eta: s.eta ?? '' }}
        submitLabel="Record departure"
        onSubmit={async (v) => {
          await api.shipmentAction(s.id, 'depart', v);
          notifySuccess(`${s.shipmentNo} departed.`);
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'arrive'}
        onClose={() => setDrawer(null)}
        title={`Arrival of ${s.shipmentNo}`}
        fields={[{ name: 'ata', label: 'Actual arrival', kind: 'date' }]}
        initialValues={{ ata: isoToday() }}
        submitLabel="Record arrival"
        onSubmit={async (v) => {
          await api.shipmentAction(s.id, 'arrive', v);
          notifySuccess(`${s.shipmentNo} arrived.`);
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'cancel'}
        onClose={() => setDrawer(null)}
        title={`Cancel ${s.shipmentNo}`}
        fields={[{ name: 'note', label: 'Reason', kind: 'textarea', required: true }]}
        initialValues={{ note: '' }}
        submitLabel="Cancel shipment"
        onSubmit={async (v) => {
          await api.cancel(s.id, String(v.note));
          notifySuccess(`${s.shipmentNo} cancelled.`);
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'customs'}
        onClose={() => setDrawer(null)}
        title={`Customs entry for ${s.shipmentNo}`}
        fields={[
          { name: 'billOfEntryNo', label: 'Bill of entry no.', required: true },
          { name: 'beDate', label: 'BE date', kind: 'date', required: true },
          { name: 'portCode', label: 'Port code', required: true, uppercase: true },
          { name: 'assessableValueInr', label: 'Assessable value (INR)', required: true },
          { name: 'customsFxRate', label: 'Customs FX rate' },
          { name: 'bcdAmount', label: 'Basic customs duty' },
          { name: 'swsAmount', label: 'Social welfare surcharge' },
          { name: 'igstAmount', label: 'Import IGST' },
          { name: 'otherDutyAmount', label: 'Other duty' },
          { name: 'igstRecoverable', label: 'IGST is recoverable', kind: 'checkbox' },
          { name: 'dutyPaidOn', label: 'Duty paid on', kind: 'date' },
        ]}
        initialValues={{
          billOfEntryNo: ce?.billOfEntryNo ?? '',
          beDate: ce?.beDate ?? isoToday(),
          portCode: ce?.portCode ?? '',
          assessableValueInr: ce?.assessableValueInr ?? '',
          customsFxRate: ce?.customsFxRate ?? '',
          bcdAmount: ce?.bcdAmount ?? '0',
          swsAmount: ce?.swsAmount ?? '0',
          igstAmount: ce?.igstAmount ?? '0',
          otherDutyAmount: ce?.otherDutyAmount ?? '0',
          igstRecoverable: ce?.igstRecoverable ?? true,
          dutyPaidOn: ce?.dutyPaidOn ?? '',
        }}
        onSubmit={async (v) => {
          await api.upsertCustomsEntry(s.id, v);
          notifySuccess('Customs entry saved.');
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'charge'}
        onClose={() => setDrawer(null)}
        title={`Add charge to ${s.shipmentNo}`}
        fields={[
          {
            name: 'chargeType',
            label: 'Charge type',
            kind: 'select',
            required: true,
            options: CHARGE_TYPES.map((c) => ({ value: c, label: humanize(c) })),
          },
          { name: 'amount', label: 'Amount', required: true },
          { name: 'currency', label: 'Currency', required: true, uppercase: true },
          { name: 'chargeDate', label: 'Charge date', kind: 'date' },
          {
            name: 'allocationBasis',
            label: 'Allocation basis',
            kind: 'select',
            description: 'Defaults: freight by weight, others by value.',
            options: ['weight', 'value', 'qty'].map((b) => ({ value: b, label: humanize(b) })),
          },
          {
            name: 'status',
            label: 'Status',
            kind: 'select',
            required: true,
            options: ['estimated', 'actual', 'waived'].map((b) => ({ value: b, label: humanize(b) })),
          },
          {
            name: 'waiveNote',
            label: 'Why is this charge waived?',
            kind: 'textarea',
            required: true,
            hidden: (v) => v.status !== 'waived',
          },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{
          chargeType: 'freight',
          amount: '',
          currency: 'INR',
          chargeDate: isoToday(),
          allocationBasis: '',
          status: 'actual',
          waiveNote: '',
          note: '',
        }}
        submitLabel="Add charge"
        onSubmit={async (v) => {
          await api.addCharge(s.id, v);
          notifySuccess('Charge added.');
          await refresh();
        }}
      />
      <FormDrawer
        opened={drawer === 'discrepancy'}
        onClose={() => setDrawer(null)}
        title={`Raise discrepancy on ${s.shipmentNo}`}
        fields={[
          {
            name: 'shipmentLineId',
            label: 'Line',
            kind: 'select',
            required: true,
            options: s.lines.map((l) => ({ value: l.id, label: `${l.lineNo} · ${l.skuCode}` })),
          },
          {
            name: 'discrepancyType',
            label: 'Type',
            kind: 'select',
            required: true,
            options: ['short', 'damaged', 'excess'].map((t) => ({ value: t, label: humanize(t) })),
          },
          { name: 'qty', label: 'Quantity', kind: 'number', required: true, min: 1 },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ shipmentLineId: '', discrepancyType: 'short', qty: '', note: '' }}
        submitLabel="Raise"
        onSubmit={async (v) => {
          await api.createDiscrepancy(s.id, v);
          notifySuccess('Discrepancy raised.');
          await refresh();
        }}
      />
    </Stack>
  );
}

/** Charges, preview of the allocation and finalisation (spec UI-23). */
function LandedCostSection({ s, onAddCharge }: { s: ShipmentDetail; onAddCharge: () => void }) {
  const api = useLgxApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const [waiving, setWaiving] = useState<CostCharge | null>(null);
  const invalidate = useInvalidate();
  const q = useQuery({ queryKey: ['lgx', 'landed-cost', s.id], queryFn: () => api.landedCost(s.id) });
  const finalise = useAction(() => api.finalise(s.id), {
    success: `Landed cost of ${s.shipmentNo} finalised.`,
    invalidate: [['lgx']],
  });
  const canCharge = can('lgx.charge.manage') && s.status !== 'cancelled' && s.status !== 'closed';

  return (
    <Section
      title="Charges and landed cost"
      actions={
        <>
          {canCharge && (
            <Button size="xs" variant="light" onClick={onAddCharge}>
              Add charge
            </Button>
          )}
          {can('lgx.landed_cost.finalise') && s.allowedActions.includes('finalise') && q.data && (
            <Button
              size="xs"
              loading={finalise.isPending}
              disabled={q.data.blockers.estimated > 0 || q.data.blockers.missing.length > 0}
              onClick={async () => {
                if (
                  await confirm({
                    title: `Finalise landed cost of ${s.shipmentNo}?`,
                    message:
                      'Charges are allocated to the received units and posted. Later charges post as adjustments.',
                    confirmLabel: 'Finalise',
                  })
                )
                  finalise.mutate(undefined);
              }}
            >
              Finalise landed cost
            </Button>
          )}
        </>
      }
    >
      <QueryState query={q}>
        {(lc) => (
          <Stack gap="xs">
            {(lc.blockers.estimated > 0 || lc.blockers.missing.length > 0) && (
              <Alert color="yellow" title="Not ready to finalise">
                {lc.blockers.estimated > 0 && (
                  <div>{lc.blockers.estimated} charge(s) are still estimates.</div>
                )}
                {lc.blockers.missing.length > 0 && (
                  <div>Missing charges: {lc.blockers.missing.map(humanize).join(', ')} (enter or waive).</div>
                )}
              </Alert>
            )}
            <DataGrid<CostCharge>
              label="Charges"
              rows={lc.charges}
              rowKey={(c) => c.id}
              searchable={false}
              emptyText="No charges yet."
              columns={[
                {
                  key: 'chargeType',
                  header: 'Charge',
                  render: (c) => humanize(c.chargeType),
                  accessor: (c) => c.chargeType,
                },
                {
                  key: 'amount',
                  header: 'Amount',
                  align: 'right',
                  render: (c) => formatMoney(c.amount, c.currency),
                  accessor: (c) => Number(c.amount),
                },
                {
                  key: 'allocationBasis',
                  header: 'Basis',
                  render: (c) => humanize(c.allocationBasis),
                },
                {
                  key: 'isRecoverableTax',
                  header: 'Recoverable tax',
                  render: (c) => (c.isRecoverableTax ? 'Yes' : ''),
                },
                { key: 'source', header: 'Source', render: (c) => humanize(c.source) },
                { key: 'status', header: 'Status', render: (c) => <StatusBadge status={c.status} /> },
              ]}
              rowActions={(c) =>
                can('lgx.charge.waive') &&
                c.status !== 'waived' &&
                !c.postedAt && (
                  <Button size="compact-xs" variant="subtle" onClick={() => setWaiving(c)}>
                    Waive
                  </Button>
                )
              }
            />
            {lc.previewError && (
              <Alert color="orange" title={`Preview not available (${lc.previewError.code})`}>
                {lc.previewError.message}
              </Alert>
            )}
            {lc.preview && (
              <>
                <Text fz="sm" fw={600}>
                  Preview: {formatMoney(lc.preview.total, lc.preview.currency)} allocated
                </Text>
                <Table fz="sm" aria-label="Landed cost preview" withTableBorder>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Line</Table.Th>
                      <Table.Th style={{ textAlign: 'right' }}>Qty</Table.Th>
                      <Table.Th style={{ textAlign: 'right' }}>Landed cost</Table.Th>
                      <Table.Th style={{ textAlign: 'right' }}>Unit cost before</Table.Th>
                      <Table.Th style={{ textAlign: 'right' }}>Unit cost after</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {lc.preview.lines.map((l) => {
                      const line = s.lines.find((x) => x.id === l.shipmentLineId);
                      return (
                        <Table.Tr key={l.shipmentLineId}>
                          <Table.Td>{line ? `${line.lineNo} · ${line.skuCode}` : l.shipmentLineId}</Table.Td>
                          <Table.Td style={{ textAlign: 'right' }}>{formatNumber(l.qtyShipped)}</Table.Td>
                          <Table.Td style={{ textAlign: 'right' }}>
                            {formatMoney(l.landedCost, lc.preview!.currency)}
                          </Table.Td>
                          <Table.Td style={{ textAlign: 'right' }}>
                            {formatNumber(l.unitCostBefore, 4)}
                          </Table.Td>
                          <Table.Td style={{ textAlign: 'right' }}>
                            {formatNumber(l.unitCostAfter, 4)}
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </>
            )}
            {lc.allocations.length > 0 && (
              <Text fz="xs" c="dimmed">
                {lc.allocations.length} allocation row(s) posted.
              </Text>
            )}
          </Stack>
        )}
      </QueryState>
      <FormDrawer
        opened={waiving !== null}
        onClose={() => setWaiving(null)}
        title={`Waive ${humanize(waiving?.chargeType)}`}
        fields={[{ name: 'note', label: 'Why is this charge waived?', kind: 'textarea', required: true }]}
        initialValues={{ note: '' }}
        submitLabel="Waive charge"
        onSubmit={async (v) => {
          await api.waiveCharge(waiving!.id, String(v.note));
          notifySuccess('Charge waived.');
          await invalidate(['lgx']);
        }}
      />
    </Section>
  );
}
