import { Alert, Button, Group, PasswordInput, Select, Stack, Text, Textarea } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { isApiError } from '../../api/client.js';
import type { Sale } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, PageTitle, rupees, ScanInput, StatusBadge } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

const PIN_MESSAGES: Record<string, string> = {
  PIN_INVALID: 'The manager PIN is not correct.',
  PIN_LOCKED: 'The manager PIN is locked after 5 wrong attempts.',
  WF_NOT_APPROVER: 'This person cannot approve voids at this store. A Store Manager must decide.',
  WF_MAKER_CHECKER: 'The person who asked for the void cannot decide it.',
  PIN_STORE_NOT_ALLOWED: 'This person has no role at this store.',
};

/**
 * Void a sale (spec §10.5 "completed → voided: same session + manager approval", §10.4 Admin "Approve void"). The
 * cashier finds the receipt and asks for the void with a reason; the Store Manager then decides it right here on
 * the till with their own PIN. Voids are possible only while the sale's session is open; later corrections go
 * through a return.
 */
export function VoidsPage() {
  const api = useApi();
  const device = useEnrolledDevice();
  const [sale, setSale] = useState<Sale | null>(null);
  const [notFound, setNotFound] = useState<string | null>(null);
  const find = useIdempotentAction(async (_k: string, receipt: string) =>
    api.pos.lookup({ receipt, locationId: device.locationId }),
  );

  const onScan = async (code: string) => {
    setNotFound(null);
    try {
      const rows = await find.run(code);
      const hit = rows[0];
      if (!hit) {
        setSale(null);
        setNotFound(code);
      } else setSale(await api.pos.sale(hit.id));
    } catch {
      // shown inline
    }
  };

  return (
    <>
      <PageTitle title="Void a sale" />
      <Stack>
        <ScanInput label="Scan or enter the receipt number" onScan={onScan} busy={find.busy} button="Find" />
        <ActionError error={find.error} />
        {notFound && <Alert color="yellow">No sale with receipt {notFound} at this store.</Alert>}
        {sale && <VoidSale key={sale.id} sale={sale} onChange={setSale} />}
      </Stack>
    </>
  );
}

function VoidSale({ sale, onChange }: { sale: Sale; onChange: (s: Sale) => void }) {
  const api = useApi();
  const [reason, setReason] = useState('');
  const request = useIdempotentAction((_k: string) => api.pos.requestVoid(sale.id, reason.trim()));
  const pending = sale.status === 'completed' && !!sale.voidApprovalId;

  return (
    <Stack>
      <Group>
        <Text fw={700}>
          Sale {sale.saleNo}
          {sale.invoiceNo ? ` · Invoice ${sale.invoiceNo}` : ''}
        </Text>
        <StatusBadge status={sale.status} />
        <Text>{rupees(sale.netAmount)}</Text>
      </Group>
      {sale.status === 'voided' && <Alert color="green">This sale is voided and its effects reversed.</Alert>}
      {sale.status === 'completed' && !sale.voidApprovalId && (
        <>
          <Textarea
            label="Reason for the void"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            minRows={2}
            autosize
          />
          <ActionError error={request.error} />
          <Button
            w="fit-content"
            color="red"
            disabled={reason.trim().length < 3}
            loading={request.busy}
            onClick={async () => {
              try {
                onChange(await request.run());
              } catch {
                // shown inline
              }
            }}
          >
            Ask for the void
          </Button>
        </>
      )}
      {pending && <ManagerDecision sale={sale} onChange={onChange} />}
    </Stack>
  );
}

/** The Store Manager picks themselves, enters their PIN and approves or rejects the void on this till. */
function ManagerDecision({ sale, onChange }: { sale: Sale; onChange: (s: Sale) => void }) {
  const api = useApi();
  const staff = useQuery({
    queryKey: ['auth', 'pin-staff'],
    queryFn: () => api.auth.pinStaff(),
    retry: false,
  });
  const [manager, setManager] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [comment, setComment] = useState('');
  const decide = useIdempotentAction((_k: string, decision: 'approve' | 'reject') =>
    api.pos.decideVoid(sale.id, {
      managerUserId: manager!,
      pin,
      decision,
      ...(comment.trim() ? { comment: comment.trim() } : {}),
    }),
  );
  const run = async (decision: 'approve' | 'reject') => {
    try {
      const r = await decide.run(decision);
      setPin('');
      notifySuccess(
        r.approvalStatus === 'approved' ? `Sale ${r.saleNo} is voided.` : `Void of ${r.saleNo} rejected.`,
        r.approvalStatus === 'approved' ? 'Void approved' : 'Void rejected',
      );
      onChange(await api.pos.sale(sale.id));
    } catch {
      setPin('');
      // A retry with another PIN or decision is a new request, so it needs a new Idempotency-Key.
      decide.reset();
    }
  };
  const err = decide.error;
  return (
    <Stack>
      <Alert color="yellow" title="Waiting for the Store Manager">
        Reason: {sale.voidReason ?? '—'}. The Store Manager approves or rejects with their own PIN.
      </Alert>
      <Select
        label="Store Manager"
        placeholder="Pick the manager"
        data={(staff.data ?? []).map((s) => ({ value: s.userId, label: s.displayName }))}
        value={manager}
        onChange={setManager}
        searchable
      />
      <PasswordInput
        label="Manager PIN"
        inputMode="numeric"
        autoComplete="off"
        value={pin}
        onChange={(e) => setPin(e.currentTarget.value.replace(/\D/g, '').slice(0, 6))}
      />
      <Textarea
        label="Comment (required to reject)"
        value={comment}
        onChange={(e) => setComment(e.currentTarget.value)}
      />
      {err !== null && isApiError(err) && PIN_MESSAGES[err.code] ? (
        <Alert color="red" role="alert">
          {PIN_MESSAGES[err.code]}
        </Alert>
      ) : (
        <ActionError error={err} />
      )}
      <Group>
        <Button
          color="red"
          disabled={!manager || pin.length !== 6}
          loading={decide.busy}
          onClick={() => void run('approve')}
        >
          Approve void
        </Button>
        <Button
          variant="light"
          disabled={!manager || pin.length !== 6 || !comment.trim()}
          loading={decide.busy}
          onClick={() => void run('reject')}
        >
          Reject
        </Button>
      </Group>
    </Stack>
  );
}
