import { SetMetadata } from '@nestjs/common';

export const PUBLIC_KEY = 'enzi:public';
export const PERMISSION_KEY = 'enzi:permission';
export const ALLOW_MFA_PENDING_KEY = 'enzi:allow-mfa-pending';

/** No authentication (health, login, inbound webhooks with their own signature checks). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/**
 * The caller must hold this permission in at least one scope. Scope against the specific document (legal entity /
 * location) is then checked in the service with AccessService.assert (spec §7.7).
 */
export const RequirePermission = (...codes: string[]) => SetMetadata(PERMISSION_KEY, codes);

/** Endpoints a user may call before completing MFA enrolment. */
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING_KEY, true);
