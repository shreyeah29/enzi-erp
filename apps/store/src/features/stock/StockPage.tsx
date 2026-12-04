import { Stack } from '@mantine/core';
import { useState } from 'react';
import { PageTitle, ScanInput } from '../../components/ui.js';
import { useEnrolledDevice } from '../../device/DeviceProvider.js';
import { StockEnquiry } from './StockEnquiry.js';

/** Find stock (spec §12.2 "Stock" / handheld "Find stock", UI-12 store view, AC-30). */
export function StockPage() {
  const device = useEnrolledDevice();
  const [barcode, setBarcode] = useState<string | null>(null);
  return (
    <>
      <PageTitle title="Stock" />
      <Stack>
        <ScanInput label="Scan or enter a barcode" onScan={setBarcode} autoFocus button="Find" />
        {barcode && <StockEnquiry key={barcode} barcode={barcode} locationId={device.locationId} />}
      </Stack>
    </>
  );
}
