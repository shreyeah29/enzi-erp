import {
  ActionIcon,
  Badge,
  Button,
  Card,
  Code,
  Drawer,
  Group,
  Stack,
  Table,
  Text,
  Tooltip,
} from '@mantine/core';
import { IconKey, IconPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../api/ApiProvider.js';
import type { RoleAssignment, User, UserStatus } from '../../api/types.js';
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
import { useInvalidate, useLegalEntityOptions, useLocationOptions } from '../org/hooks.js';

const PASSWORD = z.string().min(12, 'At least 12 characters').max(200);

/** Scope label for an assignment, using codes when the user can see the masters. */
function useScopeLabel() {
  const le = useLegalEntityOptions();
  const loc = useLocationOptions();
  return (a: Pick<RoleAssignment, 'scopeType' | 'scopeId'>) => {
    if (a.scopeType === 'global' || !a.scopeId) return 'Global';
    if (a.scopeType === 'legal_entity')
      return `Entity ${le.byId.get(a.scopeId)?.code ?? a.scopeId.slice(0, 8)}`;
    return `Location ${loc.byId.get(a.scopeId)?.code ?? a.scopeId.slice(0, 8)}`;
  };
}

export function UsersPage() {
  const api = useApi();
  const { can, me } = useAuth();
  const invalidate = useInvalidate();
  const scopeLabel = useScopeLabel();
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['access', 'users'], queryFn: () => api.access.users() });
  const manage = can('iam.user.manage');
  const selected = q.data?.find((u) => u.id === selectedId) ?? null;

  const columns: Column<User>[] = [
    { key: 'displayName', header: 'Name' },
    { key: 'email', header: 'Email' },
    { key: 'userType', header: 'Type', render: (r) => humanize(r.userType), accessor: (r) => r.userType },
    {
      key: 'roles',
      header: 'Roles',
      sortable: false,
      accessor: (r) => r.roles.map((a) => a.role).join(' '),
      render: (r) => (
        <Group gap={4}>
          {r.roles.map((a) => (
            <Tooltip key={a.assignmentId} label={scopeLabel(a)}>
              <Badge size="xs" variant="outline" radius="sm">
                {a.role}
              </Badge>
            </Tooltip>
          ))}
        </Group>
      ),
    },
    {
      key: 'mfa',
      header: 'MFA',
      accessor: (r) => (r.mfaEnrolled ? 'enrolled' : r.mfaRequired ? 'required' : ''),
      render: (r) => (r.mfaEnrolled ? 'Enrolled' : r.mfaRequired ? 'Not enrolled' : '–'),
    },
    {
      key: 'lastLoginAt',
      header: 'Last sign-in',
      render: (r) => formatDateTime(r.lastLoginAt),
      accessor: (r) => r.lastLoginAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Users"
      description="Staff and external accounts, their roles and scopes."
      label="Users"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => setSelectedId(r.id)}
      actions={
        manage && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)}>
            New user
          </Button>
        )
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New user"
        schema={z.object({ email: z.email('Enter a valid email'), password: PASSWORD })}
        fields={[
          { name: 'email', label: 'Email', required: true },
          { name: 'displayName', label: 'Display name', required: true },
          {
            name: 'userType',
            label: 'User type',
            kind: 'select',
            required: true,
            options: ['staff', 'external_reviewer', 'agency_inspector', 'service'].map((v) => ({
              value: v,
              label: humanize(v),
            })),
          },
          {
            name: 'password',
            label: 'Initial password',
            kind: 'password',
            required: true,
            description: 'At least 12 characters. Share it securely.',
          },
        ]}
        initialValues={{ email: '', displayName: '', userType: 'staff', password: '' }}
        onSubmit={async (v) => {
          await api.access.createUser(v);
          notifySuccess(`User ${String(v.email)} created.`);
          await invalidate(['access', 'users']);
        }}
      />
      <UserDrawer user={selected} isSelf={selected?.id === me?.id} onClose={() => setSelectedId(null)} />
    </ListPage>
  );
}

