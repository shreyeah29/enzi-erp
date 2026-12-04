import { Group, Paper, Stack, Text, Title } from '@mantine/core';
import type { ReactNode } from 'react';
import { DataGrid, type DataGridProps } from './DataGrid.js';

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Group justify="space-between" align="flex-start" mb="sm" wrap="nowrap">
      <div>
        <Title order={2} fz="h3">
          {title}
        </Title>
        {description && (
          <Text c="dimmed" fz="sm">
            {description}
          </Text>
        )}
      </div>
      {actions && (
        <Group gap="xs" wrap="nowrap">
          {actions}
        </Group>
      )}
    </Group>
  );
}

/**
 * Standard list screen: header with actions, a filter bar and a dense grid. Later modules (POs, styles, stock)
 * reuse this so every list behaves the same.
 */
export function ListPage<T>({
  title,
  description,
  actions,
  filters,
  children,
  ...grid
}: DataGridProps<T> & {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  filters?: ReactNode;
  /** Extra content under the grid (drawers, modals). */
  children?: ReactNode;
}) {
  return (
    <Stack gap="xs">
      <PageHeader title={title} description={description} actions={actions} />
      {filters && (
        <Paper withBorder p="xs">
          <Group gap="sm" align="flex-end">
            {filters}
          </Group>
        </Paper>
      )}
      <DataGrid {...grid} />
      {children}
    </Stack>
  );
}
