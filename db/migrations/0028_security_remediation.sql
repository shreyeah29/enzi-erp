-- 0028: security remediation (docs/operations/SECURITY_REVIEW.md).
--   H1  doc.file.view: viewing attachments is a separate permission from uploading them; the subject's own module
--       permission and scope are checked in FilesService on top of it.
--   H2  SENSITIVE_ROLE_ASSIGN: assigning a role that carries a sensitive permission needs Founder approval.
--   M5  wf.approval_request.subject_hash: sha256 of the subject's state at request time, re-checked before execution.
--   M7  doc.file_object scanning / quarantined states (VirusScanPort).
--   M4  posted-document guard triggers, modelled on fin.journal_entry_guard (0010).

-- ---------- H1 ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:doc.file.view'), 'doc.file.view',
   'List attachments and download files (also needs view permission on the attached document)', false)
ON CONFLICT (code) DO NOTHING;
-- Every role that could upload could also list and download before; keep that, the subject check now narrows it.
INSERT INTO iam.role_permission (role_id, permission_id)
SELECT rp.role_id, (SELECT id FROM iam.permission WHERE code = 'doc.file.view')
FROM iam.role_permission rp JOIN iam.permission p ON p.id = rp.permission_id
WHERE p.code = 'doc.file.upload'
ON CONFLICT DO NOTHING;

-- ---------- H2 ----------
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:SENSITIVE_ROLE_ASSIGN'), 'SENSITIVE_ROLE_ASSIGN', 'ROLE',
   'Assigning a role that carries sensitive permissions (§11.3 "V A (sensitive roles)")', '{}', 100, true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:SENSITIVE_ROLE_ASSIGN:1'), p.id, 1, r.id, 72
FROM wf.approval_policy p, iam.role r WHERE p.code = 'SENSITIVE_ROLE_ASSIGN' AND r.code = 'FOUNDER'
ON CONFLICT (policy_id, step_no) DO NOTHING;

-- ---------- M5 ----------
ALTER TABLE wf.approval_request ADD COLUMN IF NOT EXISTS subject_hash char(64);

-- ---------- M7 ----------
ALTER TABLE doc.file_object DROP CONSTRAINT IF EXISTS file_object_status_check;
ALTER TABLE doc.file_object ADD CONSTRAINT file_object_status_check
  CHECK (status IN ('pending','scanning','stored','quarantined','purged'));

-- ---------- M4: posted-document guards (spec §13.7, SECURITY_REVIEW M4) ----------
-- Modelled on fin.journal_entry_guard (0010). Once a document reaches a final state (approved/posted, paid,
-- completed, confirmed, cancelled, voided) only the documented lifecycle transitions and the bookkeeping columns the
-- code writes after posting may change. Lines and insert-only records are immutable. DELETE of a posted row is never
-- allowed. Errors use SQLSTATE check_violation and the word "immutable", like the journal guard.

-- True when OLD and NEW differ in any column other than the allowed ones (and the row bookkeeping columns).
CREATE OR REPLACE FUNCTION public.enzi_changed_except(o jsonb, n jsonb, allowed text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (o - allowed - ARRAY['updated_at','updated_by','row_version'])
      IS DISTINCT FROM (n - allowed - ARRAY['updated_at','updated_by','row_version']);
$$;

-- Insert-only records (fin.supplier_payment, hr.payroll_result): no UPDATE or DELETE at all.
CREATE OR REPLACE FUNCTION public.enzi_insert_only_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable once recorded', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END $$;

-- fin.supplier_invoice. Lifecycle (modules/fin/ap.service.ts invoiceLifecycle): draft -> approved (approveInvoice);
-- approved|partially_paid -> partially_paid|paid (applySettlement); draft|approved -> cancelled (cancelInvoice);
-- partially_paid|paid -> approved (reopen). After approval only these change: status, amount_paid,
-- amount_credited, amount_written_off (applySettlement), hold, hold_reason (setHold). Cancelled is final.
CREATE OR REPLACE FUNCTION fin.supplier_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'Supplier invoice % is immutable', OLD.supplier_invoice_no USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  IF OLD.status = 'cancelled' AND public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW), ARRAY[]::text[]) THEN
    RAISE EXCEPTION 'Supplier invoice % is immutable (cancelled)', OLD.supplier_invoice_no USING ERRCODE = 'check_violation';
  END IF;
  IF public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW),
       ARRAY['status','amount_paid','amount_credited','amount_written_off','hold','hold_reason'])
     OR NOT (NEW.status = OLD.status
       OR (OLD.status = 'approved' AND NEW.status IN ('partially_paid','paid','cancelled'))
       OR (OLD.status = 'partially_paid' AND NEW.status IN ('paid','approved'))
       OR (OLD.status = 'paid' AND NEW.status = 'approved')) THEN
    RAISE EXCEPTION 'Supplier invoice % is immutable', OLD.supplier_invoice_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS supplier_invoice_guard ON fin.supplier_invoice;
