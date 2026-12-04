import { Alert, Button, Card, Group, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { type UseQueryResult, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { describeError, notifyError, notifySuccess } from './notify.js';

/** Problem alert for a failed load. */
export function ErrorAlert({ error }: { error: unknown }) {
  const d = describeError(error);
  return (
    <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
      {d.message || 'The data could not be loaded.'}
    </Alert>
  );
}

/** Loading spinner, problem alert or the loaded content. */
export function QueryState<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) return <Loader aria-label="Loading" />;
  if (query.isError) return <ErrorAlert error={query.error} />;
  return <>{children(query.data)}</>;
}

/** Key figures of a document as small cards. */
export function InfoGrid({ items, cols = 4 }: { items: [string, ReactNode][]; cols?: number }) {
  return (
    <SimpleGrid cols={{ base: 2, md: cols }}>
      {items.map(([k, v]) => (
        <Card key={k} withBorder padding="xs">
          <Text fz="xs" c="dimmed">
            {k}
          </Text>
          <Text fw={600} fz="sm" component="div">
            {v === null || v === undefined || v === '' ? '–' : v}
          </Text>
        </Card>
      ))}
    </SimpleGrid>
  );
}

/** A titled card section of a detail page. */
export function Section({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card withBorder padding="sm">
      <Group justify="space-between" mb="xs">
        <Text fw={600}>{title}</Text>
        {actions && <Group gap="xs">{actions}</Group>}
      </Group>
      <Stack gap="xs">{children}</Stack>
    </Card>
  );
}

/** "Back" link button to a list route. */
export function BackButton({ to }: { to: string }) {
  return (
    <Button size="xs" variant="subtle" component={Link} to={to}>
      Back
    </Button>
  );
}

/**
 * Mutation for a document action: success toast, error toast and query invalidation in one place.
 * `invalidate` lists query-key prefixes to refresh afterwards.
 */
export function useAction<V, R>(
  fn: (v: V) => Promise<R>,
  opts: { success?: string | ((r: R) => string); invalidate?: string[][] } = {},
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (r) => {
      if (opts.success) notifySuccess(typeof opts.success === 'string' ? opts.success : opts.success(r));
    },
    onError: (e) => notifyError(e),
    onSettled: () => Promise.all((opts.invalidate ?? []).map((k) => qc.invalidateQueries({ queryKey: k }))),
  });
}

/**
 * A masked personal or bank value (spec §10: PII is masked by default). "Reveal" is only offered with the
 * reveal permission; the clear value is fetched on demand (the API audits the reveal) and never cached.
 */
export function MaskedValue({
  masked,
  canReveal,
  reveal,
  label,
}: {
  masked: string | null | undefined;
  canReveal: boolean;
  reveal: () => Promise<string | null | undefined>;
  label: string;
}) {
  const [clear, setClear] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!masked && !clear) return <>–</>;
  return (
    <Group gap="xs" wrap="nowrap">
      <Text fz="sm" ff="monospace" component="span">
        {clear ?? masked}
      </Text>
      {canReveal && clear === null && (
        <Button
          size="compact-xs"
          variant="subtle"
          loading={busy}
          aria-label={`Reveal ${label}`}
          onClick={async () => {
            setBusy(true);
            try {
              setClear((await reveal()) ?? '');
            } catch (e) {
              notifyError(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          Reveal
        </Button>
      )}
      {clear !== null && (
        <Button
          size="compact-xs"
          variant="subtle"
          onClick={() => setClear(null)}
          aria-label={`Hide ${label}`}
        >
          Hide
        </Button>
      )}
    </Group>
  );
}
