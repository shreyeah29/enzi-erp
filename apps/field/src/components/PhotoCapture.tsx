import { Badge, Button, Group, Stack, Text } from '@mantine/core';
import { IconCamera, IconRefresh } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../api/ApiProvider.js';
import { newIdempotencyKey } from '../api/client.js';
import type { UploadChannel } from '../api/endpoints.js';
import type { FileObject } from '../api/types.js';
import { addPending, listPending, type PendingPhoto, removePending } from '../drafts/photoQueue.js';
import { describeError } from './notify.js';

export interface PhotoCaptureProps {
  /** Queue owner, for example `qa:<inspectionId>`. */
  owner: string;
  channel: UploadChannel;
  retentionClass?: string;
  /** Called after the bytes are stored; attach the file to the record here (same Idempotency-Key). */
  onUploaded: (file: FileObject, photo: PendingPhoto) => Promise<void>;
  label?: string;
  disabled?: boolean;
}

/**
 * Camera button (spec §12.1 "Evidence capture inline"). The photo is queued on the device first, then uploaded
 * (intent, PUT, confirm) and attached; failures stay in the queue with their key and can be retried.
 */
export function PhotoCapture({
  owner,
  channel,
  retentionClass,
  onUploaded,
  label = 'Take photo',
  disabled,
}: PhotoCaptureProps) {
  const api = useApi();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingPhoto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;

  const refresh = useCallback(async () => setPending(await listPending(owner)), [owner]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const process = useCallback(
    async (p: PendingPhoto) => {
      const file = await api.upload(p.blob, p.name, channel, p.key, retentionClass);
      await onUploadedRef.current(file, p);
      await removePending(p.id);
    },
    [api, channel, retentionClass],
  );

  const runAll = useCallback(
    async (items: PendingPhoto[]) => {
      setBusy(true);
      setError(null);
      try {
        for (const p of items) await process(p);
      } catch (e) {
        const d = describeError(e);
        setError(
          `${d.title}${d.code ? ` (${d.code})` : ''}. The photo is saved on this device; retry when online.`,
        );
      } finally {
        setBusy(false);
        await refresh();
      }
    },
    [process, refresh],
  );

  const onFiles = async (files: FileList | null) => {
    const list = files ? Array.from(files) : [];
    if (input.current) input.current.value = '';
    if (!list.length) return;
    const items: PendingPhoto[] = list.map((f) => ({
      id: newIdempotencyKey(),
      owner,
      blob: f,
      name: f.name || `photo-${Date.now()}.jpg`,
      type: f.type,
      capturedAt: new Date().toISOString(),
      key: newIdempotencyKey(),
    }));
    for (const p of items) await addPending(p);
    await refresh();
    await runAll(items);
  };

  return (
    <Stack gap="xs">
      <input
        ref={input}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        data-testid={`photo-input-${owner}`}
        aria-label={label}
        onChange={(e) => void onFiles(e.currentTarget.files)}
      />
      <Group>
        <Button
          leftSection={<IconCamera size={18} />}
          onClick={() => input.current?.click()}
          loading={busy}
          disabled={disabled}
          variant="light"
        >
          {label}
        </Button>
        {pending.length > 0 && !busy && (
          <Button
            leftSection={<IconRefresh size={18} />}
            variant="subtle"
            onClick={() => void runAll(pending)}
            disabled={disabled}
          >
            Upload {pending.length} waiting
          </Button>
        )}
      </Group>
      {pending.length > 0 && (
        <Group gap="xs">
          <Badge color="yellow" variant="light">
            {pending.length} photo{pending.length === 1 ? '' : 's'} waiting to upload
          </Badge>
        </Group>
      )}
      {error && (
        <Text c="red" fz="sm" role="alert">
          {error}
        </Text>
      )}
    </Stack>
  );
}
