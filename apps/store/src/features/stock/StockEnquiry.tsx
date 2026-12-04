import { Badge, Group, Stack, Table, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { QueryState } from '../../components/ui.js';

/**
 * Group stock enquiry and similar items (spec §10.4 Product finder, AC-30, DQ 8.8 / 9.12): free stock of the SKU at
 * every store and warehouse of the group, then same-category alternatives in the same size with their free stock
 * here and in the group.
 */
export function StockEnquiry({
  skuId,
  barcode,
  locationId,
}: {
  skuId?: string;
  barcode?: string;
  locationId: string;
}) {
  const api = useApi();
  const { can } = useAuth();
  const group = useQuery({
    queryKey: ['pos', 'group-enquiry', skuId ?? barcode],
    queryFn: () => api.pos.groupEnquiry(skuId ? { sku: skuId } : { barcode }),
    enabled: !!(skuId || barcode),
  });
  const sku = skuId ?? group.data?.sku.id;
  const similar = useQuery({
    queryKey: ['pos', 'similar', sku, locationId],
    queryFn: () => api.pos.similarItems(sku!, locationId),
    enabled: !!sku && can('rpl.similar.view'),
  });

  return (
    <Stack>
      <QueryState q={group}>
        {(g) => (
          <Stack gap="xs">
            <Group justify="space-between">
              <Title order={3} fz="h5">
                {[g.sku.skuCode, g.sku.styleName, g.sku.colourName, g.sku.sizeCode]
                  .filter(Boolean)
                  .join(' · ')}
              </Title>
              <Badge size="lg" variant="light">
                Free in group: {g.totalFree}
              </Badge>
            </Group>
            <Table striped withTableBorder aria-label="Group stock">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Location</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th ta="right">Free</Table.Th>
                  <Table.Th ta="right">Reserved</Table.Th>
                  <Table.Th ta="right">In transit</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {g.locations.map((l) => (
                  <Table.Tr key={l.locationId} fw={l.locationId === locationId ? 700 : undefined}>
                    <Table.Td>
                      {l.code} · {l.name}
                      {l.locationId === locationId ? ' (this store)' : ''}
                    </Table.Td>
                    <Table.Td>{l.type}</Table.Td>
                    <Table.Td ta="right">{l.free}</Table.Td>
                    <Table.Td ta="right">{l.reserved}</Table.Td>
                    <Table.Td ta="right">{l.inTransit}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Stack>
        )}
      </QueryState>
      {sku && can('rpl.similar.view') && (
        <Stack gap="xs">
          <Title order={3} fz="h5">
            Similar items
          </Title>
          <QueryState q={similar}>
            {(items) =>
              items.length === 0 ? (
                <Text c="dimmed" fz="sm">
                  No similar items.
                </Text>
              ) : (
                <Table striped withTableBorder aria-label="Similar items">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>SKU</Table.Th>
                      <Table.Th>Style</Table.Th>
                      <Table.Th>Colour / size</Table.Th>
                      <Table.Th ta="right">Free here</Table.Th>
                      <Table.Th ta="right">Free in group</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {items.map((s) => (
                      <Table.Tr key={s.skuId}>
                        <Table.Td>{s.skuCode}</Table.Td>
                        <Table.Td>
                          {s.styleName}
                          {s.basis === 'curated' ? ' ★' : ''}
                        </Table.Td>
                        <Table.Td>
                          {s.colourCode} / {s.sizeCode}
                        </Table.Td>
                        <Table.Td ta="right">{s.freeAtLocation ?? '—'}</Table.Td>
                        <Table.Td ta="right">{s.freeInGroup}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )
            }
          </QueryState>
        </Stack>
      )}
    </Stack>
  );
}
