-- 0014 Widen the idempotency scope (actor + method + path). Long Field/Store routes overflowed varchar(120).
ALTER TABLE intg.idempotency_key ALTER COLUMN scope TYPE varchar(400);
