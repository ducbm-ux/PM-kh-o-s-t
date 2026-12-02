import { DatabaseSync } from 'node:sqlite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  DispatchAccountLiveProgress,
  DispatchItemStatus,
  DispatchJobSnapshot,
  DispatchJobStatus,
  DispatchLogRecord,
  DispatchQueueItemView,
  DispatchStrategy,
  EmailProviderType,
  PublicSenderAccount,
  SenderProviderFamily,
  SenderProviderSubtype,
} from '../types/survey';
import {
  normalizeAccountOperationalConfig,
  type AttachmentPayload,
  type ServerSenderAccountRecord,
} from '../utils/emailProviders';
import { runSqliteMigrations } from './migrations';

export function getUsageDateKey(nowMs: number = Date.now()): string {
  // Use Asia/Ho_Chi_Minh (UTC+7) calendar date so daily quotas reset at midnight Vietnam time
  const shifted = new Date(nowMs + 7 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export interface QueuedRecipientInput {
  id: string;
  fullName: string;
  email: string;
  department: string;
}

export interface DispatchTemplateInput {
  senderName: string;
  senderEmail: string;
  subject: string;
  htmlBody: string;
  signatureHtml: string;
  enableTrackingPixel: boolean;
}

export interface StoredDispatchJobRow {
  id: string;
  owner_uid: string;
  campaign_id: string;
  campaign_code: string;
  campaign_name: string;
  survey_url: string;
  round: number;
  strategy: DispatchStrategy;
  single_account_id: string | null;
  status: DispatchJobStatus;
  total_count: number;
  sent_count: number;
  failed_count: number;
  retry_count: number;
  needs_reconciliation_count: number;
  queued_count: number;
  sending_count: number;
  cancelled_count: number;
  current_account_id: string | null;
  current_account_email: string | null;
  current_account_name: string | null;
  current_batch_index: number;
  last_rr_cursor: number;
  schedule_at: string | null;
  wait_reason: string | null;
  next_send_at: string | null;
  last_error: string | null;
  template_json: string;
  attachments_json: string | null;
  base_url: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface StoredQueueItemRow {
  id: string;
  job_id: string;
  campaign_id: string;
  round: number;
  seq_index: number;
  recipient_id: string;
  recipient_email: string;
  recipient_name: string;
  recipient_dept: string;
  status: DispatchItemStatus;
  assigned_account_id: string | null;
  attempt_count: number;
  locked_by: string | null;
  locked_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  next_retry_at: string | null;
  message_id: string | null;
  tracking_token: string | null;
  provider_status_code: string | null;
  error_message: string | null;
  retried_at: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
}

export interface AccountRuntimeStateRow {
  account_id: string;
  rate_limited_until: string | null;
  last_rate_limit_error: string | null;
  last_rate_limited_at: string | null;
  cooldown_until: string | null;
  emails_in_current_batch: number;
  batch_number: number;
  updated_at: string;
}

const PENDING_STATUSES_SQL = `('pending', 'queued')`;
const PROCESSING_STATUSES_SQL = `('processing', 'sending')`;
const UNKNOWN_STATUSES_SQL = `('unknown', 'needs_reconciliation')`;

export class OrchestratorDb {
  public readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(
    dbOrPath: DatabaseSync | string = path.resolve(process.cwd(), '.data', 'app.db')
  ) {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') {
        const dir = path.dirname(dbOrPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
      }
      this.db = new DatabaseSync(dbOrPath);
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.ownsDb = true;
      runSqliteMigrations(this.db, {
        seedSampleQaData: false,
        sqlitePath: dbOrPath,
      });
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
  }

  public close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  public upsertAccountMetadataHistory(acc: ServerSenderAccountRecord, deletedAt?: string | null): void {
    const now = new Date().toISOString();
    const op = normalizeAccountOperationalConfig(acc, acc.priorityOrder);
    this.db
      .prepare(
        `INSERT INTO account_metadata_history
          (account_id, email, display_name, provider, provider_subtype, auth_mode, deleted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
          email = excluded.email,
          display_name = excluded.display_name,
          provider = excluded.provider,
          provider_subtype = excluded.provider_subtype,
          auth_mode = excluded.auth_mode,
          deleted_at = COALESCE(excluded.deleted_at, account_metadata_history.deleted_at),
          updated_at = excluded.updated_at`
      )
      .run(
        acc.id,
        acc.email,
        acc.displayName,
        acc.provider,
        op.providerSubtype,
        acc.authMode,
        deletedAt ?? null,
        now
      );
  }

  public markAccountDeletedInHistory(accountId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE account_metadata_history SET deleted_at = ?, updated_at = ? WHERE account_id = ?`
      )
      .run(now, now, accountId);
  }

  public getAccountDailySent(accountId: string, usageDate: string): number {
    const row = this.db
      .prepare(
        `SELECT sent_count FROM account_daily_usage WHERE account_id = ? AND usage_date = ?`
      )
      .get(accountId, usageDate) as { sent_count: number } | undefined;
    return row ? Number(row.sent_count) : 0;
  }

  public getAllDailySentMap(usageDate: string): Record<string, number> {
    const rows = this.db
      .prepare(`SELECT account_id, sent_count FROM account_daily_usage WHERE usage_date = ?`)
      .all(usageDate) as { account_id: string; sent_count: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.account_id] = Number(r.sent_count);
    }
    return out;
  }

  public getAccountRuntimeState(accountId: string): AccountRuntimeStateRow | null {
    const row = this.db
      .prepare(`SELECT * FROM account_runtime_state WHERE account_id = ?`)
      .get(accountId) as AccountRuntimeStateRow | undefined;
    return row || null;
  }

  public getAllAccountRuntimeStates(): Record<string, AccountRuntimeStateRow> {
    const rows = this.db
      .prepare(`SELECT * FROM account_runtime_state`)
      .all() as unknown as AccountRuntimeStateRow[];
    const out: Record<string, AccountRuntimeStateRow> = {};
    for (const r of rows) {
      out[r.account_id] = r;
    }
    return out;
  }

  public setAccountRateLimit(
    accountId: string,
    rateLimitedUntilIso: string,
    errorMessage: string,
    nowIso: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO account_runtime_state
          (account_id, rate_limited_until, last_rate_limit_error, last_rate_limited_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
          rate_limited_until = excluded.rate_limited_until,
          last_rate_limit_error = excluded.last_rate_limit_error,
          last_rate_limited_at = excluded.last_rate_limited_at,
          updated_at = excluded.updated_at`
      )
      .run(accountId, rateLimitedUntilIso, errorMessage.slice(0, 400), nowIso, nowIso);
  }

  public clearAccountRateLimit(accountId: string, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE account_runtime_state SET rate_limited_until = NULL, updated_at = ? WHERE account_id = ?`
      )
      .run(nowIso, accountId);
  }

  public recordAccountSendOutcomeState(opts: {
    accountId: string;
    emailsPerBatch: number;
    emailDelaySec: number;
    batchCooldownSec: number;
    nowMs: number;
  }): { batchNumber: number; emailsInBatch: number; nextAvailableAtMs: number; triggerBatchCooldown: boolean } {
    const nowIso = new Date(opts.nowMs).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT emails_in_current_batch, batch_number FROM account_runtime_state WHERE account_id = ?`
        )
        .get(opts.accountId) as
        | { emails_in_current_batch: number; batch_number: number }
        | undefined;

      const prevCount = existing ? Number(existing.emails_in_current_batch) : 0;
      const prevBatch = existing ? Number(existing.batch_number) : 1;
      const nextCount = prevCount + 1;

      const triggerBatchCooldown = nextCount >= opts.emailsPerBatch;
      const nextEmailsInBatch = triggerBatchCooldown ? 0 : nextCount;
      const nextBatchNumber = triggerBatchCooldown ? prevBatch + 1 : prevBatch;
      const delaySec = triggerBatchCooldown ? opts.batchCooldownSec : opts.emailDelaySec;
      const nextAvailableAtMs = opts.nowMs + Math.round(delaySec * 1000);
      const cooldownUntilIso = delaySec > 0 ? new Date(nextAvailableAtMs).toISOString() : null;

      this.db
        .prepare(
          `INSERT INTO account_runtime_state
            (account_id, cooldown_until, emails_in_current_batch, batch_number, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(account_id) DO UPDATE SET
            cooldown_until = excluded.cooldown_until,
            emails_in_current_batch = excluded.emails_in_current_batch,
            batch_number = excluded.batch_number,
            updated_at = excluded.updated_at`
        )
        .run(opts.accountId, cooldownUntilIso, nextEmailsInBatch, nextBatchNumber, nowIso);

      this.db.exec('COMMIT');
      return {
        batchNumber: prevBatch,
        emailsInBatch: nextCount,
        nextAvailableAtMs,
        triggerBatchCooldown,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getAccountSentCountInJob(jobId: string, accountId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM dispatch_queue_items
         WHERE job_id = ? AND assigned_account_id = ? AND status IN ('sent', 'processing', 'sending', 'unknown', 'needs_reconciliation')`
      )
      .get(jobId, accountId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  /**
   * Atomically reserve a send slot for an account across ALL concurrent campaigns.
   * Ensures total sent today NEVER exceeds dailyLimit and per-job/campaign sends NEVER exceed maxPerCampaign.
   */
  public reserveAccountSendSlot(opts: {
    accountId: string;
    usageDate: string;
    dailyLimit: number;
    jobId: string;
    maxPerCampaign: number;
    nowIso: string;
  }): { reserved: boolean; sentTodayAfter: number; reason?: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dailyRow = this.db
        .prepare(
          `SELECT sent_count FROM account_daily_usage WHERE account_id = ? AND usage_date = ?`
        )
        .get(opts.accountId, opts.usageDate) as { sent_count: number } | undefined;
      const currentDaily = dailyRow ? Number(dailyRow.sent_count) : 0;
      if (currentDaily >= opts.dailyLimit) {
        this.db.exec('ROLLBACK');
        return {
          reserved: false,
          sentTodayAfter: currentDaily,
          reason: `Đã đạt hạn mức ngày (${currentDaily}/${opts.dailyLimit})`,
        };
      }

      const jobRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM dispatch_queue_items
           WHERE job_id = ? AND assigned_account_id = ? AND status IN ('sent', 'processing', 'sending', 'unknown', 'needs_reconciliation')`
        )
        .get(opts.jobId, opts.accountId) as { cnt: number };
      const currentJobSent = Number(jobRow?.cnt ?? 0);
      if (currentJobSent >= opts.maxPerCampaign) {
        this.db.exec('ROLLBACK');
        return {
          reserved: false,
          sentTodayAfter: currentDaily,
          reason: `Đã đạt hạn mức chiến dịch (${currentJobSent}/${opts.maxPerCampaign})`,
        };
      }

      const nextDaily = currentDaily + 1;
      this.db
        .prepare(
          `INSERT INTO account_daily_usage (account_id, usage_date, sent_count, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(account_id, usage_date) DO UPDATE SET
            sent_count = excluded.sent_count,
            updated_at = excluded.updated_at`
        )
        .run(opts.accountId, opts.usageDate, nextDaily, opts.nowIso);

      this.db.exec('COMMIT');
      return { reserved: true, sentTodayAfter: nextDaily };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public releaseAccountSendSlot(accountId: string, usageDate: string, nowIso: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE account_daily_usage
           SET sent_count = MAX(0, sent_count - 1), updated_at = ?
           WHERE account_id = ? AND usage_date = ?`
        )
        .run(nowIso, accountId, usageDate);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getAlreadyDispatchedRecipientIds(campaignId: string, round: 1 | 2): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT recipient_id FROM dispatch_queue_items
         WHERE campaign_id = ? AND round = ? AND status IN ('sent', 'processing', 'sending', 'unknown', 'needs_reconciliation', 'pending', 'queued', 'retry')`
      )
      .all(campaignId, round) as { recipient_id: string }[];
    return new Set(rows.map((r) => r.recipient_id));
  }

  public createJobWithQueue(opts: {
    jobId: string;
    ownerUid: string;
    campaignId: string;
    campaignCode: string;
    campaignName: string;
    surveyUrl: string;
    round: 1 | 2;
    strategy: DispatchStrategy;
    singleAccountId?: string;
    scheduleAt?: string;
    template: DispatchTemplateInput;
    attachments?: AttachmentPayload[];
    baseUrl: string;
    recipients: QueuedRecipientInput[];
    nowIso: string;
  }): { status: DispatchJobStatus } {
    const scheduleMs = opts.scheduleAt ? Date.parse(opts.scheduleAt) : NaN;
    const nowMs = Date.parse(opts.nowIso);
    const isScheduledFuture = Number.isFinite(scheduleMs) && scheduleMs > nowMs + 1000;
    const initialStatus: DispatchJobStatus = isScheduledFuture ? 'waiting' : 'running';
    const waitReason = isScheduledFuture
      ? `Đã lên lịch chạy vào ${new Date(scheduleMs).toLocaleString('vi-VN')}`
      : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO dispatch_jobs (
            id, owner_uid, campaign_id, campaign_code, campaign_name, survey_url,
            round, strategy, single_account_id, status,
            total_count, sent_count, failed_count, retry_count, needs_reconciliation_count, queued_count, sending_count, cancelled_count,
            current_batch_index, last_rr_cursor, schedule_at, wait_reason, next_send_at,
            template_json, attachments_json, base_url,
            created_at, updated_at, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 0, 0, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          opts.jobId,
          opts.ownerUid,
          opts.campaignId,
          opts.campaignCode,
          opts.campaignName,
          opts.surveyUrl,
          opts.round,
          opts.strategy,
          opts.singleAccountId || null,
          initialStatus,
          opts.recipients.length,
          opts.recipients.length,
          isScheduledFuture ? new Date(scheduleMs).toISOString() : null,
          waitReason,
          isScheduledFuture ? new Date(scheduleMs).toISOString() : null,
          JSON.stringify(opts.template),
          opts.attachments ? JSON.stringify(opts.attachments) : null,
          opts.baseUrl,
          opts.nowIso,
          opts.nowIso,
          isScheduledFuture ? null : opts.nowIso
        );

      const insertItem = this.db.prepare(
        `INSERT INTO dispatch_queue_items (
          id, job_id, campaign_id, round, seq_index, recipient_id, recipient_email, recipient_name, recipient_dept, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
      );
      opts.recipients.forEach((rec, idx) => {
        const itemId = `qi_${crypto.randomBytes(8).toString('hex')}`;
        insertItem.run(
          itemId,
          opts.jobId,
          opts.campaignId,
          opts.round,
          idx,
          rec.id,
          rec.email,
          rec.fullName,
          rec.department || ''
        );
      });
      this.db.exec('COMMIT');
      return { status: initialStatus };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public promoteDueWaitingJobs(nowIso: string): string[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const due = this.db
        .prepare(
          `SELECT id FROM dispatch_jobs
           WHERE status = 'waiting' AND (schedule_at IS NULL OR schedule_at <= ?)`
        )
        .all(nowIso) as { id: string }[];
      for (const row of due) {
        this.db
          .prepare(
            `UPDATE dispatch_jobs
             SET status = 'running', wait_reason = NULL, next_send_at = NULL, started_at = COALESCE(started_at, ?), updated_at = ?
             WHERE id = ?`
          )
          .run(nowIso, nowIso, row.id);
      }
      this.db.exec('COMMIT');
      return due.map((d) => d.id);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Atomically claim the next due pending/retry item in a job under a worker lock.
   * Guarantees zero duplicate claims across concurrent workers or race conditions.
   */
  public claimNextQueueItem(
    jobId: string,
    accountId: string,
    workerId: string,
    nowIso: string
  ): StoredQueueItemRow | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const jobRow = this.db
        .prepare(`SELECT status FROM dispatch_jobs WHERE id = ?`)
        .get(jobId) as { status: DispatchJobStatus } | undefined;
      if (!jobRow || jobRow.status !== 'running') {
        this.db.exec('ROLLBACK');
        return null;
      }

      const item = this.db
        .prepare(
          `SELECT * FROM dispatch_queue_items
           WHERE job_id = ?
             AND (
               status IN ${PENDING_STATUSES_SQL}
               OR (status = 'retry' AND (next_retry_at IS NULL OR next_retry_at <= ?))
             )
           ORDER BY CASE WHEN status = 'retry' THEN 0 ELSE 1 END ASC, seq_index ASC
           LIMIT 1`
        )
        .get(jobId, nowIso) as StoredQueueItemRow | undefined;

      if (!item) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const nextAttempts = Number(item.attempt_count || 0) + 1;
      const updateRes = this.db
        .prepare(
          `UPDATE dispatch_queue_items
           SET status = 'processing',
               assigned_account_id = ?,
               attempt_count = ?,
               locked_by = ?,
               locked_at = ?,
               started_at = ?
           WHERE id = ? AND status IN ('pending', 'queued', 'retry')`
        )
        .run(accountId, nextAttempts, workerId, nowIso, nowIso, item.id);

      if (updateRes.changes === 0) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const updated = this.db
        .prepare(`SELECT * FROM dispatch_queue_items WHERE id = ?`)
        .get(item.id) as unknown as StoredQueueItemRow;

      this.recomputeJobCountsLocked(jobId, nowIso);
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getNextRetryWaitMs(jobId: string, nowIso: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(next_retry_at) AS min_retry
         FROM dispatch_queue_items
         WHERE job_id = ? AND status = 'retry' AND next_retry_at > ?`
      )
      .get(jobId, nowIso) as { min_retry: string | null } | undefined;
    if (!row?.min_retry) return null;
    const ms = Date.parse(row.min_retry) - Date.parse(nowIso);
    return Number.isFinite(ms) ? Math.max(25, ms) : 1000;
  }

  public releaseItemBackToPending(opts: {
    itemId: string;
    jobId: string;
    asRetry?: boolean;
    nextRetryAtIso?: string | null;
    errorMessage?: string;
    providerStatusCode?: string;
    nowIso: string;
  }): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nextStatus: DispatchItemStatus = opts.asRetry ? 'retry' : 'pending';
      this.db
        .prepare(
          `UPDATE dispatch_queue_items
           SET status = ?,
               assigned_account_id = NULL,
               locked_by = NULL,
               locked_at = NULL,
               next_retry_at = ?,
               retried_at = CASE WHEN ? = 'retry' THEN ? ELSE retried_at END,
               provider_status_code = COALESCE(?, provider_status_code),
               error_message = COALESCE(?, error_message)
           WHERE id = ?`
        )
        .run(
          nextStatus,
          opts.nextRetryAtIso ?? null,
          nextStatus,
          opts.nowIso,
          opts.providerStatusCode ?? null,
          opts.errorMessage ?? null,
          opts.itemId
        );
      this.recomputeJobCountsLocked(opts.jobId, opts.nowIso);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public releaseItemBackToQueued(opts: {
    itemId: string;
    jobId: string;
    errorMessage?: string;
    providerStatusCode?: string;
    nowIso: string;
  }): void {
    this.releaseItemBackToPending({
      ...opts,
      asRetry: true,
      nextRetryAtIso: opts.nowIso,
    });
  }

  public finalizeQueueItemAndLog(opts: {
    jobId: string;
    item: StoredQueueItemRow;
    status: DispatchItemStatus;
    account: { id: string; email: string; displayName: string; provider: EmailProviderType };
    campaignCode: string;
    subject: string;
    messageId?: string;
    trackingToken?: string;
    providerStatusCode?: string;
    errorMessage?: string;
    completedAtIso: string;
  }): void {
    const canonicalStatus: DispatchItemStatus =
      opts.status === 'needs_reconciliation' ? 'unknown' : opts.status;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE dispatch_queue_items
           SET status = ?,
               assigned_account_id = ?,
               locked_by = NULL,
               locked_at = NULL,
               next_retry_at = NULL,
               completed_at = ?,
               message_id = ?,
               tracking_token = COALESCE(?, tracking_token),
               provider_status_code = ?,
               error_message = ?
           WHERE id = ?`
        )
        .run(
          canonicalStatus,
          opts.account.id || null,
          opts.completedAtIso,
          opts.messageId || null,
          opts.trackingToken || null,
          opts.providerStatusCode || null,
          opts.errorMessage ? opts.errorMessage.slice(0, 450) : null,
          opts.item.id
        );

      const logId = `dlog_${crypto.randomBytes(8).toString('hex')}`;
      this.db
        .prepare(
          `INSERT INTO dispatch_logs (
            id, job_id, queue_item_id, campaign_id, campaign_code, round,
            recipient_id, recipient_email, recipient_name,
            sender_account_id, sender_account_email, sender_display_name, provider,
            subject, status, provider_status_code, message_id, error_message,
            attempt_count, started_at, completed_at, retried_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          logId,
          opts.jobId,
          opts.item.id,
          opts.item.campaign_id,
          opts.campaignCode,
          opts.item.round,
          opts.item.recipient_id,
          opts.item.recipient_email,
          opts.item.recipient_name,
          opts.account.id || 'none',
          opts.account.email || '—',
          opts.account.displayName || '—',
          opts.account.provider,
          opts.subject,
          canonicalStatus,
          opts.providerStatusCode || null,
          opts.messageId || null,
          opts.errorMessage ? opts.errorMessage.slice(0, 450) : null,
          opts.item.attempt_count,
          opts.item.started_at || opts.completedAtIso,
          opts.completedAtIso,
          opts.item.retried_at || null
        );

      this.recomputeJobCountsLocked(opts.jobId, opts.completedAtIso);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public appendAttemptLogOnly(opts: {
    jobId: string;
    item: StoredQueueItemRow;
    status: DispatchItemStatus;
    account: { id: string; email: string; displayName: string; provider: EmailProviderType };
    campaignCode: string;
    subject: string;
    providerStatusCode?: string;
    errorMessage?: string;
    completedAtIso: string;
  }): void {
    const logId = `dlog_${crypto.randomBytes(8).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO dispatch_logs (
          id, job_id, queue_item_id, campaign_id, campaign_code, round,
          recipient_id, recipient_email, recipient_name,
          sender_account_id, sender_account_email, sender_display_name, provider,
          subject, status, provider_status_code, message_id, error_message,
          attempt_count, started_at, completed_at, retried_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        logId,
        opts.jobId,
        opts.item.id,
        opts.item.campaign_id,
        opts.campaignCode,
        opts.item.round,
        opts.item.recipient_id,
        opts.item.recipient_email,
        opts.item.recipient_name,
        opts.account.id,
        opts.account.email,
        opts.account.displayName,
        opts.account.provider,
        opts.subject,
        opts.status,
        opts.providerStatusCode || null,
        opts.errorMessage ? opts.errorMessage.slice(0, 450) : null,
        opts.item.attempt_count,
        opts.item.started_at || opts.completedAtIso,
        opts.completedAtIso,
        opts.item.retried_at || null
      );
  }

  public failRemainingQueuedItems(opts: {
    jobId: string;
    campaignCode: string;
    subject: string;
    reason: string;
    provider?: EmailProviderType;
    nowIso: string;
  }): StoredQueueItemRow[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const queuedItems = this.db
        .prepare(
          `SELECT * FROM dispatch_queue_items
           WHERE job_id = ? AND status IN ('pending', 'queued', 'retry')`
        )
        .all(opts.jobId) as unknown as StoredQueueItemRow[];

      const upd = this.db.prepare(
        `UPDATE dispatch_queue_items
         SET status = 'failed', completed_at = ?, next_retry_at = NULL, provider_status_code = 'NO_ELIGIBLE_ACCOUNT', error_message = ?
         WHERE id = ?`
      );
      const insLog = this.db.prepare(
        `INSERT INTO dispatch_logs (
          id, job_id, queue_item_id, campaign_id, campaign_code, round,
          recipient_id, recipient_email, recipient_name,
          sender_account_id, sender_account_email, sender_display_name, provider,
          subject, status, provider_status_code, error_message,
          attempt_count, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unassigned', '—', 'Không có tài khoản khả dụng', ?, ?, 'failed', 'NO_ELIGIBLE_ACCOUNT', ?, ?, ?, ?)`
      );

      for (const item of queuedItems) {
        upd.run(opts.nowIso, opts.reason.slice(0, 450), item.id);
        insLog.run(
          `dlog_${crypto.randomBytes(8).toString('hex')}`,
          opts.jobId,
          item.id,
          item.campaign_id,
          opts.campaignCode,
          item.round,
          item.recipient_id,
          item.recipient_email,
          item.recipient_name,
          opts.provider || 'smtp',
          opts.subject,
          opts.reason.slice(0, 450),
          item.attempt_count,
          opts.nowIso,
          opts.nowIso
        );
      }

      this.db
        .prepare(
          `UPDATE dispatch_jobs
           SET status = 'completed', wait_reason = NULL, next_send_at = NULL, last_error = ?, completed_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(opts.reason.slice(0, 450), opts.nowIso, opts.nowIso, opts.jobId);

      this.recomputeJobCountsLocked(opts.jobId, opts.nowIso);
      this.db.exec('COMMIT');
      return queuedItems;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public cancelJobAndRemainingItems(jobId: string, nowIso: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE dispatch_queue_items
           SET status = 'cancelled', completed_at = ?, next_retry_at = NULL, error_message = 'Chiến dịch gửi email đã bị người dùng dừng.'
           WHERE job_id = ? AND status IN ('pending', 'queued', 'retry')`
        )
        .run(nowIso, jobId);

      this.db
        .prepare(
          `UPDATE dispatch_jobs
           SET status = 'stopped', wait_reason = NULL, next_send_at = NULL, completed_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nowIso, nowIso, jobId);

      this.recomputeJobCountsLocked(jobId, nowIso);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public retryFailedItemsInJob(
    jobId: string,
    includeNeedsReconciliation: boolean,
    nowIso: string
  ): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const statuses = includeNeedsReconciliation
        ? `('failed', 'bounced', 'unknown', 'needs_reconciliation')`
        : `('failed', 'bounced')`;

      const res = this.db
        .prepare(
          `UPDATE dispatch_queue_items
           SET status = 'pending',
               assigned_account_id = NULL,
               locked_by = NULL,
               locked_at = NULL,
               next_retry_at = NULL,
               error_message = NULL,
               provider_status_code = NULL,
               completed_at = NULL,
               retried_at = ?
           WHERE job_id = ? AND status IN ${statuses}`
        )
        .run(nowIso, jobId);

      const retriedCount = Number(res.changes || 0);
      if (retriedCount > 0) {
        this.db
          .prepare(
            `UPDATE dispatch_jobs
             SET status = 'running', wait_reason = NULL, next_send_at = NULL, completed_at = NULL, last_error = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(nowIso, jobId);
        this.recomputeJobCountsLocked(jobId, nowIso);
      }
      this.db.exec('COMMIT');
      return retriedCount;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Explicitly resolve an 'unknown' (needs reconciliation) queue item after Admin verification.
   * Never guesses: either confirms 'sent' OR explicitly queues for 'retry'.
   */
  public resolveUnknownQueueItem(opts: {
    jobId: string;
    itemId: string;
    resolution: 'sent' | 'retry';
    resolvedBy: string;
    nowIso: string;
  }): { item: StoredQueueItemRow; job: StoredDispatchJobRow; resolvedToRetry: boolean } | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const item = this.db
        .prepare(
          `SELECT * FROM dispatch_queue_items WHERE id = ? AND job_id = ?`
        )
        .get(opts.itemId, opts.jobId) as StoredQueueItemRow | undefined;
      if (!item || (item.status !== 'unknown' && item.status !== 'needs_reconciliation')) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const job = this.db
        .prepare(`SELECT * FROM dispatch_jobs WHERE id = ?`)
        .get(opts.jobId) as StoredDispatchJobRow | undefined;
      if (!job) {
        this.db.exec('ROLLBACK');
        return null;
      }

      if (opts.resolution === 'sent') {
        this.db
          .prepare(
            `UPDATE dispatch_queue_items
             SET status = 'sent',
                 completed_at = COALESCE(completed_at, ?),
                 provider_status_code = 'ADMIN_CONFIRMED_SENT',
                 error_message = NULL,
                 resolved_by = ?,
                 resolved_at = ?
             WHERE id = ?`
          )
          .run(opts.nowIso, opts.resolvedBy, opts.nowIso, item.id);

        const tpl = JSON.parse(job.template_json || '{}') as { subject?: string };
        this.db
          .prepare(
            `INSERT INTO dispatch_logs (
              id, job_id, queue_item_id, campaign_id, campaign_code, round,
              recipient_id, recipient_email, recipient_name,
              sender_account_id, sender_account_email, sender_display_name, provider,
              subject, status, provider_status_code, error_message, attempt_count, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '—', ?, 'smtp', ?, 'sent', 'ADMIN_CONFIRMED_SENT', NULL, ?, ?, ?)`
          )
          .run(
            `dlog_${crypto.randomBytes(8).toString('hex')}`,
            job.id,
            item.id,
            item.campaign_id,
            job.campaign_code,
            item.round,
            item.recipient_id,
            item.recipient_email,
            item.recipient_name,
            item.assigned_account_id || 'manual',
            `Xác nhận thủ công (${opts.resolvedBy})`,
            tpl.subject || 'Khảo sát',
            item.attempt_count || 1,
            item.started_at || opts.nowIso,
            opts.nowIso
          );
      } else {
        this.db
          .prepare(
            `UPDATE dispatch_queue_items
             SET status = 'retry',
                 assigned_account_id = NULL,
                 locked_by = NULL,
                 locked_at = NULL,
                 next_retry_at = ?,
                 completed_at = NULL,
                 retried_at = ?,
                 provider_status_code = 'ADMIN_REQUEUED',
                 error_message = NULL,
                 resolved_by = ?,
                 resolved_at = ?
             WHERE id = ?`
          )
          .run(opts.nowIso, opts.nowIso, opts.resolvedBy, opts.nowIso, item.id);

        if (job.status === 'completed' || job.status === 'stopped' || job.status === 'cancelled' || job.status === 'error') {
          this.db
            .prepare(
              `UPDATE dispatch_jobs
               SET status = 'running', wait_reason = NULL, next_send_at = NULL, completed_at = NULL, updated_at = ?
               WHERE id = ?`
            )
            .run(opts.nowIso, job.id);
        }
      }

      this.recomputeJobCountsLocked(job.id, opts.nowIso);
      const updatedItem = this.db
        .prepare(`SELECT * FROM dispatch_queue_items WHERE id = ?`)
        .get(item.id) as unknown as StoredQueueItemRow;
      const updatedJob = this.db
        .prepare(`SELECT * FROM dispatch_jobs WHERE id = ?`)
        .get(job.id) as unknown as StoredDispatchJobRow;

      this.db.exec('COMMIT');
      return {
        item: updatedItem,
        job: updatedJob,
        resolvedToRetry: opts.resolution === 'retry',
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private recomputeJobCountsLocked(jobId: string, nowIso: string): void {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt FROM dispatch_queue_items WHERE job_id = ? GROUP BY status`
      )
      .all(jobId) as { status: DispatchItemStatus; cnt: number }[];
    const counts: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      counts[r.status] = Number(r.cnt);
      total += Number(r.cnt);
    }
    const sent = counts.sent || 0;
    const failed = (counts.failed || 0) + (counts.bounced || 0);
    const retry = counts.retry || 0;
    const needsRecon = (counts.unknown || 0) + (counts.needs_reconciliation || 0);
    const queued = (counts.pending || 0) + (counts.queued || 0);
    const sending = (counts.processing || 0) + (counts.sending || 0);
    const cancelled = counts.cancelled || 0;

    this.db
      .prepare(
        `UPDATE dispatch_jobs
         SET total_count = ?, sent_count = ?, failed_count = ?, retry_count = ?,
             needs_reconciliation_count = ?, queued_count = ?, sending_count = ?,
             cancelled_count = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        total,
        sent,
        failed,
        retry,
        needsRecon,
        queued,
        sending,
        cancelled,
        nowIso,
        jobId
      );
  }

  public updateJobRuntime(
    jobId: string,
    patch: Partial<{
      status: DispatchJobStatus;
      currentAccountId: string | null;
      currentAccountEmail: string | null;
      currentAccountName: string | null;
      currentBatchIndex: number;
      lastRrCursor: number;
      waitReason: string | null;
      nextSendAt: string | null;
      lastError: string | null;
      completedAt: string | null;
    }>,
    nowIso: string
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [nowIso];

    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.currentAccountId !== undefined) {
      sets.push('current_account_id = ?');
      params.push(patch.currentAccountId);
    }
    if (patch.currentAccountEmail !== undefined) {
      sets.push('current_account_email = ?');
      params.push(patch.currentAccountEmail);
    }
    if (patch.currentAccountName !== undefined) {
      sets.push('current_account_name = ?');
      params.push(patch.currentAccountName);
    }
    if (patch.currentBatchIndex !== undefined) {
      sets.push('current_batch_index = ?');
      params.push(patch.currentBatchIndex);
    }
    if (patch.lastRrCursor !== undefined) {
      sets.push('last_rr_cursor = ?');
      params.push(patch.lastRrCursor);
    }
    if (patch.waitReason !== undefined) {
      sets.push('wait_reason = ?');
      params.push(patch.waitReason);
    }
    if (patch.nextSendAt !== undefined) {
      sets.push('next_send_at = ?');
      params.push(patch.nextSendAt);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(patch.lastError);
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?');
      params.push(patch.completedAt);
    }
    params.push(jobId);

    this.db
      .prepare(`UPDATE dispatch_jobs SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
  }

  /**
   * Crash/Restart recovery:
   * - Any queue item left in 'processing' / 'sending' when server terminated is marked 'unknown'
   *   so it is NEVER automatically resent blindly without confirmation.
   * - Remaining 'pending' / 'retry' items stay queued for automatic continuation if job status is 'running' or 'recovering'.
   * - 'paused' jobs STAY paused until Admin manually resumes.
   * - Daily account quotas in Asia/Ho_Chi_Minh are strictly preserved.
   */
  public recoverInterruptedOnBoot(nowIso: string): {
    reconciledItems: number;
    resumableJobIds: string[];
  } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stuckItems = this.db
        .prepare(
          `SELECT q.*, j.campaign_code, j.template_json
           FROM dispatch_queue_items q
           JOIN dispatch_jobs j ON j.id = q.job_id
           WHERE q.status IN ${PROCESSING_STATUSES_SQL}`
        )
        .all() as unknown as (StoredQueueItemRow & {
        campaign_code: string;
        template_json: string;
      })[];

      const updItem = this.db.prepare(
        `UPDATE dispatch_queue_items
         SET status = 'unknown',
             locked_by = NULL,
             locked_at = NULL,
             completed_at = ?,
             provider_status_code = 'SERVER_RESTART_IN_FLIGHT',
             error_message = 'Tiến trình nền khởi động lại khi đang gửi thư — cần đối chiếu trạng thái trước khi gửi lại để tránh trùng lặp.'
         WHERE id = ?`
      );
      const insLog = this.db.prepare(
        `INSERT INTO dispatch_logs (
          id, job_id, queue_item_id, campaign_id, campaign_code, round,
          recipient_id, recipient_email, recipient_name,
          sender_account_id, sender_account_email, sender_display_name, provider,
          subject, status, provider_status_code, error_message, attempt_count, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'SERVER_RESTART_IN_FLIGHT', ?, ?, ?, ?)`
      );
      const histStmt = this.db.prepare(
        `SELECT email, display_name, provider FROM account_metadata_history WHERE account_id = ?`
      );

      const touchedJobs = new Set<string>();
      for (const item of stuckItems) {
        updItem.run(nowIso, item.id);
        touchedJobs.add(item.job_id);
        const tpl = JSON.parse(item.template_json || '{}') as { subject?: string };
        const accHist = item.assigned_account_id
          ? (histStmt.get(item.assigned_account_id) as
              | { email: string; display_name: string; provider: string }
              | undefined)
          : undefined;
        insLog.run(
          `dlog_${crypto.randomBytes(8).toString('hex')}`,
          item.job_id,
          item.id,
          item.campaign_id,
          item.campaign_code,
          item.round,
          item.recipient_id,
          item.recipient_email,
          item.recipient_name,
          item.assigned_account_id || 'unknown',
          accHist?.email || '—',
          accHist?.display_name || 'Tài khoản trước khởi động lại',
          accHist?.provider || 'smtp',
          tpl.subject || 'Khảo sát',
          'Tiến trình nền khởi động lại khi đang gửi thư — cần đối chiếu trạng thái trước khi gửi lại để tránh trùng lặp.',
          item.attempt_count,
          item.started_at || nowIso,
          nowIso
        );
      }

      // Normalize any legacy 'recovering' jobs back to 'running'
      this.db
        .prepare(`UPDATE dispatch_jobs SET status = 'running', updated_at = ? WHERE status = 'recovering'`)
        .run(nowIso);

      for (const jid of touchedJobs) {
        this.recomputeJobCountsLocked(jid, nowIso);
      }

      const runningJobs = this.db
        .prepare(`SELECT id FROM dispatch_jobs WHERE status = 'running'`)
        .all() as { id: string }[];
      for (const rj of runningJobs) {
        this.recomputeJobCountsLocked(rj.id, nowIso);
      }

      this.db.exec('COMMIT');
      return {
        reconciledItems: stuckItems.length,
        resumableJobIds: runningJobs.map((j) => j.id),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getJobRow(jobId: string): StoredDispatchJobRow | null {
    const row = this.db
      .prepare(`SELECT * FROM dispatch_jobs WHERE id = ?`)
      .get(jobId) as StoredDispatchJobRow | undefined;
    return row || null;
  }

  public hasQueuedItems(jobId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM dispatch_queue_items
         WHERE job_id = ? AND status IN ('pending', 'queued', 'retry')
         LIMIT 1`
      )
      .get(jobId) as { found: number } | undefined;
    return Boolean(row);
  }

  public getJobSnapshot(
    jobId: string,
    publicAccounts: PublicSenderAccount[],
    usageDate: string
  ): DispatchJobSnapshot | null {
    const job = this.getJobRow(jobId);
    if (!job) return null;

    const tpl = JSON.parse(job.template_json || '{}') as { subject?: string };
    const dailyMap = this.getAllDailySentMap(usageDate);
    const runtimeMap = this.getAllAccountRuntimeStates();

    const jobAccountAggs = this.db
      .prepare(
        `SELECT
          assigned_account_id AS account_id,
          SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_cnt,
          SUM(CASE WHEN status IN ('failed', 'bounced') THEN 1 ELSE 0 END) AS fail_cnt
         FROM dispatch_queue_items
         WHERE job_id = ? AND assigned_account_id IS NOT NULL
         GROUP BY assigned_account_id`
      )
      .all(jobId) as { account_id: string; sent_cnt: number; fail_cnt: number }[];
    const aggMap = new Map(jobAccountAggs.map((a) => [a.account_id, a]));

    const histRows = this.db
      .prepare(`SELECT * FROM account_metadata_history`)
      .all() as {
      account_id: string;
      email: string;
      display_name: string;
      provider: SenderProviderFamily;
      provider_subtype: SenderProviderSubtype | null;
      auth_mode: EmailProviderType;
    }[];
    const histMap = new Map(histRows.map((h) => [h.account_id, h]));

    const seenIds = new Set<string>();
    const accountBreakdown: DispatchAccountLiveProgress[] = [];

    for (const acc of publicAccounts) {
      if (job.strategy === 'single' && job.single_account_id && acc.id !== job.single_account_id) {
        if (!aggMap.has(acc.id)) continue;
      }
      seenIds.add(acc.id);
      const agg = aggMap.get(acc.id);
      const sentToday = dailyMap[acc.id] ?? acc.sentToday ?? 0;
      const rt = runtimeMap[acc.id];
      accountBreakdown.push({
        accountId: acc.id,
        displayName: acc.displayName,
        email: acc.email,
        provider: acc.provider,
        providerSubtype: acc.providerSubtype,
        authMode: acc.authMode,
        sentInJob: Number(agg?.sent_cnt || 0),
        failedInJob: Number(agg?.fail_cnt || 0),
        sentToday,
        dailyLimit: acc.dailyLimit,
        remainingToday: Math.max(0, acc.dailyLimit - sentToday),
        isActive: acc.isActive,
        status: acc.status,
        rateLimitedUntil: rt?.rate_limited_until || acc.rateLimitedUntil,
        lastRateLimitError: rt?.last_rate_limit_error || acc.lastRateLimitError,
      });
    }

    for (const [accId, agg] of aggMap.entries()) {
      if (seenIds.has(accId)) continue;
      const hist = histMap.get(accId);
      const sentToday = dailyMap[accId] ?? 0;
      accountBreakdown.push({
        accountId: accId,
        displayName: hist?.display_name || 'Tài khoản đã gỡ khỏi danh sách',
        email: hist?.email || accId,
        provider: hist?.provider || 'gmail',
        providerSubtype: hist?.provider_subtype || undefined,
        authMode: hist?.auth_mode || 'smtp',
        sentInJob: Number(agg.sent_cnt || 0),
        failedInJob: Number(agg.fail_cnt || 0),
        sentToday,
        dailyLimit: sentToday,
        remainingToday: 0,
        isActive: false,
        status: 'disconnected',
      });
    }

    return {
      id: job.id,
      campaignId: job.campaign_id,
      campaignCode: job.campaign_code,
      campaignName: job.campaign_name,
      round: job.round === 2 ? 2 : 1,
      strategy: job.strategy,
      singleAccountId: job.single_account_id || undefined,
      status: job.status,
      totalCount: Number(job.total_count),
      sentCount: Number(job.sent_count),
      failedCount: Number(job.failed_count),
      retryCount: Number(job.retry_count || 0),
      needsReconciliationCount: Number(job.needs_reconciliation_count),
      queuedCount: Number(job.queued_count),
      sendingCount: Number(job.sending_count),
      cancelledCount: Number(job.cancelled_count),
      currentAccountId: job.current_account_id || undefined,
      currentAccountEmail: job.current_account_email || undefined,
      currentAccountName: job.current_account_name || undefined,
      currentBatchIndex: Number(job.current_batch_index || 1),
      scheduleAt: job.schedule_at || undefined,
      waitReason: job.wait_reason || undefined,
      nextSendAt: job.next_send_at || undefined,
      lastError: job.last_error || undefined,
      subject: tpl.subject || '',
      accountBreakdown,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      startedAt: job.started_at || undefined,
      completedAt: job.completed_at || undefined,
    };
  }

  public listJobs(opts: {
    campaignId?: string;
    ownerUid?: string;
    isAdmin?: boolean;
    limit?: number;
  }): StoredDispatchJobRow[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.campaignId) {
      clauses.push('campaign_id = ?');
      params.push(opts.campaignId);
    }
    if (!opts.isAdmin && opts.ownerUid) {
      clauses.push('owner_uid = ?');
      params.push(opts.ownerUid);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(100, Math.max(1, opts.limit || 20));
    params.push(limit);
    return this.db
      .prepare(`SELECT * FROM dispatch_jobs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as StoredDispatchJobRow[];
  }

  public getQueueItems(jobId: string, statusFilter?: string): DispatchQueueItemView[] {
    const clauses = ['job_id = ?'];
    const params: (string | number)[] = [jobId];
    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'pending') {
        clauses.push(`status IN ('pending', 'queued')`);
      } else if (statusFilter === 'processing') {
        clauses.push(`status IN ('processing', 'sending')`);
      } else if (statusFilter === 'unknown') {
        clauses.push(`status IN ('unknown', 'needs_reconciliation')`);
      } else if (statusFilter === 'failed') {
        clauses.push(`status IN ('failed', 'bounced')`);
      } else {
        clauses.push(`status = ?`);
        params.push(statusFilter);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM dispatch_queue_items WHERE ${clauses.join(' AND ')} ORDER BY seq_index ASC LIMIT 1000`
      )
      .all(...params) as unknown as StoredQueueItemRow[];

    return rows.map((r) => ({
      id: r.id,
      jobId: r.job_id,
      campaignId: r.campaign_id,
      round: Number(r.round),
      seqIndex: Number(r.seq_index),
      recipientId: r.recipient_id,
      recipientEmail: r.recipient_email,
      recipientName: r.recipient_name,
      recipientDept: r.recipient_dept || '',
      status:
        r.status === 'queued'
          ? 'pending'
          : r.status === 'sending'
          ? 'processing'
          : r.status === 'needs_reconciliation'
          ? 'unknown'
          : r.status,
      assignedAccountId: r.assigned_account_id || undefined,
      attemptCount: Number(r.attempt_count || 0),
      startedAt: r.started_at || undefined,
      completedAt: r.completed_at || undefined,
      nextRetryAt: r.next_retry_at || undefined,
      messageId: r.message_id || undefined,
      providerStatusCode: r.provider_status_code || undefined,
      errorMessage: r.error_message || undefined,
    }));
  }

  public getJobItemResults(jobId: string): {
    recipientId: string;
    email: string;
    fullName: string;
    status: 'sent' | 'failed' | 'bounced' | 'pending_confirm';
    sentAt: string;
    messageId?: string;
    errorMessage?: string;
    trackingToken?: string;
    senderAccountId?: string;
  }[] {
    const rows = this.db
      .prepare(`SELECT * FROM dispatch_queue_items WHERE job_id = ? ORDER BY seq_index ASC`)
      .all(jobId) as unknown as StoredQueueItemRow[];
    return rows
      .filter(
        (r) =>
          r.status !== 'pending' &&
          r.status !== 'queued' &&
          r.status !== 'processing' &&
          r.status !== 'sending' &&
          r.status !== 'retry' &&
          r.status !== 'cancelled'
      )
      .map((r) => ({
        recipientId: r.recipient_id,
        email: r.recipient_email,
        fullName: r.recipient_name,
        status:
          r.status === 'sent'
            ? 'sent'
            : r.status === 'bounced'
            ? 'bounced'
            : r.status === 'unknown' || r.status === 'needs_reconciliation'
            ? 'pending_confirm'
            : 'failed',
        sentAt: r.completed_at || r.started_at || new Date().toISOString(),
        messageId: r.message_id || undefined,
        errorMessage: r.error_message || undefined,
        trackingToken: r.tracking_token || undefined,
        senderAccountId: r.assigned_account_id || undefined,
      }));
  }

  public queryDispatchLogs(opts: {
    jobId?: string;
    campaignId?: string;
    accountId?: string;
    status?: string;
    limit?: number;
  }): DispatchLogRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.jobId) {
      clauses.push('job_id = ?');
      params.push(opts.jobId);
    }
    if (opts.campaignId) {
      clauses.push('campaign_id = ?');
      params.push(opts.campaignId);
    }
    if (opts.accountId) {
      clauses.push('sender_account_id = ?');
      params.push(opts.accountId);
    }
    if (opts.status && opts.status !== 'all') {
      if (opts.status === 'unknown' || opts.status === 'needs_reconciliation') {
        clauses.push(`status IN ${UNKNOWN_STATUSES_SQL}`);
      } else {
        clauses.push('status = ?');
        params.push(opts.status);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, opts.limit || 200));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM dispatch_logs ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params) as {
      id: string;
      job_id: string;
      queue_item_id: string;
      campaign_id: string;
      campaign_code: string;
      round: number;
      recipient_id: string;
      recipient_email: string;
      recipient_name: string;
      sender_account_id: string;
      sender_account_email: string;
      sender_display_name: string;
      provider: EmailProviderType;
      subject: string;
      status: DispatchItemStatus;
      provider_status_code: string | null;
      message_id: string | null;
      error_message: string | null;
      attempt_count: number;
      started_at: string;
      completed_at: string | null;
      retried_at: string | null;
    }[];

    return rows.map((r) => ({
      id: r.id,
      jobId: r.job_id,
      queueItemId: r.queue_item_id,
      campaignId: r.campaign_id,
      campaignCode: r.campaign_code,
      round: r.round === 2 ? 2 : 1,
      recipientId: r.recipient_id,
      recipientEmail: r.recipient_email,
      recipientName: r.recipient_name,
      senderAccountId: r.sender_account_id,
      senderAccountEmail: r.sender_account_email,
      senderDisplayName: r.sender_display_name,
      provider: r.provider,
      subject: r.subject,
      status: r.status === 'needs_reconciliation' ? 'unknown' : r.status,
      providerStatusCode: r.provider_status_code || undefined,
      messageId: r.message_id || undefined,
      errorMessage: r.error_message || undefined,
      attemptCount: Number(r.attempt_count || 1),
      startedAt: r.started_at,
      completedAt: r.completed_at || undefined,
      retriedAt: r.retried_at || undefined,
    }));
  }

  public getWorkerDashboardAggregates(): {
    runningCampaignsCount: number;
    waitingCampaignsCount: number;
    pausedCampaignsCount: number;
    queueCounts: {
      pending: number;
      processing: number;
      retry: number;
      sent: number;
      failed: number;
      unknown: number;
      cancelled: number;
    };
  } {
    const jobRows = this.db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM dispatch_jobs GROUP BY status`)
      .all() as { status: string; cnt: number }[];
    const jMap: Record<string, number> = {};
    for (const r of jobRows) jMap[r.status] = Number(r.cnt);

    const itemRows = this.db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM dispatch_queue_items GROUP BY status`)
      .all() as { status: string; cnt: number }[];
    const iMap: Record<string, number> = {};
    for (const r of itemRows) iMap[r.status] = Number(r.cnt);

    return {
      runningCampaignsCount: (jMap.running || 0) + (jMap.recovering || 0),
      waitingCampaignsCount: jMap.waiting || 0,
      pausedCampaignsCount: jMap.paused || 0,
      queueCounts: {
        pending: (iMap.pending || 0) + (iMap.queued || 0),
        processing: (iMap.processing || 0) + (iMap.sending || 0),
        retry: iMap.retry || 0,
        sent: iMap.sent || 0,
        failed: (iMap.failed || 0) + (iMap.bounced || 0),
        unknown: (iMap.unknown || 0) + (iMap.needs_reconciliation || 0),
        cancelled: iMap.cancelled || 0,
      },
    };
  }
}
