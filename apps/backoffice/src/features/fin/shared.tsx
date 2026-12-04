import { Select } from '@mantine/core';
import { type ReactNode, useEffect, useState } from 'react';
import { useLegalEntityOptions } from '../org/hooks.js';

/**
 * Legal-entity filter used by every FIN screen (most FIN endpoints are per entity). Defaults to the first entity
 * the user can see.
 */
export function useEntityFilter(): {
  legalEntityId: string | null;
  currency: string | undefined;
  select: ReactNode;
  options: { value: string; label: string }[];
} {
  const le = useLegalEntityOptions();
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  useEffect(() => {
    if (!legalEntityId && le.options[0]) setLegalEntityId(le.options[0].value);
  }, [legalEntityId, le.options]);
  return {
    legalEntityId,
    currency: legalEntityId ? le.byId.get(legalEntityId)?.functionalCurrency : undefined,
    options: le.options,
    select: (
      <Select
        size="xs"
        label="Legal entity"
        data={le.options}
        value={legalEntityId}
        onChange={setLegalEntityId}
        allowDeselect={false}
        w={260}
      />
    ),
  };
}
