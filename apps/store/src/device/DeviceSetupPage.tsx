import {
  Alert,
  Button,
  Center,
  Paper,
  PasswordInput,
  SegmentedControl,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useMemo, useState } from 'react';
import { useApi } from '../api/ApiProvider.js';
import type { Me, Register } from '../api/types.js';
import { useAuth } from '../auth/AuthProvider.js';
import { describeError } from '../components/notify.js';
import { useDevice } from './DeviceProvider.js';
import type { DeviceMode } from './deviceStore.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Locations the user works at (location-scoped role assignments), for labels and the handheld choice. */
function userLocations(me: Me | null): { id: string; label: string }[] {
  const out = new Map<string, string>();
  for (const r of me?.roles ?? [])
    if (r.scopeType === 'location' && r.scopeId) out.set(r.scopeId, r.scopeCode ?? r.scopeId.slice(0, 8));
  return [...out].map(([id, label]) => ({ id, label }));
}

/**
 * Device set-up (spec §10.2, §10.4 Shell, §10.11 "device enrolment ≤ 5 minutes by IT"). IT enrols the till PC in the
 * Back Office (Admin › Devices) and binds it to a register; the one-time device token is entered here once. The
 * handheld / tablet only picks its location.
 */
export function DeviceSetupPage() {
  const api = useApi();
  const { me, can, logout } = useAuth();
  const { enrol } = useDevice();
  const canTill = can('pos.register.view');
  const [mode, setMode] = useState<DeviceMode>(canTill ? 'till' : 'handheld');
  const [registerId, setRegisterId] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const registers = useQuery({
    queryKey: ['pos', 'registers'],
    queryFn: () => api.pos.registers(),
    enabled: canTill,
  });
  const mine = useMemo(() => userLocations(me), [me]);
  const labelOf = (id: string) => mine.find((l) => l.id === id)?.label ?? `Location ${id.slice(0, 8)}`;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === 'till') {
      const reg = registers.data?.find((r) => r.id === registerId);
      if (!reg) return setError('Choose the register this till is.');
      if (token.trim().length < 16)
        return setError('Enter the device token IT gave you when this PC was enrolled.');
      enrol({
        mode,
        registerId: reg.id,
        registerCode: reg.code,
        locationId: reg.locationId,
        locationLabel: labelOf(reg.locationId),
        deviceToken: token.trim(),
      });
      return;
    }
    if (!locationId || !UUID.test(locationId)) return setError('Choose the location this device works at.');
    enrol({ mode, locationId, locationLabel: labelOf(locationId) });
  };

  const registerOptions = (registers.data ?? []).map((r: Register) => ({
    value: r.id,
    label: `${r.code}${r.name ? ` · ${r.name}` : ''} (${labelOf(r.locationId)})`,
    disabled: r.status !== 'active',
  }));

  return (
    <Center mih="100vh" bg="gray.0">
      <Paper withBorder shadow="sm" p="lg" w="100%" maw={480} m="md" component="main">
        <form onSubmit={submit} noValidate>
          <Stack>
            <div>
              <Title order={1} fz="h2">
                Set up this device
              </Title>
              <Text c="dimmed" fz="sm">
                Signed in as {me?.displayName}. This is done once per device.
              </Text>
            </div>
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
            <SegmentedControl
              value={mode}
              onChange={(v) => setMode(v as DeviceMode)}
              data={[
                { value: 'till', label: 'Till (register)', disabled: !canTill },
                { value: 'handheld', label: 'Handheld or tablet' },
              ]}
            />
            {mode === 'till' ? (
              <>
                {registers.isError && (
                  <Alert color="red" role="alert">
                    {describeError(registers.error).title}
                  </Alert>
                )}
                <Select
                  label="Register"
                  placeholder={registers.isPending ? 'Loading registers…' : 'Choose the register'}
                  data={registerOptions}
                  value={registerId}
                  onChange={setRegisterId}
                  nothingFoundMessage="No registers at your stores"
                  required
                />
                <PasswordInput
                  label="Device token"
                  description="Shown once to IT when this till PC was enrolled (Back Office › Admin › Devices)."
                  value={token}
                  onChange={(e) => setToken(e.currentTarget.value)}
                  autoComplete="off"
                  required
                />
              </>
            ) : mine.length ? (
              <Select
                label="Location"
                data={mine.map((l) => ({ value: l.id, label: l.label }))}
                value={locationId}
                onChange={setLocationId}
                required
              />
            ) : (
              <TextInput
                label="Location ID"
                description="Your account is not tied to one store; enter the location ID from the Back Office."
                value={locationId ?? ''}
                onChange={(e) => setLocationId(e.currentTarget.value.trim())}
                required
              />
            )}
            <Button type="submit">Save device set-up</Button>
            <Button variant="subtle" onClick={() => void logout()}>
              Sign out
            </Button>
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
