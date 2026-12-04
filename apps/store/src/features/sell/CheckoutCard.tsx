import { Alert, Button, Card, Group, Stack, Text } from '@mantine/core';
import type { Sale } from '../../api/types.js';
import { ActionError, isZero, rupees } from '../../components/ui.js';

/** Totals (incl. tax) and COMPLETE (spec §12.4). COMPLETE is disabled while offline (AC-28). */
export function CheckoutCard({
  sale,
  completion,
  label = 'Complete',
}: {
  sale: Sale;
  completion: {
    complete: () => Promise<void>;
    busy: boolean;
    error: unknown;
    waiting: boolean;
    pending: boolean;
  };
  label?: string;
}) {
  const items = sale.lines.filter((l) => l.qty > 0).reduce((s, l) => s + l.qty, 0);
  const returned = sale.lines.filter((l) => l.qty < 0).reduce((s, l) => s - l.qty, 0);
  const pendingTerminal = sale.payments.some(
    (p) => p.status === 'pending' && (p.tenderType === 'card' || p.tenderType === 'upi'),
  );
  const approvedTerminal = sale.payments.some(
    (p) => p.status === 'approved' && (p.tenderType === 'card' || p.tenderType === 'upi'),
  );
  const ready = sale.lines.length > 0 && isZero(sale.amountDue) && !pendingTerminal;

  return (
    <Card withBorder padding="sm">
      <Stack gap={4}>
        <Group justify="space-between">
          <Text>Items {items}</Text>
          <Text>Subtotal {rupees(sale.grossAmount)}</Text>
        </Group>
        {returned > 0 && (
          <Group justify="space-between">
            <Text>Returned {returned}</Text>
            <Text>Return credit {rupees(sale.returnCreditAmount)}</Text>
          </Group>
        )}
        <Group justify="space-between">
          <Text fz="sm" c="dimmed">
            incl. GST
          </Text>
          <Text fz="sm" c="dimmed">
            {rupees(sale.taxAmount)}
          </Text>
        </Group>
        {!isZero(sale.roundingAmount) && (
          <Group justify="space-between">
            <Text fz="sm" c="dimmed">
              Rounding
            </Text>
            <Text fz="sm" c="dimmed">
              {rupees(sale.roundingAmount)}
            </Text>
          </Group>
        )}
        {sale.isMemberPriced && (
          <Text fz="sm" c="green.8">
            Member price applied ✔
          </Text>
        )}
        <Group justify="space-between">
          <Text fw={700} fz="lg">
            TOTAL
          </Text>
          <Text fw={700} fz="lg">
            {rupees(sale.payableAmount)}
          </Text>
        </Group>
        {!isZero(sale.refundAmount) && (
          <Group justify="space-between">
            <Text fw={600}>Refund to store credit</Text>
            <Text fw={600}>{rupees(sale.refundAmount)}</Text>
          </Group>
        )}
        <Group justify="space-between">
          <Text>Amount due</Text>
          <Text fw={600}>{rupees(sale.amountDue)}</Text>
        </Group>
        {completion.waiting && (
          <Alert color="red" role="status">
            Waiting for connection, sale not completed.
          </Alert>
        )}
        {!completion.waiting && completion.pending && (
          <Alert color="yellow" role="status">
            The last attempt did not get an answer. Press {label} again: it is sent with the same key, so the
            sale is completed only once.
          </Alert>
        )}
        {approvedTerminal && (completion.pending || !!completion.error) && (
          <Alert color="orange" title="Pending card payment">
            Retry {label}, or void the card payment at the terminal and remove it.
          </Alert>
        )}
        {pendingTerminal && (
          <Text fz="sm" c="dimmed">
            Report the terminal result before completing.
          </Text>
        )}
        <ActionError error={completion.error} />
        <Button
          size="xl"
          color="green"
          onClick={() => void completion.complete()}
          loading={completion.busy}
          disabled={!ready || completion.waiting}
        >
          {label.toUpperCase()}
        </Button>
      </Stack>
    </Card>
  );
}
