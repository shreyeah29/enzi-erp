import {
  Alert,
  Anchor,
  Button,
  Center,
  Paper,
  PasswordInput,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { type FormEvent, useState } from 'react';
import { isApiError } from '../api/client.js';
import { describeError } from '../components/notify.js';
import { useDevice } from '../device/DeviceProvider.js';
import { useAuth } from './AuthProvider.js';
import { PinLoginPage } from './PinLoginPage.js';

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'The email or password is not correct.',
  ACCOUNT_LOCKED: 'This account is locked. Ask an IT administrator to unlock it.',
  ACCOUNT_INACTIVE: 'This account is not active. Ask an IT administrator.',
  MFA_INVALID: 'The authentication code is not correct. Try the current code from your app.',
};

/**
 * Sign-in (spec §7.7, §10.4 Shell, §13.2). On an enrolled till (it holds a device token) staff sign in with their
 * 6-digit PIN, which works only on a registered device in a store their role covers. Email and password (then TOTP
 * when the API answers MFA_REQUIRED) stay for device set-up, a first sign-in before a PIN is set, and handhelds
 * without a device token.
 */
export function LoginPage() {
  const { device } = useDevice();
  const [usePassword, setUsePassword] = useState(false);
  if (device?.deviceToken && !usePassword) return <PinLoginPage onUsePassword={() => setUsePassword(true)} />;
  return <PasswordLoginPage {...(device?.deviceToken ? { onUsePin: () => setUsePassword(false) } : {})} />;
}

function PasswordLoginPage({ onUsePin }: { onUsePin?: () => void }) {
  const { login, notice } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [step, setStep] = useState<'password' | 'totp'>('password');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (step === 'totp' && !/^\d{6}$/.test(totp)) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setBusy(true);
    try {
      await login(email.trim(), password, step === 'totp' ? totp : undefined);
    } catch (err) {
      if (isApiError(err) && err.code === 'MFA_REQUIRED') {
        setStep('totp');
        setTotp('');
      } else if (isApiError(err) && MESSAGES[err.code]) {
        setError(MESSAGES[err.code]!);
        if (err.code === 'MFA_INVALID') setTotp('');
      } else {
        const d = describeError(err);
        setError(d.code ? `${d.title} (${d.code})` : d.title);
      }
    } finally {
      setBusy(false);
    }
  };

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
                {step === 'password' ? 'Sign in with your work account' : 'Two-factor authentication'}
              </Text>
            </div>
            {notice && step === 'password' && (
              <Alert color="yellow" role="status">
                {notice}
              </Alert>
            )}
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
            {step === 'password' ? (
              <>
                <TextInput
                  label="Email"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.currentTarget.value)}
                  data-autofocus
                  autoFocus
                />
                <PasswordInput
                  label="Password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.currentTarget.value)}
                />
              </>
            ) : (
              <>
                <Text fz="sm">Enter the 6-digit code from your authenticator app for {email}.</Text>
                <TextInput
                  label="Authentication code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  required
                  autoFocus
                  value={totp}
                  onChange={(e) => setTotp(e.currentTarget.value.replace(/\D/g, ''))}
                />
              </>
            )}
            <Button type="submit" loading={busy} disabled={!email || !password}>
              {step === 'password' ? 'Sign in' : 'Verify'}
            </Button>
            {step === 'password' && onUsePin && (
              <Anchor component="button" type="button" fz="sm" onClick={onUsePin}>
                Sign in with your PIN
              </Anchor>
            )}
            {step === 'totp' && (
              <Anchor
                component="button"
                type="button"
                fz="sm"
                onClick={() => {
                  setStep('password');
                  setError(null);
                }}
              >
                Use a different account
              </Anchor>
            )}
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
