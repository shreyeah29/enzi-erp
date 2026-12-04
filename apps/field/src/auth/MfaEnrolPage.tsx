import {
  Alert,
  Button,
  Center,
  Code,
  CopyButton,
  Group,
  Loader,
  Paper,
  QRCode,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../api/ApiProvider.js';
import { isApiError } from '../api/client.js';
import { describeError } from '../components/notify.js';
import { useAuth } from './AuthProvider.js';

/** MFA enrolment: show the otpauth QR code and secret, then confirm with a code (spec §7.7, §11.1). */
export function MfaEnrolPage() {
  const api = useApi();
  const { completeMfaEnrolment, logout } = useAuth();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enrol = useQuery({
    queryKey: ['mfa-enrol'],
    queryFn: () => api.auth.mfaEnrol(),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code shown in your authenticator app.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await completeMfaEnrolment(code);
    } catch (err) {
      if (isApiError(err) && err.code === 'MFA_INVALID')
        setError('That code is not correct. Try the current one.');
      else {
        const d = describeError(err);
        setError(d.code ? `${d.title} (${d.code})` : d.title);
      }
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh" bg="gray.0">
      <Paper withBorder shadow="sm" p="lg" w="100%" maw={440} m="md" component="main">
        <form onSubmit={submit} noValidate>
          <Stack>
            <div>
              <Title order={1} fz="h2">
                Set up two-factor authentication
              </Title>
              <Text c="dimmed" fz="sm">
                Your role needs a second factor. Scan the code with an authenticator app (Google
                Authenticator, Microsoft Authenticator, 1Password), then enter the 6-digit code it shows.
              </Text>
            </div>
            {enrol.isPending && <Loader aria-label="Loading" />}
            {enrol.isError && (
              <Alert color="red" role="alert" title="Could not start enrolment">
                {describeError(enrol.error).title}
              </Alert>
            )}
            {enrol.data && (
              <>
                <Center>
                  <QRCode value={enrol.data.otpauthUri} size={180} aria-label="Authenticator QR code" />
                </Center>
                <Stack gap={4}>
                  <Text fz="xs" c="dimmed">
                    Cannot scan? Enter this secret manually:
                  </Text>
                  <Group gap="xs" wrap="nowrap">
                    <Code data-testid="mfa-secret" fz="sm">
                      {enrol.data.secret}
                    </Code>
                    <CopyButton value={enrol.data.secret}>
                      {({ copied, copy }) => (
                        <Button size="compact-xs" variant="light" onClick={copy}>
                          {copied ? 'Copied' : 'Copy'}
                        </Button>
                      )}
                    </CopyButton>
                  </Group>
                  <Text fz="xs" c="dimmed" style={{ wordBreak: 'break-all' }}>
                    {enrol.data.otpauthUri}
                  </Text>
                </Stack>
              </>
            )}
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
            <TextInput
              label="Authentication code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.currentTarget.value.replace(/\D/g, ''))}
            />
            <Group justify="space-between">
              <Button variant="subtle" onClick={() => void logout()}>
                Sign out
              </Button>
              <Button type="submit" loading={busy} disabled={!enrol.data}>
                Confirm
              </Button>
            </Group>
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