function UserDrawer({ user, isSelf, onClose }: { user: User | null; isSelf: boolean; onClose: () => void }) {
  const api = useApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const scopeLabel = useScopeLabel();
  const manage = can('iam.user.manage');
  const [resetting, setResetting] = useState(false);
  const [assigning, setAssigning] = useState(false);

  const status = useMutation({
    mutationFn: (v: { id: string; status: UserStatus }) => api.access.setUserStatus(v.id, v.status),
    onSuccess: (_r, v) => notifySuccess(`User is now ${humanize(v.status).toLowerCase()}.`),
    onSettled: () => invalidate(['access', 'users']),
  });
  const unassign = useMutation({
    mutationFn: (v: { id: string; assignmentId: string }) =>
      api.access.removeAssignment(v.id, v.assignmentId),
    onSuccess: () => notifySuccess('Role assignment removed.'),
    onSettled: () => invalidate(['access', 'users']),
  });

  const changeStatus = async (u: User, s: UserStatus) => {
    const verbs: Record<UserStatus, string> = {
      active: 'Unlock / reactivate',
      locked: 'Lock',
      deactivated: 'Deactivate',
    };
    const ok = await confirm({
      title: `${verbs[s]} ${u.displayName}?`,
      message:
        s === 'active'
          ? 'The user can sign in again.'
          : 'The user is signed out everywhere and cannot sign in until reactivated.',
      confirmLabel: verbs[s],
      danger: s !== 'active',
    });
    if (ok) status.mutate({ id: u.id, status: s });
  };

  return (
    <Drawer opened={user !== null} onClose={onClose} title={user?.displayName} position="right" size="lg">
      {user && (
        <Stack>
          <Group gap="xs">
            <StatusBadge status={user.status} />
            <Text fz="sm">{user.email}</Text>
            <Text fz="sm" c="dimmed">
              {humanize(user.userType)}
            </Text>
          </Group>
          {manage && !isSelf && (
            <Group gap="xs">
              {user.status === 'active' && (
                <Button
                  size="xs"
                  variant="light"
                  color="orange"
                  onClick={() => void changeStatus(user, 'locked')}
                >
                  Lock
                </Button>
              )}
              {user.status !== 'active' && (
                <Button
                  size="xs"
                  variant="light"
                  color="green"
                  onClick={() => void changeStatus(user, 'active')}
                >
                  {user.status === 'locked' ? 'Unlock' : 'Reactivate'}
                </Button>
              )}
              {user.status !== 'deactivated' && (
                <Button
                  size="xs"
                  variant="light"
                  color="red"
                  onClick={() => void changeStatus(user, 'deactivated')}
                >
                  Deactivate
                </Button>
              )}
              <Button
                size="xs"
                variant="default"
                leftSection={<IconKey size={14} />}
                onClick={() => setResetting(true)}
              >
                Reset password
              </Button>
            </Group>
          )}
          <Card withBorder padding="sm">
            <Group justify="space-between" mb="xs">
              <Text fw={600}>Role assignments</Text>
              {manage && (
                <Button
                  size="compact-xs"
                  leftSection={<IconPlus size={12} />}
                  onClick={() => setAssigning(true)}
                >
                  Assign role
                </Button>
              )}
            </Group>
            {user.roles.length === 0 ? (
              <Text c="dimmed" fz="sm">
                No roles assigned.
              </Text>
            ) : (
              <Table fz="sm" verticalSpacing={4} aria-label="Role assignments">
                <Table.Tbody>
                  {user.roles.map((a) => (
                    <Table.Tr key={a.assignmentId}>
                      <Table.Td>
                        <Code>{a.role}</Code>
                      </Table.Td>
                      <Table.Td>{scopeLabel(a)}</Table.Td>
                      <Table.Td w={1}>
                        {manage && (
                          <ActionIcon
                            variant="subtle"
                            color="red"
                            aria-label={`Remove ${a.role}`}
                            onClick={async () => {
                              const ok = await confirm({
                                title: `Remove ${a.role}?`,
                                message: `${user.displayName} loses this role (${scopeLabel(a)}).`,
                                confirmLabel: 'Remove',
                                danger: true,
                              });
                              if (ok) unassign.mutate({ id: user.id, assignmentId: a.assignmentId });
                            }}
                          >
                            <IconTrash size={14} />
                          </ActionIcon>
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          <Text fz="xs" c="dimmed">
            MFA:{' '}
            {user.mfaEnrolled ? 'enrolled' : user.mfaRequired ? 'required, not yet enrolled' : 'not required'}{' '}
            · last sign-in {formatDateTime(user.lastLoginAt) || 'never'}
          </Text>
        </Stack>
      )}
      {user && (
        <>
          <FormDrawer
            opened={resetting}
            onClose={() => setResetting(false)}
            title={`Reset password for ${user.displayName}`}
            intro="The user is signed out of all sessions."
            schema={z.object({ password: PASSWORD })}
            fields={[{ name: 'password', label: 'New password', kind: 'password', required: true }]}
            initialValues={{ password: '' }}
            submitLabel="Reset password"
            onSubmit={async (v) => {
              await api.access.resetPassword(user.id, String(v.password));
              notifySuccess('Password reset.');
            }}
          />
          <AssignRoleDrawer userId={user.id} opened={assigning} onClose={() => setAssigning(false)} />
        </>
      )}
    </Drawer>
  );
}

/** Assign a role with a scope picker: global, one legal entity or one location (spec §11.1). */
export function AssignRoleDrawer({
  userId,
  opened,
  onClose,
}: {
  userId: string;
  opened: boolean;
  onClose: () => void;
}) {
  const api = useApi();
  const invalidate = useInvalidate();
  const roles = useQuery({
    queryKey: ['access', 'roles'],
    queryFn: () => api.access.roles(),
    enabled: opened,
  });
  const le = useLegalEntityOptions();
  const loc = useLocationOptions();
  const roleOptions = (roles.data ?? []).map((r) => ({ value: r.code, label: `${r.code} · ${r.name}` }));

  return (
    <FormDrawer
      opened={opened}
      onClose={onClose}
      title="Assign role"
      fields={[
        {
          name: 'roleCode',
          label: 'Role',
          kind: 'select',
          required: true,
          options: roleOptions,
          searchable: true,
        },
        {
          name: 'scopeType',
          label: 'Scope',
          kind: 'select',
          required: true,
          options: [
            { value: 'global', label: 'Global (all entities and locations)' },
            { value: 'legal_entity', label: 'One legal entity' },
            { value: 'location', label: 'One location' },
          ],
        },
        le.query.isError
          ? {
              name: 'scopeId',
              label: 'Legal entity id',
              required: true,
              hidden: (v) => v.scopeType !== 'legal_entity',
            }
          : {
              name: 'scopeId',
              label: 'Legal entity',
              kind: 'select',
              required: true,
              options: le.options,
              hidden: (v) => v.scopeType !== 'legal_entity',
            },
        loc.query.isError
          ? {
              name: 'locationScopeId',
              label: 'Location id',
              required: true,
              hidden: (v) => v.scopeType !== 'location',
            }
          : {
              name: 'locationScopeId',
              label: 'Location',
              kind: 'select',
              required: true,
              options: loc.options,
              searchable: true,
              hidden: (v) => v.scopeType !== 'location',
            },
        { name: 'validFrom', label: 'Valid from', kind: 'date' },
        { name: 'validTo', label: 'Valid to', kind: 'date' },
      ]}
      initialValues={{
        roleCode: '',
        scopeType: 'global',
        scopeId: '',
        locationScopeId: '',
        validFrom: '',
        validTo: '',
      }}
      submitLabel="Assign"
      onSubmit={async ({ locationScopeId, ...v }) => {
        const body = v.scopeType === 'location' ? { ...v, scopeId: locationScopeId } : v;
        await api.access.assignRole(userId, body);
        notifySuccess(`Role ${String(v.roleCode)} assigned.`);
        await invalidate(['access', 'users']);
      }}
    />
  );
}
