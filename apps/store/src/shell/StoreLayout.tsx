import { ActionIcon, AppShell, Badge, Group, Menu, Stack, Text, UnstyledButton } from '@mantine/core';
import {
  IconArrowBackUp,
  IconBarcode,
  IconBuildingWarehouse,
  IconCalendarTime,
  IconCash,
  IconClipboardList,
  IconDeviceDesktopCog,
  IconAdjustments,
  IconAlertTriangle,
  IconBan,
  IconKey,
  IconLogout,
  IconTruckDelivery,
  IconPackageImport,
  IconSearch,
  IconShoppingCart,
  IconTruckLoading,
  IconUserCircle,
} from '@tabler/icons-react';
import { Link, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { useAuth } from '../auth/AuthProvider.js';
import { SetPinModal } from '../auth/SetPinModal.js';
import { useConnectivity } from '../connectivity/ConnectivityProvider.js';
import { useDevice } from '../device/DeviceProvider.js';
import { useCurrentSession } from '../features/session/useSession.js';
import { NAV, type NavIcon } from './nav.js';

const ICONS: Record<NavIcon, typeof IconCash> = {
  sell: IconShoppingCart,
  returns: IconArrowBackUp,
  stock: IconSearch,
  session: IconCash,
  count: IconClipboardList,
  punch: IconCalendarTime,
  putaway: IconBuildingWarehouse,
  pick: IconTruckLoading,
  receive: IconPackageImport,
  transfers: IconTruckDelivery,
  adjust: IconAdjustments,
  exceptions: IconAlertTriangle,
  void: IconBan,
};

/**
 * Store shell (spec §10.4 "Shell", §12.4 header): store, register, session, staff and the connection dot. The till
 * gets a side navigation; the handheld a bottom tab bar with 44 px+ targets (§12.1).
 */
export function StoreLayout({ children }: { children: ReactNode }) {
  const { me, can, logout } = useAuth();
  const { device, forget } = useDevice();
  const { connected } = useConnectivity();
  const session = useCurrentSession();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const mode = device?.mode ?? 'handheld';
  const items = NAV.filter((n) => n.modes.includes(mode) && can(n.permission));
  const till = mode === 'till';
  const [pinOpen, setPinOpen] = useState(false);
  // A PIN can be set from a password session only (the API refuses it from a device-bound PIN session).
  const canSetPin = !!me && !me.deviceId;

  const links = items.map((n) => {
    const Icon = ICONS[n.icon];
    const active = path === n.to || path.startsWith(`${n.to}/`);
    return (
      <UnstyledButton
        key={n.to}
        component={Link}
        to={n.to}
        aria-current={active ? 'page' : undefined}
        className={till ? 'sidetab' : 'tab'}
        data-active={active || undefined}
      >
        <Icon size={22} />
        <Text fz={till ? 'sm' : 11} fw={active ? 700 : 500}>
          {n.label}
        </Text>
      </UnstyledButton>
    );
  });

  const s = session.data;
  return (
    <AppShell
      header={{ height: 52 }}
      navbar={till ? { width: 120, breakpoint: 0 } : undefined}
      footer={till ? undefined : { height: 64 }}
      padding="sm"
    >
      <AppShell.Header px="sm">
        <Group h="100%" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap" style={{ overflow: 'hidden' }}>
            <IconBarcode aria-hidden />
            <Text fw={700} truncate>
              ENZI · {device?.locationLabel}
              {till && device?.registerCode ? ` · Register ${device.registerCode}` : ''}
              {till && s ? ` · Session ${s.sessionNo} (${s.status})` : ''}
              {me ? ` · Staff: ${me.displayName}` : ''}
            </Text>
          </Group>
          <Group gap="xs" wrap="nowrap">
            <Badge color={connected ? 'green' : 'red'} variant="dot" size="lg" aria-live="polite">
              {connected ? 'Online' : 'Offline'}
            </Badge>
            <Menu position="bottom-end">
              <Menu.Target>
                <ActionIcon variant="subtle" size="xl" aria-label="Account">
                  <IconUserCircle />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>{me?.displayName}</Menu.Label>
                {canSetPin && (
                  <Menu.Item leftSection={<IconKey size={16} />} onClick={() => setPinOpen(true)}>
                    {me?.pinSet ? 'Change my PIN' : 'Set my PIN'}
                  </Menu.Item>
                )}
                <Menu.Item leftSection={<IconDeviceDesktopCog size={16} />} onClick={forget}>
                  Change device set-up
                </Menu.Item>
                <Menu.Item leftSection={<IconLogout size={16} />} onClick={() => void logout()}>
                  Sign out
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      {till ? (
        <AppShell.Navbar component="nav" aria-label="Primary" p={4}>
          <Stack gap={4}>{links}</Stack>
        </AppShell.Navbar>
      ) : (
        <AppShell.Footer component="nav" aria-label="Primary">
          <Group h="100%" grow gap={0} wrap="nowrap">
            {links}
          </Group>
        </AppShell.Footer>
      )}
      <AppShell.Main>
        <main id="main">{children}</main>
      </AppShell.Main>
      <SetPinModal opened={pinOpen} onClose={() => setPinOpen(false)} />
    </AppShell>
  );
}
