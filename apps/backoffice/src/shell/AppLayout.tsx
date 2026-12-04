import {
  Anchor,
  AppShell,
  Avatar,
  Badge,
  Burger,
  Group,
  Menu,
  NavLink,
  ScrollArea,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconChevronDown, IconLogout } from '@tabler/icons-react';
import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider.js';
import { humanize } from '../components/format.js';
import { NAV_ICONS } from './icons.js';
import { visibleNav } from './nav.js';

/** The nav target that best matches the path (longest prefix), so /approvals/mine highlights only "My requests". */
function activeTarget(path: string, targets: string[]): string | undefined {
  return targets.filter((t) => path === t || path.startsWith(`${t}/`)).sort((a, b) => b.length - a.length)[0];
}

export function SideNav({ onNavigate }: { onNavigate?: () => void }) {
  const { can } = useAuth();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const groups = visibleNav(can);
  const active = activeTarget(
    path,
    groups.flatMap((g) => g.items.map((i) => i.to)),
  );
  const isActive = (_path: string, to: string) => to === active;
  const HomeIcon = NAV_ICONS.home!;
  return (
    <nav aria-label="Main">
      <NavLink
        component={Link}
        to="/"
        label="Home"
        leftSection={<HomeIcon size={16} />}
        active={path === '/'}
        onClick={onNavigate}
      />
      {groups.map((g) => {
        const Icon = NAV_ICONS[g.icon] ?? NAV_ICONS.sitemap!;
        const containsActive = g.items.some((i) => isActive(path, i.to));
        return (
          <NavLink
            key={g.label}
            label={g.label}
            leftSection={<Icon size={16} />}
            defaultOpened={containsActive}
            childrenOffset={28}
          >
            {g.items.map((i) => (
              <NavLink
                key={i.to}
                component={Link}
                to={i.to}
                label={i.label}
                active={isActive(path, i.to)}
                onClick={onNavigate}
                rightSection={
                  i.later ? (
                    <Badge size="xs" variant="light" color="gray">
                      Later
                    </Badge>
                  ) : undefined
                }
              />
            ))}
          </NavLink>
        );
      })}
    </nav>
  );
}

function UserMenu() {
  const { me, logout } = useAuth();
  if (!me) return null;
  const initials = me.displayName
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <Menu position="bottom-end" width={260} withinPortal>
      <Menu.Target>
        <UnstyledButton aria-label="User menu">
          <Group gap={6} wrap="nowrap">
            <Avatar size="sm" radius="xl" color="indigo">
              {initials}
            </Avatar>
            <Text fz="sm" visibleFrom="sm">
              {me.displayName}
            </Text>
            <IconChevronDown size={14} />
          </Group>
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>{me.email}</Menu.Label>
        {me.roles.length > 0 && (
          <Menu.Label>
            {me.roles.map((r) => `${humanize(r.role)}${r.scopeCode ? ` @ ${r.scopeCode}` : ''}`).join(', ')}
          </Menu.Label>
        )}
        <Menu.Divider />
        <Menu.Item leftSection={<IconLogout size={14} />} onClick={() => void logout()}>
          Sign out
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

export function AppLayout({ children }: { children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure();
  return (
    <AppShell
      header={{ height: 48 }}
      navbar={{ width: 248, breakpoint: 'sm', collapsed: { mobile: !opened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger
              opened={opened}
              onClick={toggle}
              hiddenFrom="sm"
              size="sm"
              aria-label="Toggle navigation"
            />
            <Anchor href="#main" className="skip-link" fz="xs">
              Skip to content
            </Anchor>
            <Text fw={700} fz="lg">
              ENZI
            </Text>
            <Text c="dimmed" fz="sm" visibleFrom="xs">
              Back Office
            </Text>
          </Group>
          <UserMenu />
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        <AppShell.Section grow component={ScrollArea}>
          <SideNav onNavigate={close} />
        </AppShell.Section>
      </AppShell.Navbar>
      <AppShell.Main id="main">{children}</AppShell.Main>
    </AppShell>
  );
}
