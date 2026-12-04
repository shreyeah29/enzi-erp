import {
  Alert,
  Box,
  Center,
  Group,
  Loader,
  Pagination,
  ScrollArea,
  Select,
  Table,
  Text,
  TextInput,
  UnstyledButton,
} from '@mantine/core';
import { IconChevronDown, IconChevronUp, IconSearch, IconSelector } from '@tabler/icons-react';
import { type KeyboardEvent, type ReactNode, useMemo, useState } from 'react';
import { describeError } from './notify.js';

export interface Column<T> {
  key: string;
  header: string;
  /** Cell content; defaults to the stringified `accessor` value. */
  render?: (row: T) => ReactNode;
  /** Value used for sorting, quick search and the default cell. Defaults to `row[key]`. */
  accessor?: (row: T) => string | number | boolean | null | undefined;
  sortable?: boolean;
  width?: number | string;
  align?: 'left' | 'right' | 'center';
}

export interface DataGridProps<T> {
  rows: T[] | undefined;
  columns: Column<T>[];
  rowKey: (row: T) => string;
  loading?: boolean;
  error?: unknown;
  onRowClick?: (row: T) => void;
  /** Per-row action buttons (only actions the user may take; spec §12.1). */
  rowActions?: (row: T) => ReactNode;
  emptyText?: string;
  /** Show a quick-search box that filters all columns client-side. */
  searchable?: boolean;
  pageSize?: number;
  /** Accessible name of the table. */
  label: string;
  initialSort?: { key: string; dir: 'asc' | 'desc' };
}

const PAGE_SIZES = ['25', '50', '100', '200'];

function valueOf<T>(col: Column<T>, row: T): string | number | boolean | null | undefined {
  if (col.accessor) return col.accessor(row);
  const v = (row as Record<string, unknown>)[col.key];
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? v
    : v === null || v === undefined
      ? null
      : '';
}

/**
 * Dense data grid: sortable columns, quick search, client-side pagination, keyboard row activation
 * (Tab to a row, Enter to open). Server-side paging can be added behind the same props when lists grow.
 */
export function DataGrid<T>(props: DataGridProps<T>) {
  const { rows, columns, rowKey, loading, error, onRowClick, rowActions, label } = props;
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(props.initialSort ?? null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(props.pageSize ?? 50);

  const filtered = useMemo(() => {
    let out = rows ?? [];
    const q = search.trim().toLowerCase();
    if (q) {
      out = out.filter((r) =>
        columns.some((c) => {
          const v = valueOf(c, r);
          return v !== null && v !== undefined && String(v).toLowerCase().includes(q);
        }),
      );
    }
    if (sort) {
      const col = columns.find((c) => c.key === sort.key);
      if (col) {
        const dir = sort.dir === 'asc' ? 1 : -1;
        out = [...out].sort((a, b) => {
          const va = valueOf(col, a);
          const vb = valueOf(col, b);
          if (va === vb) return 0;
          if (va === null || va === undefined) return 1;
          if (vb === null || vb === undefined) return -1;
          if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
          return String(va).localeCompare(String(vb), 'en', { numeric: true }) * dir;
        });
      }
    }
    return out;
  }, [rows, columns, search, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages);
  const visible = filtered.slice((current - 1) * pageSize, current * pageSize);

  const toggleSort = (key: string) =>
    setSort((s) => (s?.key !== key ? { key, dir: 'asc' } : s.dir === 'asc' ? { key, dir: 'desc' } : null));

  const onKey = (e: KeyboardEvent, row: T) => {
    if (onRowClick && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onRowClick(row);
    }
  };

  if (error) {
    const d = describeError(error);
    return (
      <Alert color="red" title={d.code ? `${d.title} (${d.code})` : d.title} role="alert">
        {d.message || 'The list could not be loaded.'}
      </Alert>
    );
  }

  return (
    <Box>
      {props.searchable !== false && (
        <TextInput
          placeholder="Search this list"
          aria-label={`Search ${label}`}
          leftSection={<IconSearch size={14} />}
          size="xs"
          mb="xs"
          maw={320}
          value={search}
          onChange={(e) => {
            setSearch(e.currentTarget.value);
            setPage(1);
          }}
        />
      )}
      <ScrollArea type="auto">
        <Table
          striped
          highlightOnHover
          withTableBorder
          verticalSpacing={4}
          horizontalSpacing="xs"
          fz="sm"
          aria-label={label}
          stickyHeader
        >
          <Table.Thead>
            <Table.Tr>
              {columns.map((c) => (
                <Table.Th
                  key={c.key}
                  style={{ width: c.width, textAlign: c.align ?? 'left', whiteSpace: 'nowrap' }}
                  aria-sort={
                    sort?.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined
                  }
                >
                  {c.sortable === false ? (
                    c.header
                  ) : (
                    <UnstyledButton onClick={() => toggleSort(c.key)} fz="sm" fw={600}>
                      <Group gap={2} wrap="nowrap">
                        {c.header}
                        {sort?.key === c.key ? (
                          sort.dir === 'asc' ? (
                            <IconChevronUp size={12} />
                          ) : (
                            <IconChevronDown size={12} />
                          )
                        ) : (
                          <IconSelector size={12} opacity={0.4} />
                        )}
                      </Group>
                    </UnstyledButton>
                  )}
                </Table.Th>
              ))}
              {rowActions && <Table.Th style={{ width: 1 }}>Actions</Table.Th>}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {visible.map((row) => (
              <Table.Tr
                key={rowKey(row)}
                tabIndex={onRowClick ? 0 : undefined}
                style={onRowClick ? { cursor: 'pointer' } : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onKeyDown={onRowClick ? (e) => onKey(e, row) : undefined}
              >
                {columns.map((c) => (
                  <Table.Td key={c.key} style={{ textAlign: c.align ?? 'left' }}>
                    {c.render ? c.render(row) : String(valueOf(c, row) ?? '')}
                  </Table.Td>
                ))}
                {rowActions && (
                  <Table.Td onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                    <Group gap={4} wrap="nowrap">
                      {rowActions(row)}
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </ScrollArea>
      {loading && (
        <Center py="md">
          <Loader size="sm" aria-label="Loading" />
        </Center>
      )}
      {!loading && filtered.length === 0 && (
        <Text c="dimmed" ta="center" py="md" fz="sm">
          {props.emptyText ?? 'Nothing to show.'}
        </Text>
      )}
      {filtered.length > 0 && (
        <Group justify="space-between" mt="xs">
          <Text fz="xs" c="dimmed">
            {filtered.length} row{filtered.length === 1 ? '' : 's'}
            {rows && filtered.length !== rows.length ? ` (of ${rows.length})` : ''}
          </Text>
          <Group gap="xs">
            {pages > 1 && <Pagination size="sm" total={pages} value={current} onChange={setPage} />}
            <Select
              size="xs"
              w={80}
              aria-label="Rows per page"
              data={PAGE_SIZES}
              value={String(pageSize)}
              onChange={(v) => {
                setPageSize(Number(v ?? 50));
                setPage(1);
              }}
              allowDeselect={false}
            />
          </Group>
        </Group>
      )}
    </Box>
  );
}
