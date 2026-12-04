import { StateMachine, uuidv7 } from '@enzi/domain-kernel';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, covers, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { REPORT_CODES, type ReportCode } from './ctl.schemas.js';
import type * as S from './ctl.schemas.js';
import { isTimeZone, parseCron, previousSlot } from './cron.js';
import { istDate } from './dates.js';
import { buildPack, defaultParams, PACKS, type PackParams, renderCsv, renderHtml } from './report-packs.js';

interface ScheduleRow {
  id: string;
  report_code: ReportCode;
  name: string;
  trigger: 'cron' | 'period_soft_close';
  cron: string | null;
  timezone: string;
  legal_entity_id: string | null;
  recipients: string[];
  recipient_role_codes: string[];
  formats: string[];
  active: boolean;
  last_slot_at: Date | null;
  created_at: Date;
  row_version: number;
}
interface RunRow {
  id: string;
  schedule_id: string | null;
  report_code: ReportCode;
  trigger: 'schedule' | 'event' | 'manual';
  slot_key: string;
  legal_entity_id: string | null;
  parameters: PackParams;
  summary: Record<string, unknown>;
  file_ids: string[];
  status: RunStatus;
}

type RunStatus = 'running' | 'completed' | 'failed';
const RunMachine = new StateMachine<RunStatus, 'complete' | 'fail'>('Report run', {
  complete: { from: ['running'], to: 'completed' },
  fail: { from: ['running'], to: 'failed' },
});

interface GenerateInput {
  schedule: ScheduleRow | null;
  reportCode: ReportCode;
  trigger: RunRow['trigger'];
  slotKey: string;
  runDate: string;
  legalEntityId: string | null;
  parameters: PackParams;
  recipients: string[];
  roleCodes: string[];
  formats: string[];
}

export interface PeriodSoftClosed {
  legalEntityId: string;
  periodId: string;
  fiscalYear?: string;
  periodNo?: number;
  startDate: string;
  endDate: string;
}

const MANAGE = 'ctl.schedule.manage';
const RUN = 'ctl.report.run';

/**
 * Scheduled report packs (spec §4.18 [OWN DQ 11.9], §5.21, §7.9, AC-44). Each schedule has a cron expression in its
 * time zone (or, for the P&L pack, the FIN period soft-close event). The `ctl.report_packs` job runs every minute and
 * produces each schedule's latest due slot once (unique per schedule and slot). A run renders HTML and CSV through
 * FilesService and e-mails every recipient through MessagingService; every recipient is logged in
 * `ctl.report_delivery`. Recipients (OD-49) are the schedule's named users plus every active holder of its roles;
 * a recipient without the pack's view permission in a covering scope is logged as skipped, not sent.
 */
@Injectable()
export class ReportPackService {
  private readonly log = new Logger('ReportPackService');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  // ---------- schedules ----------

  listSchedules() {
    return this.db.query(`SELECT * FROM ctl.report_schedule ORDER BY report_code, name`).then(toApiAll);
  }

