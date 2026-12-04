import { Button, Group, TextInput } from '@mantine/core';
import { type FormEvent, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { isApiError } from '../../api/client.js';
import type { SkuInfo } from '../../api/module-types.js';
import { describeError } from '../../components/index.js';

/**
 * Adds a SKU to a line list by scanning or typing its barcode (PIM barcode lookup). Scanners send Enter, which
 * submits. Not a <form>: it sits inside the create pages' own layout.
 */
export function SkuScanInput({ onSku }: { onSku: (sku: SkuInfo) => void }) {
  const api = useApi();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const add = async (e?: FormEvent) => {
    e?.preventDefault();
    const v = value.trim();
    if (!v) return;
    setBusy(true);
    setError(null);
    try {
      onSku(await api.pim.skuByBarcode(v));
      setValue('');
    } catch (err) {
      setError(isApiError(err) && err.status === 404 ? `No SKU has barcode ${v}.` : describeError(err).title);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group align="flex-end" gap="xs">
      <TextInput
        size="xs"
        label="Barcode"
        placeholder="Scan or type a barcode"
        w={240}
        value={value}
        error={error}
        onChange={(e) => setValue(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void add(e);
        }}
      />
      <Button size="xs" variant="light" loading={busy} onClick={() => void add()}>
        Add SKU
      </Button>
    </Group>
  );
}

export const skuLabel = (s: Pick<SkuInfo, 'skuCode' | 'styleName' | 'colourName' | 'sizeCode'>) =>
  `${s.skuCode} · ${s.styleName} · ${s.colourName} · ${s.sizeCode}`;
