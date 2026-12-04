import {
  Alert,
  Anchor,
  Button,
  Center,
  Paper,
  PasswordInput,
  Select,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../api/ApiProvider.js';
import { isApiError } from '../api/client.js';
import { describeError } from '../components/notify.js';
import { useDevice } from '../device/DeviceProvider.js';
import { useAuth } from './AuthProvider.js';

const MESSAGES: Record<string, string> = {
  PIN_INVALID: 'The PIN is not correct.',
  PIN_LOCKED:
    'Your PIN is locked after 5 wrong attempts. Sign in with your email and password to set a new PIN, or ask IT to reset it.',
  PIN_STORE_NOT_ALLOWED: 'You have no role at this store, so your PIN does not work on this till.',
  ACCOUNT_INACTIVE: 'This account is not active. Ask an IT administrator.',
  DEVICE_NOT_REGISTERED: 'This device is not registered. Ask IT to set it up again.',
  DEVICE_REVOKED: 'This device has been revoked. Ask IT to set it up again.',
};

/**
 * Staff PIN sign-in on the registered till (spec §7.7, §13.2). The staff picker lists the people who can use a PIN on
 * this device (a PIN is set and a role covers this store); the PIN is 6 digits. The session is bound to this device.
 */
export function PinLoginPage({ onUsePassword }: { onUsePassword: () => void }) {
  const api = useApi();
  const { pinLogin, notice } = useAuth();
  const { device } = useDevice();
  const staff = useQuery({
    queryKey: ['auth', 'pin-staff'],
    queryFn: () => api.auth.pinStaff(),
    retry: false,
  });
  const [userId, setUserId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setError(null);
    if (!userId) {
      setError('Pick your name first.');
      return;
    }
    if (!/^\d{6}$/.test(pin)) {
      setError('Enter your 6-digit PIN.');
      return;
    }
    setBusy(true);
    try {
      await pinLogin(userId, pin);
    } catch (err) {
      setPin('');
      if (isApiError(err) && MESSAGES[err.code]) setError(MESSAGES[err.code]!);
      else {
        const d = describeError(err);
        setError(d.code ? `${d.title} (${d.code})` : d.title);
      }
      if (isApiError(err) && err.code === 'PIN_LOCKED') void staff.refetch();
    } finally {
      setBusy(false);
    }
  };

  const options = (staff.data ?? []).map((s) => ({ value: s.userId, label: s.displayName }));
  const staffError = staff.isError ? describeError(staff.error) : null;

  return (
    <Center mih="100vh" bg="gray.0">
      <Paper withBorder shadow="sm" p="lg" w="100%" maw={420} m="md" component="main">
        <form onSubmit={submit} noValidate>
          <Stack>
            <div>
              <Title order={1} fz="h2">
                ENZI Store
              </Title>
              <Text c="dimmed" fz="sm">
                Sign in with your PIN{device ? ` · ${device.locationLabel}` : ''}
                {device?.registerCode ? ` · Register ${device.registerCode}` : ''}
              </Text>
            </div>
            {notice && (
              <Alert color="yellow" role="status">
                {notice}
              </Alert>
            )}
            {staffError && (
              <Alert color="red" role="alert" title="Staff list not available">
                {(isApiError(staff.error) && MESSAGES[staff.error.code]) ||
                  (staffError.code ? `${staffError.title} (${staffError.code})` : staffError.title)}
              </Alert>
            )}
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
            <Select
              label="Staff"
              placeholder={staff.isPending ? 'Loading…' : 'Pick your name'}
              data={options}
              value={userId}
              onChange={(v) => {
                setUserId(v);
                setError(null);
              }}
              searchable
              nothingFoundMessage="No one with a PIN at this store"
            />
            <PasswordInput
              label="PIN"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              value={pin}
              onChange={(e) => setPin(e.currentTarget.value.replace(/\D/g, '').slice(0, 6))}
            />
            <Button type="submit" loading={busy} disabled={!userId || pin.length !== 6}>
              Sign in
            </Button>
            <Anchor component="button" type="button" fz="sm" onClick={onUsePassword}>
              Use email and password (set-up or first sign-in)
            </Anchor>
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
