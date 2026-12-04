import { Badge, type MantineColor } from '@mantine/core';
import { humanize } from './format.js';

const COLORS: Record<string, MantineColor> = {
  active: 'green',
  open: 'green',
  approved: 'green',
  granted: 'green',
  up: 'green',
  ok: 'green',
  succeeded: 'green',
  success: 'green',
  pending: 'yellow',
  pending_approval: 'yellow',
  soft_closed: 'yellow',
  planned: 'blue',
  running: 'blue',
  locked: 'orange',
  rejected: 'red',
  revoked: 'red',
  dead: 'red',
  failed: 'red',
  down: 'red',
  denied: 'red',
  closed: 'gray',
  inactive: 'gray',
  deactivated: 'gray',
  cancelled: 'gray',
  expired: 'gray',
};

/** Document or record status as a coloured badge (spec §12.1: state is always visible). */
export function StatusBadge({ status, label }: { status: string | null | undefined; label?: string }) {
  if (!status) return null;
  return (
    <Badge color={COLORS[status] ?? 'gray'} variant="light" size="sm" radius="sm">
      {label ?? humanize(status)}
    </Badge>
  );
}
