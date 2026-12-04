import { ActionIcon, Alert, AppShell, Group, Menu, Text, UnstyledButton } from '@mantine/core';
import { useNetwork } from '@mantine/hooks';
import {
  IconCalendarTime,
  IconClipboardCheck,
  IconLogout,
  IconPlane,
  IconReceipt,
  IconTool,
  IconUserCircle,
} from '@tabler/icons-react';
import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider.js';
import { NAV, type NavItem } from './nav.js';

const ICONS: Record<NavItem['icon'], typeof IconTool> = {
  inspections: IconClipboardCheck,
  production: IconTool,
  trips: IconPlane,
  claims: IconReceipt,
  punch: IconCalendarTime,
};

/** Phone layout: title bar, offline banner, content and a bottom tab bar with 44 px+ targets (spec §12.1). */
export function FieldLayout({ children }: { children: ReactNode }) {
  const { me, can, logout } = useAuth();
  const { online } = useNetwork();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const items = NAV.filter((n) => can(n.permission));

  return (
    <AppShell header={{ height: 52 }} footer={{ height: 64 }} padding="sm">
      <AppShell.Header px="sm">
        <Group h="100%" justify="space-between" wrap="nowrap">
          <Text fw={700}>ENZI Field</Text>
          <Menu position="bottom-end">
            <Menu.Target>
              <ActionIcon variant="subtle" size="xl" aria-label="Account">
                <IconUserCircle />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>{me?.displayName}</Menu.Label>
              <Menu.Item leftSection={<IconLogout size={16} />} onClick={() => void logout()}>
                Sign out
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </AppShell.Header>
      <AppShell.Main>
        {!online && (
          <Alert color="yellow" mb="sm" role="status">
            You are offline. Inspection drafts and photos are saved on this phone and can be sent when you are
            back online.
          </Alert>
        )}
        <main id="main">{children}</main>
      </AppShell.Main>
      <AppShell.Footer component="nav" aria-label="Primary">
        <Group h="100%" grow gap={0} wrap="nowrap">
          {items.map((n) => {
            const Icon = ICONS[n.icon];
            const active = path === n.to || path.startsWith(`${n.to}/`);
            return (
              <UnstyledButton
                key={n.to}
                component={Link}
                to={n.to}
                aria-current={active ? 'page' : undefined}
                className="tab"
                data-active={active || undefined}
              >
                <Icon size={22} />
                <Text fz={11} fw={active ? 700 : 500}>
                  {n.label}
                </Text>
              </UnstyledButton>
            );
          })}
        </Group>
      </AppShell.Footer>
    </AppShell>
  );
}
