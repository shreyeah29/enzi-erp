import { Anchor, Card, Group, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { PageHeader } from '../../components/ListPage.js';
import { SystemStatus } from './SystemStatus.js';

function ApprovalsTile() {
  const api = useApi();
  const q = useQuery({ queryKey: ['approvals', 'inbox'], queryFn: () => api.approvals.inbox() });
  return (
    <Card withBorder padding="sm">
      <Title order={3} fz="md" mb="xs">
        Approvals waiting for you
      </Title>
      <Group align="baseline" gap="xs">
        <Text fz={32} fw={700} lh={1}>
          {q.data ? q.data.length : '–'}
        </Text>
        <Anchor component={Link} to="/approvals" fz="sm">
          Open inbox
        </Anchor>
      </Group>
    </Card>
  );
}

/** Role-first home (spec §12.1): the user's pending work first, then system status. */
export function HomePage() {
  const { me, can } = useAuth();
  return (
    <Stack>
      <PageHeader
        title={`Welcome${me ? `, ${me.displayName}` : ''}`}
        description="Milestone M1: platform administration. Business modules arrive in later milestones."
      />
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        {can('wf.approval.view') && <ApprovalsTile />}
        <SystemStatus />
      </SimpleGrid>
    </Stack>
  );
}
