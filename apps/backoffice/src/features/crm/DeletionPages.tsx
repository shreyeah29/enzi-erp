import { Alert, Button, Select, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  FormDrawer,
  formatDateTime,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { options, useInvalidate } from '../org/hooks.js';
import { type DeletionRequest, useCrmApi } from './api.js';

const MANAGE = 'crm.privacy.deletion.manage';

export function DeletionRequestsPage() {
  const crm = useCrmApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['crm', 'deletions', filter], queryFn: () => crm.deletions(filter) });
  const columns: Column<DeletionRequest>[] = [
    { key: 'customerNo', header: 'Customer', accessor: (r) => r.customerNo ?? '' },
    {
      key: 'requestedAt',
      header: 'Requested',
      render: (r) => formatDateTime(r.requestedAt),
      accessor: (r) => r.requestedAt,
    },
    { key: 'requestChannel', header: 'Channel', render: (r) => humanize(r.requestChannel) },
    {
      key: 'verificationMethod',
      header: 'Verified by',
      render: (r) => humanize(r.verificationMethod),
      accessor: (r) => r.verificationMethod,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Deletion requests"
      description="Customer data deletion: verify identity, then anonymise (spec §13.4, AC-47)."
      label="Deletion requests"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/customers/deletion-requests/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(['received', 'verified', 'completed', 'rejected'], humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function DeletionRequestDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const crm = useCrmApi();
  const q = useQuery({ queryKey: ['crm', 'deletion', id], queryFn: () => crm.deletion(id) });
  return <QueryState query={q}>{(d) => <DeletionView d={d} />}</QueryState>;
}

function DeletionView({ d }: { d: DeletionRequest }) {
  const crm = useCrmApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const allowed = new Set(d.allowedActions ?? []);
  const manage = can(MANAGE);
  const [verifying, setVerifying] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const otp = useAction(() => crm.sendDeletionOtp(d.id), {
    success: 'A code was sent to the customer’s phone.',
  });
  const execute = useAction(() => crm.executeDeletion(d.id), {
    success: 'Customer anonymised.',
    invalidate: [['crm']],
  });
  return (
    <Stack>
      <PageHeader
        title={`Deletion request ${d.customerNo ?? ''}`}
        description={`Received via ${humanize(d.requestChannel).toLowerCase()}`}
        actions={
          <>
            <StatusBadge status={d.status} />
            {manage && allowed.has('verify') && (
              <>
                <Button
                  size="xs"
                  variant="light"
                  loading={otp.isPending}
                  onClick={() => otp.mutate(undefined, { onSuccess: (r) => setChallengeId(r.challengeId) })}
                >
                  Send OTP
                </Button>
                <Button size="xs" onClick={() => setVerifying(true)}>
                  Verify identity
                </Button>
              </>
            )}
            {manage && allowed.has('execute') && (
              <Button
                size="xs"
                color="red"
                loading={execute.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: 'Anonymise this customer?',
                      message:
                        'Personal data is anonymised, the membership is closed and live points are forfeited. This cannot be undone.',
                      confirmLabel: 'Anonymise',
                      danger: true,
                    })
                  )
                    execute.mutate(undefined);
                }}
              >
                Execute deletion
              </Button>
            )}
            {manage && allowed.has('reject') && (
              <Button size="xs" variant="light" color="red" onClick={() => setRejecting(true)}>
                Reject
              </Button>
            )}
            <BackButton to="/customers/deletion-requests" />
          </>
        }
      />
      <InfoGrid
        items={[
          [
            'Customer',
            <Link key="c" to="/customers/list/$id" params={{ id: d.customerId }}>
              {d.customerNo ?? 'Open'}
            </Link>,
          ],
          ['Requested', formatDateTime(d.requestedAt)],
          [
            'Verified',
            d.verifiedAt ? `${formatDateTime(d.verifiedAt)} · ${humanize(d.verificationMethod)}` : null,
          ],
          ['Completed', formatDateTime(d.completedAt)],
        ]}
      />
      {d.note && <Text fz="sm">Note: {d.note}</Text>}
      {d.rejectedReason && <Alert color="gray">Rejected: {d.rejectedReason}</Alert>}
      {d.retainedFieldsNote && <Alert color="blue">{d.retainedFieldsNote}</Alert>}
      <FormDrawer
        opened={verifying}
        onClose={() => setVerifying(false)}
        title="Verify identity"
        fields={[
          {
            name: 'method',
            label: 'Method',
            kind: 'select',
            required: true,
            options: options(['otp', 'document', 'in_person'], humanize),
          },
          {
            name: 'code',
            label: 'OTP code',
            required: true,
            description: challengeId ? undefined : 'Send the OTP first.',
            hidden: (v) => v.method !== 'otp',
          },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ method: challengeId ? 'otp' : 'document', code: '', note: '' }}
        submitLabel="Verify"
        onSubmit={async (v) => {
          await crm.verifyDeletion(d.id, {
            ...v,
            ...(v.method === 'otp' && challengeId ? { otpChallengeId: challengeId } : {}),
          });
          notifySuccess('Identity verified.');
          await invalidate(['crm']);
        }}
      />
      <FormDrawer
        opened={rejecting}
        onClose={() => setRejecting(false)}
        title="Reject deletion request"
        fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
        initialValues={{ reason: '' }}
        submitLabel="Reject"
        onSubmit={async (v) => {
          await crm.rejectDeletion(d.id, String(v.reason));
          notifySuccess('Request rejected.');
          await invalidate(['crm']);
        }}
      />
    </Stack>
  );
}
