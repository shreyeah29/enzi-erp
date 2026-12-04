import { HealthResponse } from '@enzi/contracts';

/** Every response is parsed against the shared contract, so API drift fails loudly (spec §7.2). */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch('/api/v1/health', signal ? { signal } : {});
  return HealthResponse.parse(await res.json());
}
