import {
  Alert,
  Badge,
  Button,
  Code,
  CopyButton,
  Drawer,
  Group,
  Modal,
  Select,
  Stack,
  Table,
  Text,
} from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import type { AddPermissionResult, Device, EnrolledDevice, Role } from '../../api/types.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  type Column,
  FormDrawer,
  formatDateTime,
  humanize,
  ListPage,
  notifySuccess,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate, useLocationOptions } from '../org/hooks.js';

// ---------------------------------------------------------------- roles

export function RolesPage() {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['access', 'roles'], queryFn: () => api.access.roles() });
  const selected = q.data?.find((r) => r.id === selectedId) ?? null;

  const columns: Column<Role>[] = [
    { key: 'code', header: 'Code', render: (r) => <Code>{r.code}</Code>, accessor: (r) => r.code },
    { key: 'name', header: 'Name' },
    { key: 'isSystem', header: 'Kind', accessor: (r) => (r.isSystem ? 'System' : 'Custom') },
    {
      key: 'defaultScope',
      header: 'Default scope',
      render: (r) => humanize(r.defaultScope),
      accessor: (r) => r.defaultScope,
    },
    { key: 'permissions', header: 'Permissions', align: 'right', accessor: (r) => r.permissions.length },
  ];

  return (
    <ListPage
      title="Roles"
      description="System roles come from the role catalogue (spec §11.2). Custom roles can be added; sensitive permissions need Founder approval."
      label="Roles"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setSelectedId(r.id)}
      actions={
        can('iam.role.manage') && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            New custom role
          </Button>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New custom role"
        schema={z.object({
          code: z
            .string()
            .regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Upper-case letters, digits and _, starting with a letter'),
        })}
        fields={[
          { name: 'code', label: 'Code', required: true, uppercase: true, placeholder: 'STORE_SUPERVISOR' },
          { name: 'name', label: 'Name', required: true },
          {
            name: 'defaultScope',
            label: 'Default scope',
            kind: 'select',
            required: true,
            options: ['global', 'legal_entity', 'location'].map((v) => ({ value: v, label: humanize(v) })),
          },
        ]}
        initialValues={{ code: '', name: '', defaultScope: 'location' }}
        onSubmit={async (v) => {
          await api.access.createRole(v);
          notifySuccess(`Role ${String(v.code)} created.`);
          await invalidate(['access', 'roles']);
        }}
      />
      <RoleDrawer role={selected} onClose={() => setSelectedId(null)} />
    </ListPage>
  );
}

