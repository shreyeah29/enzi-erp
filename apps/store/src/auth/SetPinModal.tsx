import { Alert, Button, Modal, PasswordInput, Stack, Text } from '@mantine/core';
import { type FormEvent, useState } from 'react';
import { useApi } from '../api/ApiProvider.js';
import { isApiError } from '../api/client.js';
import { notifySuccess } from '../components/notify.js';
import { describeError } from '../components/notify.js';

const MESSAGES: Record<string, string> = {
  PASSWORD_INVALID: 'The current password is not correct.',
  PIN_TOO_SIMPLE: 'Choose a PIN that is not a repeated or sequential number.',
  PIN_SESSION_NOT_ALLOWED: 'Sign in with your email and password to change your PIN.',
};

const digits = (v: string) => v.replace(/\D/g, '').slice(0, 6);

/**
 * Set or change my till PIN (spec §7.7). Needs a password session and the current password; a new PIN also clears a
 * PIN lockout. IT can reset a PIN from the Back Office.
 */
export function SetPinModal({
  opened,
  onClose,
  onDone,
}: {
  opened: boolean;
  onClose: () => void;
  onDone?: () => void;
}) {
  const api = useApi();
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setPassword('');
    setPin('');
    setConfirm('');
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(pin)) return setError('The PIN must be 6 digits.');
    if (pin !== confirm) return setError('The two PINs do not match.');
    setBusy(true);
    try {
      await api.auth.setPin(password, pin);
      notifySuccess('Use it to sign in on this store’s tills.', 'PIN saved');
      reset();
      onDone?.();
      onClose();
    } catch (err) {
      if (isApiError(err) && MESSAGES[err.code]) setError(MESSAGES[err.code]!);
      else {
        const d = describeError(err);
        setError(d.code ? `${d.title} (${d.code})` : d.title);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={() => {
        reset();
        onClose();
      }}
      title="Set my till PIN"
    >
      <form onSubmit={submit} noValidate>
        <Stack>
          <Text fz="sm">
            Your 6-digit PIN signs you in on the registered tills of your store. Do not share it.
          </Text>
          {error && (
            <Alert color="red" role="alert">
              {error}
            </Alert>
          )}
          <PasswordInput
            label="Current password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
          />
          <PasswordInput
            label="New PIN"
            inputMode="numeric"
            autoComplete="off"
            value={pin}
            onChange={(e) => setPin(digits(e.currentTarget.value))}
          />
          <PasswordInput
            label="Repeat the PIN"
            inputMode="numeric"
            autoComplete="off"
            value={confirm}
            onChange={(e) => setConfirm(digits(e.currentTarget.value))}
          />
          <Button type="submit" loading={busy} disabled={!password || pin.length !== 6}>
            Save PIN
          </Button>
        </Stack>
      </form>
    </Modal>
  );
}
