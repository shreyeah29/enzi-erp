import {
  ActionIcon,
  Alert,
  Button,
  Group,
  NumberInput,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Text,
  Textarea,
} from '@mantine/core';
import { IconTrash } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { AdjustmentLineIn, AdjustmentRequest, ReasonCode } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, fmtDate, PageTitle, QueryState, ScanInput, StatusBadge } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';
import { useReasonCodes } from '../session/SessionPage.js';

/** Seeded `adjustment` reasons (migration 0003), used when the reason list cannot be read. */
const FALLBACK_REASONS: ReasonCode[] = [
  { code: 'DAMAGED', description: 'Damaged goods', requiresNote: true },
  { code: 'LOST', description: 'Lost or stolen', requiresNote: true },
  { code: 'FOUND', description: 'Found stock', requiresNote: false },
  { code: 'SAMPLE', description: 'Used as sample', requiresNote: true },
];

/**
 * Stock adjustment requests from the store (spec §10.4 Store ops, §6.12, AC-24). The store only requests: scan the
 * items, give a signed quantity per line (− for a loss, + for found stock), a reason and a note. Head office approves,
 * and the approval posts the adjustment.
 */
export function AdjustmentsPage() {
  const api = useApi();
  const qc = useQueryClient();
  const device = useEnrolledDevice();
  const reasons = useReasonCodes('adjustment', FALLBACK_REASONS);
  const [reason, setReason] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<AdjustmentLineIn[]>([]);
  const list = useQuery({
    queryKey: ['inv', 'adjustment-requests', device.locationId],
    queryFn: () => api.inv.adjustmentRequests(device.locationId),
  });
  const submit = useIdempotentAction((key: string) =>
    api.inv.requestAdjustment(
      {
        locationId: device.locationId,
        reasonCode: reason!,
        ...(note.trim() ? { note: note.trim() } : {}),
        lines,
      },
      key,
    ),
  );
  const needsNote = reasons.find((r) => r.code === reason)?.requiresNote ?? false;
  const invalid = !reason || !lines.length || lines.some((l) => !l.qtyDelta) || (needsNote && !note.trim());

  const onScan = (barcode: string) => {
    submit.reset();
    setLines((ls) => {
      const i = ls.findIndex((l) => l.barcode === barcode);
      if (i >= 0) return ls.map((l, j) => (j === i ? { ...l, qtyDelta: l.qtyDelta - 1 } : l));
      return [...ls, { barcode, qtyDelta: -1, stockStatus: 'available' }];
    });
  };
  const update = (i: number, patch: Partial<AdjustmentLineIn>) => {
    submit.reset();
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };

  return (
    <>
      <PageTitle title="Adjustment request" />
      <Stack>
        <Alert color="blue" variant="light">
          Head office approves every adjustment; stock changes only after approval.
        </Alert>
        <ScanInput label="Scan an item" onScan={onScan} autoFocus button="Add" />
        {lines.length > 0 && (
          <Table withTableBorder aria-label="Adjustment lines">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Barcode</Table.Th>
                <Table.Th>Stock</Table.Th>
                <Table.Th>Change</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {lines.map((l, i) => (
                <Table.Tr key={l.barcode}>
                  <Table.Td>{l.barcode}</Table.Td>
                  <Table.Td>
                    <SegmentedControl
                      size="xs"
                      value={l.stockStatus}
                      onChange={(v) => update(i, { stockStatus: v as AdjustmentLineIn['stockStatus'] })}
                      data={[
                        { value: 'available', label: 'Available' },
                        { value: 'damaged', label: 'Damaged' },
                      ]}
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      aria-label={`Change for ${l.barcode}`}
                      value={l.qtyDelta}
                      allowDecimal={false}
                      onChange={(v) => update(i, { qtyDelta: Number(v) || 0 })}
                      w={110}
                    />
                  </Table.Td>
                  <Table.Td>
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={`Remove ${l.barcode}`}
                      onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                    >
                      <IconTrash />
                    </ActionIcon>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <Select
          label="Reason"
          placeholder="Pick a reason"
          data={reasons.map((r) => ({ value: r.code, label: r.description }))}
          value={reason}
          onChange={setReason}
        />
        <Textarea
          label={needsNote ? 'Note (required for this reason)' : 'Note'}
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
          autosize
          minRows={2}
        />
        <ActionError error={submit.error} />
        <Button
          w="fit-content"
          disabled={invalid}
          loading={submit.busy}
          onClick={async () => {
            try {
              const r = await submit.run();
              notifySuccess(`${r.adjustmentNo} sent to head office for approval.`, 'Adjustment requested');
              setLines([]);
              setNote('');
              setReason(null);
              void qc.invalidateQueries({ queryKey: ['inv', 'adjustment-requests'] });
            } catch {
              // shown inline
            }
          }}
        >
          Send for approval
        </Button>

        <Text fw={700} mt="md">
          Recent requests
        </Text>
        <QueryState q={list}>
          {(rows: AdjustmentRequest[]) =>
            rows.length === 0 ? (
              <Text c="dimmed">No adjustment requests at this store yet.</Text>
            ) : (
              <Table striped aria-label="Adjustment requests">
                <Table.Tbody>
                  {rows.map((a) => (
                    <Table.Tr key={a.id}>
                      <Table.Td>{a.adjustmentNo}</Table.Td>
                      <Table.Td>{fmtDate(a.createdAt)}</Table.Td>
                      <Table.Td>{a.note}</Table.Td>
                      <Table.Td>
                        <Group justify="flex-end">
                          <StatusBadge status={a.status} />
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )
          }
        </QueryState>
      </Stack>
    </>
  );
}
