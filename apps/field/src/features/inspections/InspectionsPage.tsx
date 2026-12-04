import { Badge, Card, Group, SegmentedControl, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { draftIds } from '../../drafts/inspectionDraft.js';
import { fmtDate, PageTitle, QueryState, StatusBadge } from '../../components/ui.js';

const OPEN = 'planned,in_progress';
const DONE = 'submitted,closed';

/** My inspections (spec §12.2 ENZI Field): inspections assigned to me; drafts on this phone are flagged. */
export function InspectionsPage() {
  const api = useApi();
  const [tab, setTab] = useState<'open' | 'done'>('open');
  const status = tab === 'open' ? OPEN : DONE;
  const q = useQuery({ queryKey: ['qa', 'inspections', status], queryFn: () => api.qa.inspections(status) });
  const drafts = useMemo(() => draftIds(), []);

  return (
    <>
      <PageTitle title="My inspections" />
      <SegmentedControl
        fullWidth
        mb="sm"
        value={tab}
        onChange={(v) => setTab(v as 'open' | 'done')}
        data={[
          { value: 'open', label: 'To do' },
          { value: 'done', label: 'Submitted' },
        ]}
      />
      <QueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <Text c="dimmed">No inspections {tab === 'open' ? 'assigned to you' : 'submitted yet'}.</Text>
          ) : (
            <Stack gap="xs">
              {rows.map((i) => (
                <Card key={i.id} withBorder padding="sm" component={Link} to={`/inspections/${i.id}`}>
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={600}>{i.inspectionNo}</Text>
                    <Group gap={4}>
                      {drafts.has(i.id) && i.status !== 'submitted' && (
                        <Badge color="orange" variant="outline">
                          Draft on phone
                        </Badge>
                      )}
                      <StatusBadge status={i.status} />
                      {i.result !== 'pending' && <StatusBadge status={i.result} />}
                    </Group>
                  </Group>
                  <Text fz="sm" c="dimmed">
                    {i.inspectionType.replace('_', '-')} · lot {i.lotQty} · sample {i.sampleSize} (code{' '}
                    {i.codeLetter})
                  </Text>
                  <Text fz="sm" c="dimmed">
                    {i.actualProductionSite ? `${i.actualProductionSite} · ` : ''}scheduled{' '}
                    {fmtDate(i.scheduledOn)}
                  </Text>
                </Card>
              ))}
            </Stack>
          )
        }
      </QueryState>
    </>
  );
}