function RoleDrawer({ role, onClose }: { role: Role | null; onClose: () => void }) {
  const api = useApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [permission, setPermission] = useState<string | null>(null);
  const [result, setResult] = useState<AddPermissionResult | null>(null);
  const canAdd = !!role && !role.isSystem && can('iam.role.manage');
  const perms = useQuery({
    queryKey: ['access', 'permissions'],
    queryFn: () => api.access.permissions(),
    enabled: role !== null,
  });
  const byCode = new Map((perms.data ?? []).map((p) => [p.code, p]));

  const add = useMutation({
    mutationFn: (code: string) => api.access.addRolePermission(role!.id, code),
    onSuccess: (r) => {
      setResult(r);
      setPermission(null);
      if (r.status === 'granted') notifySuccess('Permission granted.');
      void invalidate(['access', 'roles']);
    },
  });

  const available = (perms.data ?? [])
    .filter((p) => !role?.permissions.includes(p.code))
    .map((p) => ({ value: p.code, label: `${p.code}${p.isSensitive ? ' (sensitive)' : ''}` }));

  return (
    <Drawer
      opened={role !== null}
      onClose={() => {
        setResult(null);
        onClose();
      }}
      title={role ? `${role.code} · ${role.name}` : ''}
      position="right"
      size="lg"
    >
      {role && (
        <Stack>
          <Group gap="xs">
            <Badge variant="light" color={role.isSystem ? 'gray' : 'indigo'}>
              {role.isSystem ? 'System role' : 'Custom role'}
            </Badge>
            <Text fz="sm" c="dimmed">
              Default scope: {humanize(role.defaultScope)}
            </Text>
          </Group>
          {role.isSystem && (
            <Text fz="xs" c="dimmed">
              System roles change only through database migrations.
            </Text>
          )}
          {canAdd && (
            <Group align="flex-end" gap="xs">
              <Select
                label="Add permission"
                placeholder="Choose a permission"
                searchable
                data={available}
                value={permission}
                onChange={setPermission}
                style={{ flex: 1 }}
              />
              <Button
                disabled={!permission}
                loading={add.isPending}
                onClick={() => permission && add.mutate(permission)}
              >
                Add
              </Button>
            </Group>
          )}
          {result?.status === 'pending_approval' && (
            <Alert color="yellow" title="Sent for approval" role="status">
              This is a sensitive permission. It is added once the Founder approves request{' '}
              <Link to="/approvals/$id" params={{ id: result.approvalRequestId }}>
                {result.approvalRequestId.slice(0, 8)}
              </Link>
              .
            </Alert>
          )}
          <Table fz="sm" verticalSpacing={4} striped aria-label="Role permissions">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Permission</Table.Th>
                <Table.Th>Description</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {role.permissions.map((code) => (
                <Table.Tr key={code}>
                  <Table.Td>
                    <Code>{code}</Code>
                    {byCode.get(code)?.isSensitive && (
                      <Badge size="xs" color="orange" variant="light" ml={4}>
                        Sensitive
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>{byCode.get(code)?.description ?? ''}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {role.permissions.length === 0 && (
            <Text c="dimmed" fz="sm">
              No permissions yet.
            </Text>
          )}
        </Stack>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------- devices

export function DevicesPage() {
  const api = useApi();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [enrolled, setEnrolled] = useState<EnrolledDevice | null>(null);
  const loc = useLocationOptions();
  const q = useQuery({
    queryKey: ['access', 'devices', locationId],
    queryFn: () => api.access.devices(locationId ?? undefined),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.access.revokeDevice(id),
    onSuccess: () => notifySuccess('Device revoked.'),
    onSettled: () => invalidate(['access', 'devices']),
  });

  const columns: Column<Device>[] = [
    { key: 'label', header: 'Label', accessor: (r) => r.label ?? '' },
    {
      key: 'deviceType',
      header: 'Type',
      render: (r) => humanize(r.deviceType),
      accessor: (r) => r.deviceType,
    },
    {
      key: 'locationId',
      header: 'Location',
      accessor: (r) => loc.byId.get(r.locationId)?.code ?? r.locationId.slice(0, 8),
    },
    {
      key: 'createdAt',
      header: 'Enrolled',
      render: (r) => formatDateTime(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Devices"
      description="Tills, tablets and handhelds registered to a location. A device token is shown once at enrolment."
      label="Devices"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      filters={
        <Select
          size="xs"
          label="Location"
          placeholder="All locations"
          clearable
          searchable
          data={loc.options}
          value={locationId}
          onChange={setLocationId}
        />
      }
      actions={
        <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEnrolling(true)}>
          Enrol device
        </Button>
      }
      rowActions={(d) =>
        d.status !== 'revoked' && (
          <Button
            size="compact-xs"
            color="red"
            variant="subtle"
            onClick={async () => {
              const ok = await confirm({
                title: `Revoke ${d.label ?? 'this device'}?`,
                message:
                  'The device can no longer call the API. This cannot be undone; enrol it again to reuse it.',
                confirmLabel: 'Revoke',
                danger: true,
              });
              if (ok) revoke.mutate(d.id);
            }}
          >
            Revoke
          </Button>
        )
      }
    >
      <FormDrawer
        opened={enrolling}
        onClose={() => setEnrolling(false)}
        title="Enrol device"
        fields={[
          {
            name: 'locationId',
            label: 'Location',
            kind: 'select',
            required: true,
            options: loc.options,
            searchable: true,
          },
          {
            name: 'deviceType',
            label: 'Device type',
            kind: 'select',
            required: true,
            options: ['till_pc', 'tablet', 'handheld', 'field_phone'].map((v) => ({
              value: v,
              label: humanize(v),
            })),
          },
          { name: 'label', label: 'Label', placeholder: 'Till 1' },
        ]}
        initialValues={{ locationId: locationId ?? '', deviceType: 'till_pc', label: '' }}
        submitLabel="Enrol"
        onSubmit={async (v) => {
          const d = await api.access.enrolDevice(v);
          setEnrolled(d);
          await invalidate(['access', 'devices']);
        }}
      />
      <Modal
        opened={enrolled !== null}
        onClose={() => setEnrolled(null)}
        title="Device enrolled"
        centered
        closeOnClickOutside={false}
      >
        {enrolled && (
          <Stack>
            <Alert color="yellow" title="Copy the device token now">
              It is shown only once. Enter it on the device during set-up.
            </Alert>
            <Code block data-testid="device-token">
              {enrolled.deviceToken}
            </Code>
            <Group justify="flex-end">
              <CopyButton value={enrolled.deviceToken}>
                {({ copied, copy }) => (
                  <Button variant="light" onClick={copy}>
                    {copied ? 'Copied' : 'Copy token'}
                  </Button>
                )}
              </CopyButton>
              <Button onClick={() => setEnrolled(null)}>Done</Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </ListPage>
  );
}
