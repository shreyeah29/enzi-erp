import { Alert, Badge, Button, Card, Checkbox, Group, Stack, Text, TextInput, Title } from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { ConsentIn, MemberSummary, OtpChallenge, Sale } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, rupees } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';

export const PHONE_RE = /^(\+[1-9]\d{6,14}|[6-9]\d{9})$/;
export const memberKey = (phone: string | undefined) => ['crm', 'member', phone] as const;

/** The member summary of the attached customer (null when not a member or unknown). */
export function useMember(phone: string | undefined, enabled: boolean) {
  const api = useApi();
  const { can } = useAuth();
  return useQuery({
    queryKey: memberKey(phone),
    queryFn: () => api.crm.memberSummary(phone!),
    enabled: enabled && !!phone && can('crm.member.view'),
    retry: false,
  });
}

/**
 * Customer panel (spec §10.4, §6.7, §6.11): attach the customer by phone (created with consent if new; members get
 * member prices), member badge and points, and store membership enrolment with an OTP to the customer's phone.
 */
export function CustomerPanel({
  sale,
  phone,
  onPhone,
  locked,
}: {
  sale: Sale;
  phone: string | undefined;
  onPhone: (phone: string) => void;
  /** Tenders exist: the customer cannot change (the API refuses it too). */
  locked: boolean;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const [input, setInput] = useState(phone ?? '');
  const [firstName, setFirstName] = useState('');
  const [consent, setConsent] = useState(true);
  const attach = useIdempotentAction((_k: string, p: string) =>
    api.pos.setCustomer(sale.id, {
      phone: p,
      ...(firstName.trim() ? { firstName: firstName.trim() } : {}),
      consents: [{ channel: 'whatsapp', purpose: 'transactional', granted: consent }],
    }),
  );
  const member = useMember(phone, !!sale.customerId);
  const credit = useStoreCredit(sale.customerId);

  const onAttach = async (e: FormEvent) => {
    e.preventDefault();
    const p = input.trim();
    if (!PHONE_RE.test(p)) return;
    try {
      const s = await attach.run(p);
      qc.setQueryData(['pos', 'sale', sale.id], s);
      onPhone(p);
    } catch {
      // shown inline
    }
  };

  return (
    <Card withBorder padding="sm">
      <Title order={2} fz="h5" mb="xs">
        Customer
      </Title>
      {!sale.customerId ? (
        <form onSubmit={onAttach}>
          <Stack gap="xs">
            <TextInput
              label="Phone"
              placeholder="10-digit mobile"
              inputMode="tel"
              value={input}
              onChange={(e) => setInput(e.currentTarget.value)}
              error={
                input && !PHONE_RE.test(input.trim()) ? 'Enter a 10-digit Indian mobile or +E.164' : null
              }
              disabled={locked}
            />
            <TextInput
              label="First name (new customers)"
              value={firstName}
              onChange={(e) => setFirstName(e.currentTarget.value)}
              disabled={locked}
            />
            <Checkbox
              label="Customer agrees to receive receipts on WhatsApp"
              checked={consent}
              onChange={(e) => setConsent(e.currentTarget.checked)}
              disabled={locked}
            />
            <ActionError error={attach.error} />
            <Button type="submit" loading={attach.busy} disabled={locked || !PHONE_RE.test(input.trim())}>
              Attach customer
            </Button>
            {locked && (
              <Text fz="xs" c="dimmed">
                Remove the tenders to change the customer.
              </Text>
            )}
          </Stack>
        </form>
      ) : (
        <Stack gap="xs">
          <Group gap="xs">
            <Text fw={600}>
              {member.data
                ? [member.data.customer.firstName, member.data.customer.lastName].filter(Boolean).join(' ') ||
                  member.data.customer.customerNo
                : 'Customer attached'}
            </Text>
            {phone && (
              <Text fz="sm" c="dimmed">
                {phone}
              </Text>
            )}
          </Group>
          {credit !== null && <Text fz="sm">Store credit {rupees(credit)}</Text>}
          {member.data?.membership ? (
            <>
              <Group gap="xs">
                <Badge color="yellow">
                  ★ Member ({member.data.membership.tierName}
                  {member.data.membership.isFoundingMember ? ', founding' : ''})
                </Badge>
                {sale.isMemberPriced && <Badge color="green">Member price applied ✔</Badge>}
              </Group>
              <Text fz="sm">Points {member.data.points?.points.toLocaleString('en-IN') ?? 0}</Text>
            </>
          ) : (
            phone &&
            member.isFetched && (
              <EnrolMember sale={sale} phone={phone} summary={member.data ?? null} locked={locked} />
            )
          )}
        </Stack>
      )}
    </Card>
  );
}

/** Store enrolment (§6.11): OTP to the customer's phone, then the membership; the cart is repriced at member prices. */
function EnrolMember({
  sale,
  phone,
  summary,
  locked,
}: {
  sale: Sale;
  phone: string;
  summary: MemberSummary | null;
  locked: boolean;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const { can } = useAuth();
  const device = useEnrolledDevice();
  const [challenge, setChallenge] = useState<OtpChallenge | null>(null);
  const [code, setCode] = useState('');
  const [firstName, setFirstName] = useState(summary?.customer.firstName ?? '');
  const [marketing, setMarketing] = useState(false);
  const otp = useIdempotentAction(() => api.crm.enrolOtp(phone));
  const enrol = useIdempotentAction((key: string) => {
    const consents: ConsentIn[] = [
      { channel: 'whatsapp', purpose: 'transactional', granted: true },
      { channel: 'whatsapp', purpose: 'marketing', granted: marketing },
    ];
    return api.crm.enrol(
      {
        phone,
        challengeId: challenge!.challengeId,
        code,
        ...(firstName.trim() ? { firstName: firstName.trim() } : {}),
        locationId: device.locationId,
        consents,
      },
      key,
    );
  });
  const reprice = useIdempotentAction((_k: string, customerId: string) =>
    api.pos.setCustomer(sale.id, { customerId }),
  );

  if (!can('crm.member.enrol')) return null;
  if (!challenge)
    return (
      <Stack gap="xs">
        <Text fz="sm" c="dimmed">
          Not a member yet.
        </Text>
        <ActionError error={otp.error} />
        <Button
          variant="light"
          loading={otp.busy}
          onClick={() =>
            void otp
              .run()
              .then(setChallenge)
              .catch(() => undefined)
          }
        >
          Enrol as member (send OTP)
        </Button>
      </Stack>
    );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const s = await enrol.run();
      qc.setQueryData(memberKey(phone), s);
      notifySuccess(`Member ${s.membership?.memberNo ?? ''} enrolled.`, 'Enrolled');
      if (!locked) {
        const repriced = await reprice.run(s.customer.id);
        qc.setQueryData(['pos', 'sale', sale.id], repriced);
      }
    } catch {
      // shown inline
    }
  };

  return (
    <form onSubmit={submit}>
      <Stack gap="xs">
        <Alert color="blue">An OTP was sent to {phone}. Ask the customer for the code.</Alert>
        <TextInput
          label="OTP code"
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.currentTarget.value.replace(/\D/g, ''))}
        />
        <TextInput
          label="First name"
          value={firstName}
          onChange={(e) => setFirstName(e.currentTarget.value)}
        />
        <Checkbox
          label="Customer agrees to marketing messages on WhatsApp"
          checked={marketing}
          onChange={(e) => setMarketing(e.currentTarget.checked)}
        />
        <ActionError error={enrol.error ?? reprice.error} />
        <Button type="submit" loading={enrol.busy || reprice.busy} disabled={!/^\d{6}$/.test(code)}>
          Enrol
        </Button>
      </Stack>
    </form>
  );
}

/** The customer's store-credit balance from RTN; null when RTN is not installed or the user may not see it. */
export function useStoreCredit(customerId: string | null) {
  const api = useApi();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: ['rtn', 'store-credit', customerId],
    queryFn: () => api.rtn.storeCredit(customerId!),
    enabled: !!customerId && can('rtn.store_credit.view'),
    retry: false,
  });
  return q.data ? q.data.balance : null;
}
