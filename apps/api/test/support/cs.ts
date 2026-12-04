import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import type { Harness } from './harness.js';

type User = { auth: Record<string, string> };

export const csApi = (p: string) => `/api/v1/admin/cs${p}`;

/** A CRM customer created through the Back Office endpoint; returns its id. */
export async function customer(
  h: Harness,
  crmManager: User,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const phone = `+919${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
  const res = await h
    .http()
    .post('/api/v1/admin/crm/customers')
    .set(crmManager.auth)
    .send({ phone, firstName: 'Meera', lastName: 'Iyer', email: `${phone.slice(1)}@mail.test`, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

/** Upload and confirm a small file as `user`; returns the file id. */
export async function upload(h: Harness, user: User): Promise<string> {
  const f = await h
    .http()
    .post('/api/v1/admin/files')
    .set(user.auth)
    .send({ originalName: 'parcel.jpg', mimeType: 'image/jpeg', sizeBytes: 3, retentionClass: 'photo_2y' })
    .expect(201);
  const u = new URL(f.body.uploadUrl);
  await h
    .http()
    .put(u.pathname + u.search)
    .set('content-type', 'application/octet-stream')
    .send(Buffer.from([0xff, 0xd8, 0xff]))
    .expect(204);
  await h.http().post(`/api/v1/admin/files/${f.body.file.id}/confirm`).set(user.auth).expect(200);
  return f.body.file.id as string;
}

/** Outbox events published for a case. */
export async function caseEvents(h: Harness, caseId: string) {
  const rows = await h.db.query<{ event_type: string; payload: Record<string, unknown> }>(
    `SELECT event_type, payload FROM intg.outbox_event WHERE aggregate_type = 'cs.case' AND aggregate_id = $1 ORDER BY occurred_at`,
    [caseId],
  );
  return rows;
}