CREATE TRIGGER supplier_invoice_guard BEFORE UPDATE OR DELETE ON fin.supplier_invoice
  FOR EACH ROW EXECUTE FUNCTION fin.supplier_invoice_guard();

-- fin.supplier_invoice_line: lines are written only at entry (ap.service.ts createInvoice); immutable once the
-- invoice has left draft.
CREATE OR REPLACE FUNCTION fin.supplier_invoice_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM fin.supplier_invoice WHERE id = OLD.invoice_id;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Lines of a % supplier invoice are immutable', st USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS supplier_invoice_line_guard ON fin.supplier_invoice_line;
CREATE TRIGGER supplier_invoice_line_guard BEFORE UPDATE OR DELETE ON fin.supplier_invoice_line
  FOR EACH ROW EXECUTE FUNCTION fin.supplier_invoice_line_guard();

-- fin.debit_note. Lifecycle (ap.service.ts debitNoteLifecycle): draft -> approved | cancelled. After approval only
-- amount_written_off changes (writeOffNote). Cancelled is final.
CREATE OR REPLACE FUNCTION fin.debit_note_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'Debit note % is immutable', OLD.debit_note_no USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  IF public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW),
       CASE WHEN OLD.status = 'approved' THEN ARRAY['amount_written_off'] ELSE ARRAY[]::text[] END) THEN
    RAISE EXCEPTION 'Debit note % is immutable', OLD.debit_note_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS debit_note_guard ON fin.debit_note;
CREATE TRIGGER debit_note_guard BEFORE UPDATE OR DELETE ON fin.debit_note
  FOR EACH ROW EXECUTE FUNCTION fin.debit_note_guard();

-- fin.payment_run. Lifecycle (payment-run.service.ts runLifecycle): approved -> exported | cancelled;
-- exported -> exported (re-export) | confirmed | cancelled. export() also sets export_file_id. Confirmed and
-- cancelled are final. Draft and pending_approval runs are still being prepared.
CREATE OR REPLACE FUNCTION fin.payment_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status NOT IN ('draft','pending_approval') THEN
      RAISE EXCEPTION 'Payment run % is immutable', OLD.run_no USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IN ('draft','pending_approval') THEN RETURN NEW; END IF;
  IF OLD.status IN ('confirmed','cancelled') THEN
    IF public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW), ARRAY[]::text[]) THEN
      RAISE EXCEPTION 'Payment run % is immutable (%)', OLD.run_no, OLD.status USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW), ARRAY['status','export_file_id'])
     OR NOT (NEW.status = OLD.status
       OR (OLD.status = 'approved' AND NEW.status IN ('exported','cancelled'))
       OR (OLD.status = 'exported' AND NEW.status IN ('confirmed','cancelled'))) THEN
    RAISE EXCEPTION 'Payment run % is immutable', OLD.run_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_run_guard ON fin.payment_run;
CREATE TRIGGER payment_run_guard BEFORE UPDATE OR DELETE ON fin.payment_run
  FOR EACH ROW EXECUTE FUNCTION fin.payment_run_guard();

-- fin.payment_run_line: once the run is approved, only confirm() moves an included line to paid or rejected
-- (payment-run.service.ts confirm). Lines of confirmed or cancelled runs are immutable. The bank snapshot is taken
-- by onDecided while the run is still pending_approval.
CREATE OR REPLACE FUNCTION fin.payment_run_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM fin.payment_run WHERE id = OLD.run_id;
  IF st IN ('draft','pending_approval') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE'
     OR st NOT IN ('approved','exported')
     OR public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW), ARRAY['status'])
     OR NOT (NEW.status = OLD.status OR (OLD.status = 'included' AND NEW.status IN ('paid','rejected'))) THEN
    RAISE EXCEPTION 'Lines of a % payment run are immutable', st USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_run_line_guard ON fin.payment_run_line;
CREATE TRIGGER payment_run_line_guard BEFORE UPDATE OR DELETE ON fin.payment_run_line
  FOR EACH ROW EXECUTE FUNCTION fin.payment_run_line_guard();

-- fin.supplier_payment: insert-only (payment-run.service.ts confirm).
DROP TRIGGER IF EXISTS supplier_payment_guard ON fin.supplier_payment;
CREATE TRIGGER supplier_payment_guard BEFORE UPDATE OR DELETE ON fin.supplier_payment
  FOR EACH ROW EXECUTE FUNCTION public.enzi_insert_only_guard();

