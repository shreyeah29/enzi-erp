import { Alert, Stack } from '@mantine/core';
import { IconClockHour4 } from '@tabler/icons-react';
import { PageHeader } from './ListPage.js';

/** Placeholder for modules that arrive in later milestones. */
export function ComingSoon({ title, description }: { title: string; description?: string }) {
  return (
    <Stack gap="sm">
      <PageHeader title={title} description={description} />
      <Alert icon={<IconClockHour4 size={18} />} title="Coming in a later milestone" color="blue">
        This module is part of the ENZI ERP roadmap and is not available in this release yet.
      </Alert>
    </Stack>
  );
}

export function NoAccess() {
  return (
    <Alert color="orange" title="You do not have access to this page" role="alert">
      Ask an IT administrator for a role that includes the required permission.
    </Alert>
  );
}
