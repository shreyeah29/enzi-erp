import { uuidv7 } from '@enzi/domain-kernel';
import { uniq, type Harness } from './harness.js';

/** An employee row linked to a login, optionally reporting to another employee. */
export async function employee(
  h: Harness,
  legalEntityId: string,
  userId: string | null,
  managerEmployeeId: string | null = null,
  type: 'full_time' | 'contract' | 'per_visit_inspector' = 'full_time',
): Promise<string> {
  const id = uuidv7();
  await h.db.query(
    `INSERT INTO hr.employee (id, employee_no, legal_entity_id, user_id, full_name, personal_phone, personal_email,
       employment_type, country_code, manager_employee_id, start_date)
     VALUES ($1,$2,$3,$4,$5,'+919876543210','someone@example.com',$6,'IN',$7,'2026-01-01')`,
    [id, uniq('E'), legalEntityId, userId, `Emp ${uniq()}`, type, managerEmployeeId],
  );
  return id;
}

/** A confirmed (stored) receipt file, as if uploaded through /admin/files. */
export async function storedFile(h: Harness): Promise<string> {
  const id = uuidv7();
  await h.db.query(
    `INSERT INTO doc.file_object (id, storage_key, original_name, mime_type, size_bytes, retention_class, status)
     VALUES ($1,$2,'receipt.jpg','image/jpeg',5,'hr_record','stored')`,
    [id, `test/${id}/receipt.jpg`],
  );
  return id;
}

export async function fxRate(h: Harness, from: string, to: string, date: string, rate: string) {
  await h.db.query(
    `INSERT INTO org.fx_rate (id, from_currency, to_currency, rate_date, rate, rate_type, source)
     VALUES ($1,$2,$3,$4,$5,'reference','test') ON CONFLICT DO NOTHING`,
    [uuidv7(), from, to, date, rate],
  );
}

/** Place an employee at a location (attendance tests). */
export async function placeAt(h: Harness, employeeId: string, locationId: string) {
  await h.db.query(`UPDATE hr.employee SET location_id = $2 WHERE id = $1`, [employeeId, locationId]);
}