-- fin.intercompany_invoice: inserted as posted (intercompany.service.ts create), then the two journal ids are set
-- once in the same transaction. The schema's documented settlement (status posted -> settled, amount_settled) is
-- the only other change allowed. Settled is final.
CREATE OR REPLACE FUNCTION fin.intercompany_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Intercompany invoice % is immutable', OLD.ic_invoice_no USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.seller_journal_id IS NOT NULL AND NEW.seller_journal_id IS DISTINCT FROM OLD.seller_journal_id)
     OR (OLD.buyer_journal_id IS NOT NULL AND NEW.buyer_journal_id IS DISTINCT FROM OLD.buyer_journal_id)
     OR public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW),
          CASE WHEN OLD.status = 'posted'
               THEN ARRAY['seller_journal_id','buyer_journal_id','amount_settled','status']
               ELSE ARRAY[]::text[] END)
     OR NOT (NEW.status = OLD.status OR (OLD.status = 'posted' AND NEW.status = 'settled')) THEN
    RAISE EXCEPTION 'Intercompany invoice % is immutable', OLD.ic_invoice_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS intercompany_invoice_guard ON fin.intercompany_invoice;
CREATE TRIGGER intercompany_invoice_guard BEFORE UPDATE OR DELETE ON fin.intercompany_invoice
  FOR EACH ROW EXECUTE FUNCTION fin.intercompany_invoice_guard();

-- pos.sale. Lifecycle (modules/pos/sale.service.ts SaleMachine): cart -> completed | abandoned;
-- completed -> voided (onVoidDecided, after VOID approval). After completion only these change:
--   void_reason, void_requested_by, void_approval_id (requestVoid), status, voided_by, voided_at,
--   invoice_cancelled_at (onVoidDecided), reprint_count (reprint), tax_document_id (linkTaxDocument, the
--   fin.tax_document.issued subscriber, which may run after a void as well).
-- A voided sale keeps only the reprint_count and tax_document_id back-link writable.
CREATE OR REPLACE FUNCTION pos.sale_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('completed','voided') THEN
      RAISE EXCEPTION 'Sale % is immutable', OLD.sale_no USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status NOT IN ('completed','voided') THEN RETURN NEW; END IF;
  IF public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW),
       CASE WHEN OLD.status = 'completed'
            THEN ARRAY['status','void_reason','void_requested_by','void_approval_id','voided_by','voided_at',
                       'invoice_cancelled_at','reprint_count','tax_document_id']
            ELSE ARRAY['reprint_count','tax_document_id'] END)
     OR NOT (NEW.status = OLD.status OR (OLD.status = 'completed' AND NEW.status = 'voided')) THEN
    RAISE EXCEPTION 'Sale % is immutable (%)', OLD.sale_no, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sale_guard ON pos.sale;
CREATE TRIGGER sale_guard BEFORE UPDATE OR DELETE ON pos.sale
  FOR EACH ROW EXECUTE FUNCTION pos.sale_guard();

-- pos.sale_line: every line write (price, points allocation, stock movement ids, inspection) happens while the
-- sale is a cart. Immutable once the sale is completed or voided.
CREATE OR REPLACE FUNCTION pos.sale_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM pos.sale WHERE id = OLD.sale_id;
  IF st IN ('completed','voided') THEN
    RAISE EXCEPTION 'Lines of a % sale are immutable', st USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS sale_line_guard ON pos.sale_line;
CREATE TRIGGER sale_line_guard BEFORE UPDATE OR DELETE ON pos.sale_line
  FOR EACH ROW EXECUTE FUNCTION pos.sale_line_guard();

-- pos.sale_payment: tenders are approved while the sale is a cart. Afterwards the only change is the void
-- (onVoidDecided: approved -> voided, on a completed sale). Payments of a voided sale are immutable.
CREATE OR REPLACE FUNCTION pos.sale_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM pos.sale WHERE id = OLD.sale_id;
  IF st NOT IN ('completed','voided') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE'
     OR st <> 'completed'
     OR public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW), ARRAY['status'])
     OR NOT (NEW.status = OLD.status OR (OLD.status = 'approved' AND NEW.status = 'voided')) THEN
    RAISE EXCEPTION 'Payments of a % sale are immutable', st USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sale_payment_guard ON pos.sale_payment;
CREATE TRIGGER sale_payment_guard BEFORE UPDATE OR DELETE ON pos.sale_payment
  FOR EACH ROW EXECUTE FUNCTION pos.sale_payment_guard();

-- hr.payroll_result: insert-only (modules/hr/payroll.service.ts importResults).
DROP TRIGGER IF EXISTS payroll_result_guard ON hr.payroll_result;
CREATE TRIGGER payroll_result_guard BEFORE UPDATE OR DELETE ON hr.payroll_result
  FOR EACH ROW EXECUTE FUNCTION public.enzi_insert_only_guard();
