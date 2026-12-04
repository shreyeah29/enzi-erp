import { ScrollArea, Table, Text } from '@mantine/core';
import type { ReactNode } from 'react';

export interface MatrixAxis {
  key: string;
  label: ReactNode;
}

/**
 * Colour × size grid (spec §12.1 principle 3: size × colour matrix wherever quantities or SKUs are shown per
 * style). Rows are colourways, columns are sizes in scale order; `cell` renders one intersection.
 */
export function SizeColourMatrix({
  label,
  rows,
  cols,
  cell,
  rowTotal,
}: {
  label: string;
  rows: MatrixAxis[];
  cols: MatrixAxis[];
  cell: (rowKey: string, colKey: string) => ReactNode;
  rowTotal?: (rowKey: string) => ReactNode;
}) {
  if (!rows.length || !cols.length)
    return (
      <Text c="dimmed" fz="sm">
        No colourways or sizes yet.
      </Text>
    );
  return (
    <ScrollArea type="auto">
      <Table withTableBorder withColumnBorders fz="xs" verticalSpacing={4} aria-label={label}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Colour</Table.Th>
            {cols.map((c) => (
              <Table.Th key={c.key} style={{ textAlign: 'center' }}>
                {c.label}
              </Table.Th>
            ))}
            {rowTotal && <Table.Th style={{ textAlign: 'right' }}>Total</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={r.key}>
              <Table.Th scope="row" style={{ whiteSpace: 'nowrap' }}>
                {r.label}
              </Table.Th>
              {cols.map((c) => (
                <Table.Td key={c.key} style={{ textAlign: 'center' }}>
                  {cell(r.key, c.key)}
                </Table.Td>
              ))}
              {rowTotal && <Table.Td style={{ textAlign: 'right' }}>{rowTotal(r.key)}</Table.Td>}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </ScrollArea>
  );
}
