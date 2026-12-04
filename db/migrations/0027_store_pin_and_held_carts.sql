-- 0027: ENZI Store gaps.
--   1. Staff PIN credential (spec §7.7, §13.2): a 6-digit PIN (argon2id hash in iam."user".pin_hash, column from 0002)
--      used only on a registered, non-revoked POS device in a store the user's role covers. Five consecutive wrong
--      PINs lock the PIN (not the whole account); setting a new PIN (by the user or an IT admin) unlocks it.
--      Sessions started by PIN are bound to the device (iam.refresh_token.device_id, column from 0002).
--   2. Held carts (§10.4 cart, hold and recall): a cart can be parked while the cashier serves the next customer and
--      recalled later in the same session. Held carts are abandoned with the other open carts when the session closes.

-- ---------- 1. staff PIN ----------
ALTER TABLE iam."user" ADD COLUMN IF NOT EXISTS pin_failed_attempts smallint NOT NULL DEFAULT 0;
ALTER TABLE iam."user" ADD COLUMN IF NOT EXISTS pin_locked_at timestamptz;
ALTER TABLE iam."user" ADD COLUMN IF NOT EXISTS pin_set_at timestamptz;
CREATE INDEX IF NOT EXISTS refresh_token_device_idx ON iam.refresh_token (device_id) WHERE device_id IS NOT NULL;

-- ---------- 2. held carts ----------
ALTER TABLE pos.sale ADD COLUMN IF NOT EXISTS held_at timestamptz;
ALTER TABLE pos.sale ADD COLUMN IF NOT EXISTS held_by uuid REFERENCES iam."user"(id);
ALTER TABLE pos.sale ADD COLUMN IF NOT EXISTS hold_note varchar(80);
CREATE INDEX IF NOT EXISTS sale_held_idx ON pos.sale (session_id) WHERE status = 'cart' AND held_at IS NOT NULL;