  async getSchedule(id: string) {
    const r = await this.db.one(`SELECT * FROM ctl.report_schedule WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Report schedule', id);
    return toApi(r);
  }

  private async validateSchedule(v: {
    trigger: string;
    cron?: string | null;
    timezone: string;
    reportCode: ReportCode;
    legalEntityId?: string | null;
    recipients: string[];
    recipientRoleCodes: string[];
  }) {
    if (v.trigger === 'cron') {
      if (!v.cron) throw AppError.badRequest('CTL_CRON_REQUIRED', 'A cron schedule needs a cron expression');
      try {
        parseCron(v.cron);
      } catch (e) {
        throw AppError.badRequest('CTL_CRON_INVALID', e instanceof Error ? e.message : 'Invalid cron');
      }
    } else if (v.reportCode !== 'MONTHLY_PNL_PACK')
      throw AppError.badRequest('CTL_TRIGGER_INVALID', 'Only the P&L pack is produced on period soft-close');
    if (!isTimeZone(v.timezone))
      throw AppError.badRequest('CTL_TIMEZONE_INVALID', `Unknown time zone ${v.timezone}`);
    if (v.legalEntityId) await this.org.legalEntity(v.legalEntityId);
    if (v.recipients.length) {
      const found = await this.db.query<{ id: string }>(
        `SELECT id FROM iam."user" WHERE id = ANY($1::uuid[]) AND status = 'active'`,
        [v.recipients],
      );
      const missing = v.recipients.filter((id) => !found.some((f) => f.id === id));
      if (missing.length)
        throw AppError.badRequest('CTL_RECIPIENT_UNKNOWN', 'Unknown or inactive recipient', { missing });
    }
    if (v.recipientRoleCodes.length) {
      const roles = await this.db.query<{ code: string }>(
        `SELECT code FROM iam.role WHERE code = ANY($1::text[])`,
        [v.recipientRoleCodes],
      );
      const missing = v.recipientRoleCodes.filter((c) => !roles.some((r) => r.code === c));
      if (missing.length) throw AppError.badRequest('CTL_ROLE_UNKNOWN', 'Unknown role', { missing });
    }
  }

  async createSchedule(v: z.infer<typeof S.ScheduleIn>) {
    await this.validateSchedule(v);
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'ctl.report_schedule', {
        ...v,
        cron: v.trigger === 'cron' ? v.cron : null,
        legalEntityId: v.legalEntityId ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'ctl.report_schedule',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateSchedule(id: string, v: z.infer<typeof S.SchedulePatch>, expectedVersion?: number) {
    return this.db.tx(async () => {
      const cur = await this.db.one<ScheduleRow>(
        `SELECT * FROM ctl.report_schedule WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!cur) throw AppError.notFound('Report schedule', id);
      const trigger = v.trigger ?? cur.trigger;
      const merged = {
        trigger,
        cron: v.cron !== undefined ? v.cron : cur.cron,
        timezone: v.timezone ?? cur.timezone,
        reportCode: cur.report_code,
        legalEntityId: v.legalEntityId !== undefined ? v.legalEntityId : cur.legal_entity_id,
        recipients: v.recipients ?? [],
        recipientRoleCodes: v.recipientRoleCodes ?? [],
      };
      await this.validateSchedule(merged);
      const row = await updateRow(
        this.db,
        'ctl.report_schedule',
        id,
        {
          ...v,
          cron: trigger === 'cron' ? merged.cron : null,
          legalEntityId: merged.legalEntityId,
          // A changed or re-activated cron starts from now: no back-fill of slots that passed meanwhile.
          lastSlotAt:
            (v.cron !== undefined && v.cron !== cur.cron) || (v.active === true && !cur.active)
              ? new Date()
              : undefined,
        },
        expectedVersion,
      );
      await this.audit.record({
        action: 'update',
        subjectType: 'ctl.report_schedule',
        subjectId: id,
        before: cur,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- scheduled generation ----------

  /**
   * The minute job: for every active cron schedule, produce its latest slot at or before `at` that is later than the
   * last slot produced (or the schedule's creation). Missed slots collapse into the latest one. `scheduleIds`
   * limits the pass to some schedules (admin "run due", tests). Returns the runs produced.
   */
  async runDue(at: Date = new Date(), opts: { scheduleIds?: string[] } = {}) {
    const schedules = await this.db.query<ScheduleRow>(
      `SELECT * FROM ctl.report_schedule WHERE active AND trigger = 'cron'
         AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[])) ORDER BY created_at`,
      [opts.scheduleIds ?? null],
    );
    const out: {
      scheduleId: string;
      reportCode: string;
      slot: string;
      runId: string | null;
      status: string;
    }[] = [];
    for (const s of schedules) {
      let slot: Date | null;
      try {
        slot = previousSlot(parseCron(s.cron!), s.timezone, at, s.last_slot_at ?? s.created_at);
      } catch (e) {
        this.log.error(`schedule ${s.id}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      if (!slot) continue;
      const run = await this.generate({
        schedule: s,
        reportCode: s.report_code,
        trigger: 'schedule',
        slotKey: `cron:${slot.toISOString()}`,
        runDate: istDate(slot),
        legalEntityId: s.legal_entity_id,
        parameters: defaultParams(s.report_code, istDate(slot)),
        recipients: s.recipients,
        roleCodes: s.recipient_role_codes,
        formats: s.formats,
      });
      await this.db.query(
        `UPDATE ctl.report_schedule SET last_slot_at = $2 WHERE id = $1 AND (last_slot_at IS NULL OR last_slot_at < $2)`,
        [s.id, slot],
      );
      out.push({
        scheduleId: s.id,
        reportCode: s.report_code,
        slot: slot.toISOString(),
        runId: run?.id ?? null,
        status: run?.status ?? 'already_produced',
      });
    }
    return out;
  }

  /** FIN `fin.period.soft_closed`: the monthly P&L pack for the period (spec §7.9 "on period soft-close"). */
  async onPeriodSoftClosed(e: PeriodSoftClosed) {
    const schedules = await this.db.query<ScheduleRow>(
      `SELECT * FROM ctl.report_schedule WHERE active AND trigger = 'period_soft_close'
         AND (legal_entity_id IS NULL OR legal_entity_id = $1) ORDER BY created_at`,
      [e.legalEntityId],
    );
    const runs = [];
    for (const s of schedules)
      runs.push(
        await this.generate({
          schedule: s,
          reportCode: s.report_code,
          trigger: 'event',
          slotKey: `period:${e.periodId}`,
          runDate: istDate(),
          legalEntityId: e.legalEntityId,
          parameters: { from: e.startDate, to: e.endDate },
          recipients: s.recipients,
          roleCodes: s.recipient_role_codes,
          formats: s.formats,
        }),
      );
    return runs;
  }

  // ---------- manual ----------

  /** Run now (§8.2 `report-runs`): from a schedule (its recipients) or ad hoc for a pack (named recipients or the caller). */
  async runNow(v: z.infer<typeof S.RunNowIn>) {
    let s: ScheduleRow | null = null;
    if (v.scheduleId) {
      s =
        (await this.db.one<ScheduleRow>(`SELECT * FROM ctl.report_schedule WHERE id = $1`, [v.scheduleId])) ??
        null;
      if (!s) throw AppError.notFound('Report schedule', v.scheduleId);
      if (v.reportCode && v.reportCode !== s.report_code)
        throw AppError.badRequest('CTL_REPORT_MISMATCH', 'reportCode does not match the schedule');
    }
    const code = s?.report_code ?? v.reportCode!;
    const legalEntityId = v.legalEntityId !== undefined ? v.legalEntityId : (s?.legal_entity_id ?? null);
    if (legalEntityId) await this.org.legalEntity(legalEntityId);
    else if (code === 'MONTHLY_PNL_PACK')
      throw AppError.rule('CTL_PNL_ENTITY_REQUIRED', 'The P&L pack is produced per legal entity');
    const me = RequestContext.userId();
    const recipients = v.recipients ?? (s ? s.recipients : me ? [me] : []);
    const run = await this.generate({
      schedule: s,
      reportCode: code,
      trigger: 'manual',
      slotKey: `manual:${uuidv7()}`,
      runDate: istDate(),
      legalEntityId,
      parameters: defaultParams(code, istDate(), v.parameters),
      recipients,
      roleCodes: v.recipients ? [] : (s?.recipient_role_codes ?? []),
      formats: s?.formats ?? ['html', 'csv'],
    });
    if (run?.status === 'failed')
      throw AppError.rule('CTL_REPORT_FAILED', `The ${PACKS[code].title} could not be produced`, {
        runId: run.id,
        error: (run as { error?: string }).error,
      });
    return this.getRun(run!.id);
  }

  /** Re-send a completed run to all its earlier recipients, or to the given users. */
  async resend(runId: string, v: z.infer<typeof S.ResendIn>) {
    return this.db.tx(async () => {
      const run = await this.db.one<RunRow>(`SELECT * FROM ctl.report_run WHERE id = $1 FOR UPDATE`, [runId]);
      if (!run) throw AppError.notFound('Report run', runId);
      if (run.status !== 'completed')
        throw AppError.rule(
          'CTL_RUN_NOT_COMPLETED',
          `Only a completed run can be re-sent (run is ${run.status})`,
        );
      let users = v.userIds;
      if (!users?.length) {
        const prev = await this.db.query<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM ctl.report_delivery WHERE run_id = $1 AND status = 'queued'`,
          [runId],
        );
        users = prev.map((p) => p.user_id);
      }
      const deliveries = await this.deliver(run, users, []);
      await this.audit.record({
        action: 'update',
        subjectType: 'ctl.report_run',
        subjectId: runId,
        after: { resent: deliveries.map((d) => ({ userId: d.userId, status: d.status })) },
      });
      return { runId, deliveries };
    });
  }

  // ---------- generation ----------

  private async generate(input: GenerateInput): Promise<(RunRow & { error?: string }) | null> {
    const outer = this.db.inTransaction;
    try {
      return await this.db.tx(() => this.generateTx(input));
    } catch (e) {
      if (outer) throw e; // an event handler: the dispatcher retries the delivery
      const error = e instanceof Error ? e.message : String(e);
      this.log.error(`${input.reportCode} ${input.slotKey}: ${error}`);
      const failed = await this.db.one<RunRow & { error: string }>(
        `INSERT INTO ctl.report_run (id, schedule_id, report_code, trigger, slot_key, legal_entity_id, parameters, status,
           error, completed_at, requested_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'failed',$8,now(),$9,$9,$9)
         ON CONFLICT (schedule_id, slot_key) WHERE schedule_id IS NOT NULL DO NOTHING RETURNING *`,
        [
          uuidv7(),
          input.schedule?.id ?? null,
          input.reportCode,
          input.trigger,
          input.slotKey,
          input.legalEntityId,
          JSON.stringify(input.parameters),
          error.slice(0, 2000),
          RequestContext.userId(),
        ],
      );
      return failed ?? null;
    }
  }

  private async generateTx(input: GenerateInput): Promise<RunRow | null> {
    const params = { ...input.parameters, legalEntityId: input.legalEntityId };
    const me = RequestContext.userId();
    const run = await this.db.one<RunRow>(
      `INSERT INTO ctl.report_run (id, schedule_id, report_code, trigger, slot_key, legal_entity_id, parameters,
         status, requested_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'running',$8,$8,$8)
       ON CONFLICT (schedule_id, slot_key) WHERE schedule_id IS NOT NULL DO NOTHING RETURNING *`,
      [
        uuidv7(),
        input.schedule?.id ?? null,
        input.reportCode,
        input.trigger,
        input.slotKey,
        input.legalEntityId,
        JSON.stringify(input.parameters),
        me,
      ],
    );
    if (!run) return null; // this slot was produced already
    const content = await buildPack(this.db, input.reportCode, params);
    const entity = input.legalEntityId
      ? (await this.org.legalEntity(input.legalEntityId)).code
      : 'all legal entities';
    const base = `${input.reportCode.toLowerCase().replace(/_/g, '-')}_${content.period.replace(/\s+to\s+/, '_')}${
      input.legalEntityId ? `_${entity}` : ''
    }`;
    const fileIds: string[] = [];
    const fileNames: string[] = [];
    for (const fmt of input.formats) {
      const data = Buffer.from(
        fmt === 'html'
          ? renderHtml(content, { entity, generatedAt: new Date().toISOString() })
          : renderCsv(content),
        'utf8',
      );
      const name = `${base}.${fmt}`;
      const up = await this.files.createUpload({
        originalName: name,
        mimeType: fmt === 'html' ? 'text/html' : 'text/csv',
        sizeBytes: data.length,
        retentionClass: 'general',
      });
      const file = up.file as { id: string; storageKey: string };
      await this.files.storage.put(file.storageKey, data);
      await this.files.confirm(file.id);
      await this.files.attach({
        fileId: file.id,
        subjectType: 'ctl.report_run',
        subjectId: run.id,
        purpose: 'other',
        caption: `${content.title} ${content.period} (${fmt.toUpperCase()})`,
        sortOrder: fileIds.length,
      });
      fileIds.push(file.id);
      fileNames.push(name);
    }
    const next = RunMachine.transition(run.status, 'complete');
    if (!next.ok) throw AppError.rule(next.code, next.message);
    const done = await updateRow<RunRow>(this.db, 'ctl.report_run', run.id, {
      status: next.value,
      fileIds,
      summary: {
        ...content.summary,
        title: content.title,
        period: content.period,
        text: content.summaryText,
        files: fileNames,
      },
      completedAt: new Date(),
    });
    const deliveries = await this.deliver(done, input.recipients, input.roleCodes);
    await this.audit.record({
      action: 'create',
      subjectType: 'ctl.report_run',
      subjectId: run.id,
      after: { reportCode: input.reportCode, slotKey: input.slotKey, fileIds, recipients: deliveries.length },
    });
    await this.outbox.publish('ctl.report_run.completed', 'ctl.report_run', run.id, {
      reportCode: input.reportCode,
      scheduleId: input.schedule?.id ?? null,
      trigger: input.trigger,
      slotKey: input.slotKey,
      legalEntityId: input.legalEntityId,
      parameters: input.parameters,
      fileIds,
      delivered: deliveries.filter((d) => d.status === 'queued').map((d) => d.userId),
      skipped: deliveries.filter((d) => d.status !== 'queued').map((d) => d.userId),
    });
    return done;
  }

  /** Named users plus active holders of the roles (in a scope covering the run's entity). */
  private async resolveRecipients(users: string[], roleCodes: string[], legalEntityId: string | null) {
    const rows = await this.db.query<{ id: string; email: string | null }>(
      `SELECT u.id, u.email::text AS email FROM iam."user" u WHERE u.status = 'active' AND u.id = ANY($1::uuid[])
       UNION
       SELECT u.id, u.email::text FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id
       JOIN iam."user" u ON u.id = ra.user_id AND u.status = 'active'
       LEFT JOIN org.location l ON ra.scope_type = 'location' AND l.id = ra.scope_id
       WHERE r.code = ANY($2::text[])
         AND (ra.valid_from IS NULL OR ra.valid_from <= current_date) AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND ($3::uuid IS NULL OR ra.scope_type = 'global'
              OR (ra.scope_type = 'legal_entity' AND ra.scope_id = $3) OR (ra.scope_type = 'location' AND l.legal_entity_id = $3))`,
      [users, roleCodes, legalEntityId],
    );
    return rows;
  }

  private async deliver(run: RunRow, users: string[], roleCodes: string[]) {
    const recipients = await this.resolveRecipients(users, roleCodes, run.legal_entity_id);
    const pack = PACKS[run.report_code];
    const lastAttempt = await this.db.query<{ user_id: string; attempt: number }>(
      `SELECT user_id, max(attempt) AS attempt FROM ctl.report_delivery WHERE run_id = $1 GROUP BY user_id`,
      [run.id],
    );
    const summary = run.summary as { text?: string; period?: string; files?: string[] };
    const out: {
      userId: string;
      recipient: string | null;
      status: string;
      messageId: string | null;
      attempt: number;
    }[] = [];
    for (const r of recipients) {
      const grants = await this.access.grantsFor(r.id);
      const allowed = (grants.perms.get(pack.permission) ?? []).some((sc) =>
        covers(sc, { legalEntityId: run.legal_entity_id }),
      );
      const attempt = (lastAttempt.find((a) => a.user_id === r.id)?.attempt ?? 0) + 1;
      let status = 'queued';
      let messageId: string | null = null;
      if (!allowed) status = 'skipped_no_permission';
      else if (!r.email) status = 'skipped_no_email';
      else {
        const m = await this.messaging.send({
          templateCode: 'CTL_REPORT_PACK',
          channel: 'email',
          recipient: r.email,
          userId: r.id,
          variables: {
            title: pack.title,
            period: summary.period ?? '',
            summary: summary.text ?? '',
            files: (summary.files ?? []).join(', '),
            link: `/control-tower/report-runs/${run.id}`,
          },
          relatedType: 'ctl.report_run',
          relatedId: run.id,
        });
        messageId = m.id;
      }
      await insertRow(this.db, 'ctl.report_delivery', {
        runId: run.id,
        userId: r.id,
        channel: 'email',
        recipient: r.email,
        messageId,
        attempt,
        status,
      });
      out.push({ userId: r.id, recipient: r.email, status, messageId, attempt });
    }
    return out;
  }

  // ---------- reads ----------

  /** Codes and scopes the caller may see: per-pack view permissions; schedule admins and runners see all. */
  private async visibleClause(params: unknown[]): Promise<string> {
    if ((await this.access.canAnywhere(MANAGE)) || (await this.access.canAnywhere(RUN))) return 'TRUE';
    const parts: string[] = [];
    for (const code of REPORT_CODES) {
      const sf = await this.access.scopeFilter(PACKS[code].permission);
      if (!sf.all && !sf.legalEntityIds.length && !sf.locationIds.length) continue;
      params.push(code);
      const codeParam = params.length;
      parts.push(
        `(r.report_code = $${codeParam} AND ${scopeSql({ ...sf, locationIds: [] }, 'r.legal_entity_id', null, params)})`,
      );
    }
    return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
  }

  async listRuns(q: z.infer<typeof S.RunListQuery>) {
    const params: unknown[] = [q.reportCode ?? null, q.scheduleId ?? null, q.limit];
    const vis = await this.visibleClause(params);
    const rows = await this.db.query(
      `SELECT r.*, (SELECT count(*) FROM ctl.report_delivery d WHERE d.run_id = r.id AND d.status = 'queued')::int AS delivered
       FROM ctl.report_run r WHERE ($1::text IS NULL OR r.report_code = $1) AND ($2::uuid IS NULL OR r.schedule_id = $2)
         AND ${vis} ORDER BY r.run_at DESC LIMIT $3`,
      params,
    );
    return toApiAll(rows);
  }

  private async assertCanView(run: { report_code: ReportCode; legal_entity_id: string | null }) {
    if ((await this.access.canAnywhere(MANAGE)) || (await this.access.canAnywhere(RUN))) return;
    await this.access.assert(PACKS[run.report_code].permission, { legalEntityId: run.legal_entity_id });
  }

  async getRun(id: string) {
    const run = await this.db.one<RunRow>(`SELECT * FROM ctl.report_run WHERE id = $1`, [id]);
    if (!run) throw AppError.notFound('Report run', id);
    await this.assertCanView(run);
    const deliveries = await this.db.query(
      `SELECT d.*, m.status AS message_status, m.error AS message_error FROM ctl.report_delivery d
       LEFT JOIN msg.message m ON m.id = d.message_id WHERE d.run_id = $1 ORDER BY d.created_at, d.recipient`,
      [id],
    );
    return { ...toApi(run), deliveries: toApiAll(deliveries) };
  }

  /** Download links for a run's files (export permission, §11.3 "E"). */
  async runFiles(id: string) {
    const run = await this.db.one<RunRow>(`SELECT * FROM ctl.report_run WHERE id = $1`, [id]);
    if (!run) throw AppError.notFound('Report run', id);
    await this.access.assert(PACKS[run.report_code].permission, { legalEntityId: run.legal_entity_id });
    await this.access.assert('ctl.pack.export', { legalEntityId: run.legal_entity_id });
    const out = [];
    for (const fileId of run.file_ids) {
      const f = await this.db.one<{ original_name: string; mime_type: string; size_bytes: string }>(
        `SELECT original_name, mime_type, size_bytes FROM doc.file_object WHERE id = $1`,
        [fileId],
      );
      out.push({
        fileId,
        name: f?.original_name,
        mimeType: f?.mime_type,
        ...(await this.files.downloadUrl(fileId)),
      });
    }
    await this.audit.record({
      action: 'export',
      subjectType: 'ctl.report_run',
      subjectId: id,
      after: { fileIds: run.file_ids },
    });
    return out;
  }
}
