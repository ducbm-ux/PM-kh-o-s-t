import crypto from 'crypto';
import type {
  DispatchJobSnapshot,
  DispatchStrategy,
  EmailProviderType,
  PublicSenderAccount,
  SenderAccountConnectionStatus,
} from '../types/survey';
import {
  deduplicateBatchRecipients,
  normalizeAccountOperationalConfig,
  toPublicSenderAccount,
  type AttachmentPayload,
  type ServerSenderAccountRecord,
} from '../utils/emailProviders';
import {
  classifyTransportError,
  evaluateAccountEligibility,
} from '../utils/orchestrator';
import {
  OrchestratorDb,
  getUsageDateKey,
  type DispatchTemplateInput,
  type QueuedRecipientInput,
  type StoredDispatchJobRow,
  type StoredQueueItemRow,
} from './orchestratorDb';

export interface RenderedSendPayload {
  account: ServerSenderAccountRecord;
  to: string;
  recipientName: string;
  subject: string;
  html: string;
  text: string;
  attachments?: AttachmentPayload[];
  gmailAccessToken?: string;
}

export interface TransportSendResult {
  messageId: string;
  providerStatusCode?: string;
}

export type DispatchTransportFn = (
  payload: RenderedSendPayload
) => Promise<TransportSendResult>;

export interface ItemOutcomeEvent {
  jobId: string;
  campaignId: string;
  ownerUid: string;
  recipientId: string;
  round: 1 | 2;
  status: 'sent' | 'failed' | 'bounced' | 'pending_confirm';
  sentAt: string;
  errorMessage?: string;
  provider: EmailProviderType;
  accountId: string;
  accountEmail: string;
  subject: string;
  messageId?: string;
}

export interface DispatchEngineDeps {
  db: OrchestratorDb;
  getAccounts: () => ServerSenderAccountRecord[];
  updateAccountStatus?: (
    accountId: string,
    patch: { status?: SenderAccountConnectionStatus; lastError?: string }
  ) => void;
  transport: DispatchTransportFn;
  onTrackingTokenCreated?: (entry: {
    token: string;
    campaignId: string;
    recipientId: string;
    round: 1 | 2;
    createdAt: string;
  }) => void;
  onItemOutcome?: (event: ItemOutcomeEvent) => void;
  onWorkerEvent?: (level: 'info' | 'warn' | 'error', jobId: string | undefined, message: string) => void;
  nowMs?: () => number;
  sleepMs?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxAttemptsPerItem?: number;
}

export function replaceEmailTemplateVars(
  raw: string,
  vars: Record<string, string>,
  escapeHtmlValues: boolean
): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  return raw.replace(
    /\{\{\s*(ho_ten|email|don_vi|ten_ky_khao_sat|link_khao_sat|ten_nguoi_gui)\s*\}\}/g,
    (_, key: string) => {
      const val = vars[key] ?? '';
      return escapeHtmlValues ? esc(val) : val;
    }
  );
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class DispatchEngine {
  private readonly db: OrchestratorDb;
  private readonly getAccounts: () => ServerSenderAccountRecord[];
  private readonly updateAccountStatus?: DispatchEngineDeps['updateAccountStatus'];
  private readonly transport: DispatchTransportFn;
  private readonly onTrackingTokenCreated?: DispatchEngineDeps['onTrackingTokenCreated'];
  private readonly onItemOutcome?: DispatchEngineDeps['onItemOutcome'];
  private readonly onWorkerEvent?: DispatchEngineDeps['onWorkerEvent'];
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly maxAttemptsPerItem: number;

  private readonly activeLoops = new Map<string, Promise<void>>();
  private readonly loopAbortControllers = new Map<string, AbortController>();
  private readonly inFlightAccounts = new Set<string>();
  private readonly jobLastAccountUsed = new Map<string, { accountId: string; completedAtMs: number }>();
  private readonly sessionGmailTokensByJob = new Map<string, string>();
  private readonly workerId = `wrk_${crypto.randomBytes(4).toString('hex')}`;
  private disposed = false;

  constructor(deps: DispatchEngineDeps) {
    this.db = deps.db;
    this.getAccounts = deps.getAccounts;
    this.updateAccountStatus = deps.updateAccountStatus;
    this.transport = deps.transport;
    this.onTrackingTokenCreated = deps.onTrackingTokenCreated;
    this.onItemOutcome = deps.onItemOutcome;
    this.onWorkerEvent = deps.onWorkerEvent;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.sleepMs = deps.sleepMs ?? defaultAbortableSleep;
    this.maxAttemptsPerItem = deps.maxAttemptsPerItem ?? 6;
  }

  public getPublicAccounts(includeClientIdentifiers = true): PublicSenderAccount[] {
    const accounts = this.getAccounts();
    const usageDate = getUsageDateKey(this.nowMs());
    const dailyMap = this.db.getAllDailySentMap(usageDate);
    const runtimeMap = this.db.getAllAccountRuntimeStates();
    return accounts.map((acc, idx) => {
      const rt = runtimeMap[acc.id];
      return toPublicSenderAccount(acc, {
        includeClientIdentifiers,
        sentToday: dailyMap[acc.id] ?? 0,
        rateLimitedUntil: rt?.rate_limited_until || undefined,
        lastRateLimitError: rt?.last_rate_limit_error || undefined,
        lastRateLimitedAt: rt?.last_rate_limited_at || undefined,
        fallbackPriority: idx + 1,
      });
    });
  }

  /**
   * Called on worker/server boot to recover interrupted jobs safely:
   * - Any 'processing'/'sending' item is marked 'unknown' (never blindly duplicated).
   * - Any 'running' job automatically resumes its remaining 'pending'/'retry' items.
   * - 'paused' stays 'paused'.
   * - Daily account quotas in Asia/Ho_Chi_Minh are NOT reset.
   */
  public bootRecover(autoStartLoops = true): { reconciledItems: number; resumedJobIds: string[] } {
    const nowIso = new Date(this.nowMs()).toISOString();
    const rec = this.db.recoverInterruptedOnBoot(nowIso);
    if (rec.reconciledItems > 0 || rec.resumableJobIds.length > 0) {
      this.onWorkerEvent?.(
        rec.reconciledItems > 0 ? 'warn' : 'info',
        undefined,
        `Khôi phục sau khởi động lại: chuyển ${rec.reconciledItems} email đang gửi dở sang trạng thái Unknown (chờ đối chiếu), tiếp tục ${rec.resumableJobIds.length} chiến dịch đang chạy.`
      );
    }
    if (autoStartLoops) {
      for (const jobId of rec.resumableJobIds) {
        this.ensureJobLoopRunning(jobId);
      }
    }
    return {
      reconciledItems: rec.reconciledItems,
      resumedJobIds: rec.resumableJobIds,
    };
  }

  /**
   * Periodic worker tick: promotes scheduled 'waiting' jobs when scheduleAt <= now,
   * and ensures all 'running' jobs have an active loop (including cross-process jobs queued by API server).
   */
  public tick(): { promotedJobIds: string[]; activeJobIds: string[] } {
    if (this.disposed) return { promotedJobIds: [], activeJobIds: [] };
    const nowIso = new Date(this.nowMs()).toISOString();
    const promoted = this.db.promoteDueWaitingJobs(nowIso);
    for (const jid of promoted) {
      this.onWorkerEvent?.('info', jid, 'Chiến dịch đến lịch gửi — bắt đầu xử lý hàng đợi.');
    }
    const runningRows = this.db.listJobs({ isAdmin: true, limit: 50 }).filter((j) => j.status === 'running');
    for (const r of runningRows) {
      this.ensureJobLoopRunning(r.id);
    }
    return {
      promotedJobIds: promoted,
      activeJobIds: runningRows.map((r) => r.id),
    };
  }

  public startJob(
    opts: {
      ownerUid: string;
      campaignId: string;
      campaignCode?: string;
      campaignName: string;
      surveyUrl: string;
      round: 1 | 2;
      strategy: DispatchStrategy;
      singleAccountId?: string;
      scheduleAt?: string;
      allowResendSent?: boolean;
      template: DispatchTemplateInput;
      recipients: QueuedRecipientInput[];
      attachments?: AttachmentPayload[];
      baseUrl: string;
      gmailAccessToken?: string;
    },
    startLoopImmediately = true
  ): { jobId: string; total: number; skippedDuplicates: number; snapshot: DispatchJobSnapshot } {
    const accounts = this.getAccounts();
    for (const acc of accounts) {
      this.db.upsertAccountMetadataHistory(acc, null);
    }

    const alreadyDispatched = opts.allowResendSent
      ? new Set<string>()
      : this.db.getAlreadyDispatchedRecipientIds(opts.campaignId, opts.round);

    const { accepted, skippedIds } = deduplicateBatchRecipients(
      opts.recipients,
      alreadyDispatched
    );

    if (accepted.length === 0) {
      throw new Error(
        'Toàn bộ người nhận trong danh sách đã được gửi trong đợt này hoặc bị trùng lặp.'
      );
    }

    const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;
    if (opts.gmailAccessToken) {
      this.sessionGmailTokensByJob.set(jobId, opts.gmailAccessToken);
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const created = this.db.createJobWithQueue({
      jobId,
      ownerUid: opts.ownerUid,
      campaignId: opts.campaignId,
      campaignCode: opts.campaignCode || opts.campaignId,
      campaignName: opts.campaignName,
      surveyUrl: opts.surveyUrl,
      round: opts.round,
      strategy: opts.strategy,
      singleAccountId: opts.singleAccountId,
      scheduleAt: opts.scheduleAt,
      template: opts.template,
      attachments: opts.attachments,
      baseUrl: opts.baseUrl,
      recipients: accepted,
      nowIso,
    });

    this.onWorkerEvent?.(
      'info',
      jobId,
      created.status === 'waiting'
        ? `Tạo chiến dịch hẹn giờ (${accepted.length} người nhận).`
        : `Khởi tạo chiến dịch gửi nền (${accepted.length} người nhận, chiến lược ${opts.strategy}).`
    );

    if (startLoopImmediately && created.status === 'running') {
      this.ensureJobLoopRunning(jobId);
    }
    const snapshot = this.getJobSnapshot(jobId)!;
    return {
      jobId,
      total: accepted.length,
      skippedDuplicates: skippedIds.length,
      snapshot,
    };
  }

  public getJobSnapshot(jobId: string): DispatchJobSnapshot | null {
    const usageDate = getUsageDateKey(this.nowMs());
    return this.db.getJobSnapshot(jobId, this.getPublicAccounts(false), usageDate);
  }

  public pauseJob(jobId: string): DispatchJobSnapshot | null {
    const row = this.db.getJobRow(jobId);
    if (!row) return null;
    if (row.status === 'running' || row.status === 'queued' || row.status === 'waiting') {
      const nowIso = new Date(this.nowMs()).toISOString();
      this.db.updateJobRuntime(
        jobId,
        { status: 'paused', waitReason: 'Đang tạm dừng theo yêu cầu quản trị viên', nextSendAt: null },
        nowIso
      );
      this.onWorkerEvent?.('info', jobId, 'Chiến dịch đã được tạm dừng.');
      this.wakeJobLoop(jobId);
    }
    return this.getJobSnapshot(jobId);
  }

  public resumeJob(jobId: string, gmailAccessToken?: string, startLoop = true): DispatchJobSnapshot | null {
    const row = this.db.getJobRow(jobId);
    if (!row) return null;
    if (gmailAccessToken) {
      this.sessionGmailTokensByJob.set(jobId, gmailAccessToken);
    }
    if (row.status === 'paused' || row.status === 'waiting') {
      const nowIso = new Date(this.nowMs()).toISOString();
      this.db.updateJobRuntime(
        jobId,
        { status: 'running', waitReason: null, nextSendAt: null },
        nowIso
      );
      this.onWorkerEvent?.('info', jobId, 'Chiến dịch được tiếp tục chạy.');
      if (startLoop) {
        this.ensureJobLoopRunning(jobId);
      }
    }
    return this.getJobSnapshot(jobId);
  }

  public cancelJob(jobId: string): DispatchJobSnapshot | null {
    const row = this.db.getJobRow(jobId);
    if (!row) return null;
    if (
      row.status === 'running' ||
      row.status === 'paused' ||
      row.status === 'queued' ||
      row.status === 'waiting'
    ) {
      this.db.cancelJobAndRemainingItems(jobId, new Date(this.nowMs()).toISOString());
      this.onWorkerEvent?.('warn', jobId, 'Chiến dịch đã bị dừng bởi quản trị viên.');
      this.wakeJobLoop(jobId);
    }
    return this.getJobSnapshot(jobId);
  }

  public retryFailed(
    jobId: string,
    includeNeedsReconciliation = false,
    gmailAccessToken?: string,
    startLoop = true
  ): { retriedCount: number; snapshot: DispatchJobSnapshot | null } {
    if (gmailAccessToken) {
      this.sessionGmailTokensByJob.set(jobId, gmailAccessToken);
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    const retriedCount = this.db.retryFailedItemsInJob(
      jobId,
      includeNeedsReconciliation,
      nowIso
    );
    if (retriedCount > 0) {
      this.onWorkerEvent?.('info', jobId, `Đưa lại ${retriedCount} email lỗi vào hàng đợi gửi lại.`);
      if (startLoop) {
        this.ensureJobLoopRunning(jobId);
      }
    }
    return { retriedCount, snapshot: this.getJobSnapshot(jobId) };
  }

  public resolveUnknownItem(opts: {
    jobId: string;
    itemId: string;
    resolution: 'sent' | 'retry';
    resolvedBy: string;
    startLoop?: boolean;
  }): { snapshot: DispatchJobSnapshot; resolvedToRetry: boolean } | null {
    const nowIso = new Date(this.nowMs()).toISOString();
    const res = this.db.resolveUnknownQueueItem({
      jobId: opts.jobId,
      itemId: opts.itemId,
      resolution: opts.resolution,
      resolvedBy: opts.resolvedBy,
      nowIso,
    });
    if (!res) return null;

    const tpl = JSON.parse(res.job.template_json || '{}') as DispatchTemplateInput;
    if (opts.resolution === 'sent') {
      this.onItemOutcome?.({
        jobId: res.job.id,
        campaignId: res.job.campaign_id,
        ownerUid: res.job.owner_uid,
        recipientId: res.item.recipient_id,
        round: res.job.round === 2 ? 2 : 1,
        status: 'sent',
        sentAt: res.item.completed_at || nowIso,
        provider: 'smtp',
        accountId: res.item.assigned_account_id || 'manual',
        accountEmail: res.job.current_account_email || '—',
        subject: tpl.subject || 'Khảo sát',
      });
    } else if (opts.startLoop !== false) {
      this.ensureJobLoopRunning(res.job.id);
    }

    this.onWorkerEvent?.(
      'info',
      opts.jobId,
      opts.resolution === 'sent'
        ? `Admin (${opts.resolvedBy}) xác nhận ${res.item.recipient_email} đã gửi.`
        : `Admin (${opts.resolvedBy}) xếp hàng gửi lại cho ${res.item.recipient_email}.`
    );

    return {
      snapshot: this.getJobSnapshot(res.job.id)!,
      resolvedToRetry: res.resolvedToRetry,
    };
  }

  public async waitForJobCompletion(jobId: string, timeoutMs = 15000): Promise<DispatchJobSnapshot | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const snap = this.getJobSnapshot(jobId);
      if (!snap) return null;
      if (
        snap.status === 'completed' ||
        snap.status === 'stopped' ||
        snap.status === 'cancelled' ||
        snap.status === 'error'
      ) {
        if (!this.activeLoops.has(jobId)) return snap;
      }
      const loopPromise = this.activeLoops.get(jobId);
      if (loopPromise) {
        await Promise.race([
          loopPromise,
          new Promise((r) => setTimeout(r, 50)),
        ]);
      } else {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return this.getJobSnapshot(jobId);
  }

  public async waitUntilPausedOrIdle(jobId: string, timeoutMs = 5000): Promise<DispatchJobSnapshot | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const loop = this.activeLoops.get(jobId);
      if (!loop) return this.getJobSnapshot(jobId);
      await Promise.race([loop, new Promise((r) => setTimeout(r, 25))]);
    }
    return this.getJobSnapshot(jobId);
  }

  public shutdown(): void {
    this.disposed = true;
    for (const ctrl of this.loopAbortControllers.values()) {
      ctrl.abort();
    }
  }

  private wakeJobLoop(jobId: string): void {
    const ctrl = this.loopAbortControllers.get(jobId);
    if (ctrl) ctrl.abort();
  }

  private wakeAllJobLoops(): void {
    for (const ctrl of this.loopAbortControllers.values()) {
      ctrl.abort();
    }
  }

  private ensureJobLoopRunning(jobId: string): void {
    if (this.disposed) return;
    if (this.activeLoops.has(jobId)) return;
    const p = this.runJobLoop(jobId).finally(() => {
      this.activeLoops.delete(jobId);
      this.loopAbortControllers.delete(jobId);
    });
    this.activeLoops.set(jobId, p);
  }

  private pickNextAccountForJob(job: StoredDispatchJobRow): {
    kind: 'ready' | 'wait' | 'exhausted';
    account?: ServerSenderAccountRecord;
    nextRrCursor?: number;
    waitUntilMs?: number;
    waitReason?: string;
    exhaustedReason?: string;
  } {
    const rawAccounts = this.getAccounts();
    const now = this.nowMs();
    const usageDate = getUsageDateKey(now);
    const dailyMap = this.db.getAllDailySentMap(usageDate);
    const runtimeMap = this.db.getAllAccountRuntimeStates();
    const hasGmailToken = Boolean(this.sessionGmailTokensByJob.get(job.id));

    const sortedRecords = [...rawAccounts].sort((a, b) => {
      const opA = normalizeAccountOperationalConfig(a, 999);
      const opB = normalizeAccountOperationalConfig(b, 999);
      if (opA.priorityOrder !== opB.priorityOrder) {
        return opA.priorityOrder - opB.priorityOrder;
      }
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.email.localeCompare(b.email);
    });

    const candidates =
      job.strategy === 'single' && job.single_account_id
        ? sortedRecords.filter((a) => a.id === job.single_account_id)
        : sortedRecords;

    if (candidates.length === 0) {
      return {
        kind: 'exhausted',
        exhaustedReason:
          job.strategy === 'single'
            ? 'Tài khoản gửi email đã chọn không còn tồn tại trong cấu hình.'
            : 'Chưa có tài khoản gửi email nào được cấu hình trên hệ thống.',
      };
    }

    const structurallyEligible: {
      record: ServerSenderAccountRecord;
      op: ReturnType<typeof normalizeAccountOperationalConfig>;
      remainingToday: number;
      remainingCampaign: number;
      readyAtMs: number;
      waitReason?: string;
      inFlight: boolean;
    }[] = [];

    const nonEligibleReasons: string[] = [];
    let rateLimitReason = '';

    for (const acc of candidates) {
      const rt = runtimeMap[acc.id];
      const sentToday = dailyMap[acc.id] ?? 0;
      const sentInJob = this.db.getAccountSentCountInJob(job.id, acc.id);
      const op = normalizeAccountOperationalConfig(acc, acc.priorityOrder);

      const pubForStruct = toPublicSenderAccount(acc, {
        includeClientIdentifiers: false,
        sentToday,
        lastRateLimitError: rt?.last_rate_limit_error || undefined,
      });

      const structCheck = evaluateAccountEligibility(pubForStruct, {
        sentToday,
        alreadySentInCampaign: sentInJob,
        nowMs: now,
        gmailSessionConnected: hasGmailToken,
      });

      if (!structCheck.eligible) {
        nonEligibleReasons.push(`${acc.email}: ${structCheck.reason}`);
        continue;
      }

      let readyAtMs = now;
      let waitReason: string | undefined;

      if (rt?.rate_limited_until) {
        const rlMs = Date.parse(rt.rate_limited_until);
        if (Number.isFinite(rlMs) && rlMs > readyAtMs) {
          readyAtMs = rlMs;
          const waitSec = Math.max(1, Math.ceil((rlMs - now) / 1000));
          waitReason = `Tài khoản ${acc.email} đang tạm nghỉ do giới hạn nhà cung cấp (${waitSec}s)`;
          if (!rateLimitReason) rateLimitReason = waitReason;
        }
      }

      if (rt?.cooldown_until) {
        const cdMs = Date.parse(rt.cooldown_until);
        if (Number.isFinite(cdMs) && cdMs > readyAtMs) {
          readyAtMs = cdMs;
          const waitSec = Math.max(1, Math.ceil((cdMs - now) / 1000));
          const inBatch = Number(rt.emails_in_current_batch || 0);
          waitReason =
            inBatch === 0
              ? `Nghỉ sau đợt gửi #${Math.max(1, Number(rt.batch_number || 1) - 1)} (${waitSec}s)`
              : `Độ trễ giữa hai email liên tiếp (${waitSec}s)`;
        }
      }

      const lastUsed = this.jobLastAccountUsed.get(job.id);
      if (
        lastUsed &&
        lastUsed.accountId !== acc.id &&
        op.accountSwitchDelaySec > 0
      ) {
        const switchReadyAt =
          lastUsed.completedAtMs + Math.round(op.accountSwitchDelaySec * 1000);
        if (switchReadyAt > readyAtMs) {
          readyAtMs = switchReadyAt;
          const waitSec = Math.max(1, Math.ceil((switchReadyAt - now) / 1000));
          waitReason = `Nghỉ chuyển sang tài khoản ${acc.email} (${waitSec}s)`;
        }
      }

      structurallyEligible.push({
        record: acc,
        op,
        remainingToday: structCheck.remainingToday,
        remainingCampaign: structCheck.remainingCampaign,
        readyAtMs,
        waitReason,
        inFlight: this.inFlightAccounts.has(acc.id),
      });
    }

    if (structurallyEligible.length === 0) {
      return {
        kind: 'exhausted',
        exhaustedReason:
          nonEligibleReasons.slice(0, 3).join(' | ') ||
          'Không còn tài khoản gửi khả dụng hoặc đã đạt hạn mức ngày.',
      };
    }

    let orderedCandidates = structurallyEligible;
    if (job.strategy === 'remaining_quota') {
      orderedCandidates = [...structurallyEligible].sort((a, b) => {
        const capA = Math.min(a.remainingToday, a.remainingCampaign);
        const capB = Math.min(b.remainingToday, b.remainingCampaign);
        if (capB !== capA) return capB - capA;
        return a.op.priorityOrder - b.op.priorityOrder;
      });
    } else if (job.strategy === 'round_robin') {
      const startIdx = Number(job.last_rr_cursor || 0) % structurallyEligible.length;
      orderedCandidates = [
        ...structurallyEligible.slice(startIdx),
        ...structurallyEligible.slice(0, startIdx),
      ];
    }

    for (const cand of orderedCandidates) {
      if (!cand.inFlight && cand.readyAtMs <= now) {
        const origIdx = structurallyEligible.findIndex(
          (x) => x.record.id === cand.record.id
        );
        return {
          kind: 'ready',
          account: cand.record,
          nextRrCursor: (origIdx + 1) % structurallyEligible.length,
        };
      }
    }

    let earliestWaitMs = now + 200;
    let bestWaitReason = rateLimitReason || 'Đang chờ tài khoản sẵn sàng...';
    let foundExplicitWait = false;

    for (const cand of orderedCandidates) {
      if (cand.inFlight) {
        const target = now + 40;
        if (!foundExplicitWait || target < earliestWaitMs) {
          earliestWaitMs = target;
          bestWaitReason = `Đang đồng bộ lượt gửi trên tài khoản ${cand.record.email}`;
          foundExplicitWait = true;
        }
      } else if (!foundExplicitWait || cand.readyAtMs < earliestWaitMs) {
        earliestWaitMs = cand.readyAtMs;
        bestWaitReason = cand.waitReason || 'Đang giãn cách tốc độ gửi email';
        foundExplicitWait = true;
      }
    }

    return {
      kind: 'wait',
      waitUntilMs: Math.max(now + 10, earliestWaitMs),
      waitReason: bestWaitReason,
    };
  }

  private async runJobLoop(jobId: string): Promise<void> {
    while (!this.disposed) {
      const job = this.db.getJobRow(jobId);
      if (!job || job.status !== 'running') {
        break;
      }

      if (!this.db.hasQueuedItems(jobId)) {
        const nowIso = new Date(this.nowMs()).toISOString();
        this.db.updateJobRuntime(
          jobId,
          {
            status: 'completed',
            waitReason: null,
            nextSendAt: null,
            completedAt: nowIso,
          },
          nowIso
        );
        this.onWorkerEvent?.('info', jobId, 'Chiến dịch gửi email hoàn tất.');
        break;
      }

      const nowIsoCheck = new Date(this.nowMs()).toISOString();
      const selection = this.pickNextAccountForJob(job);

      if (selection.kind === 'exhausted') {
        const tpl = JSON.parse(job.template_json || '{}') as DispatchTemplateInput;
        const failedItems = this.db.failRemainingQueuedItems({
          jobId,
          campaignCode: job.campaign_code,
          subject: tpl.subject || 'Khảo sát',
          reason:
            selection.exhaustedReason ||
            'Không còn tài khoản gửi khả dụng hoặc đã hết hạn mức trong ngày.',
          nowIso: nowIsoCheck,
        });
        for (const fi of failedItems) {
          this.onItemOutcome?.({
            jobId: job.id,
            campaignId: job.campaign_id,
            ownerUid: job.owner_uid,
            recipientId: fi.recipient_id,
            round: job.round === 2 ? 2 : 1,
            status: 'failed',
            sentAt: nowIsoCheck,
            errorMessage: selection.exhaustedReason,
            provider: 'smtp',
            accountId: 'unassigned',
            accountEmail: '—',
            subject: tpl.subject || 'Khảo sát',
          });
        }
        this.onWorkerEvent?.('warn', jobId, selection.exhaustedReason || 'Hết tài khoản khả dụng.');
        break;
      }

      if (selection.kind === 'wait') {
        const waitUntilMs = selection.waitUntilMs ?? this.nowMs() + 100;
        const sleepDuration = Math.max(10, waitUntilMs - this.nowMs());
        const nowIso = new Date(this.nowMs()).toISOString();
        this.db.updateJobRuntime(
          jobId,
          {
            waitReason: selection.waitReason || 'Đang chờ giãn cách gửi email',
            nextSendAt: new Date(waitUntilMs).toISOString(),
          },
          nowIso
        );
        const ctrl = new AbortController();
        this.loopAbortControllers.set(jobId, ctrl);
        await this.sleepMs(sleepDuration, ctrl.signal);
        this.loopAbortControllers.delete(jobId);
        continue;
      }

      const account = selection.account!;
      const op = normalizeAccountOperationalConfig(account, account.priorityOrder);
      const usageDate = getUsageDateKey(this.nowMs());
      const nowIso = new Date(this.nowMs()).toISOString();

      if (this.inFlightAccounts.has(account.id)) {
        const ctrl = new AbortController();
        this.loopAbortControllers.set(jobId, ctrl);
        await this.sleepMs(25, ctrl.signal);
        this.loopAbortControllers.delete(jobId);
        continue;
      }
      this.inFlightAccounts.add(account.id);

      let reservedSlot = false;
      let claimedItem: StoredQueueItemRow | null = null;
      const tpl = JSON.parse(job.template_json || '{}') as DispatchTemplateInput;
      const attachments = job.attachments_json
        ? (JSON.parse(job.attachments_json) as AttachmentPayload[])
        : undefined;

      try {
        const reservation = this.db.reserveAccountSendSlot({
          accountId: account.id,
          usageDate,
          dailyLimit: op.dailyLimit,
          jobId: job.id,
          maxPerCampaign: op.maxPerCampaign,
          nowIso,
        });

        if (!reservation.reserved) {
          continue;
        }
        reservedSlot = true;

        claimedItem = this.db.claimNextQueueItem(
          job.id,
          account.id,
          this.workerId,
          nowIso
        );
        if (!claimedItem) {
          this.db.releaseAccountSendSlot(account.id, usageDate, nowIso);
          reservedSlot = false;
          const retryWaitMs = this.db.getNextRetryWaitMs(job.id, nowIso);
          if (retryWaitMs !== null) {
            this.db.updateJobRuntime(
              job.id,
              {
                waitReason: 'Đang chờ đến lượt thử lại các email lỗi tạm thời',
                nextSendAt: new Date(this.nowMs() + retryWaitMs).toISOString(),
              },
              nowIso
            );
            const ctrl = new AbortController();
            this.loopAbortControllers.set(jobId, ctrl);
            await this.sleepMs(retryWaitMs, ctrl.signal);
            this.loopAbortControllers.delete(jobId);
          }
          continue;
        }

        const rtState = this.db.getAccountRuntimeState(account.id);
        this.db.updateJobRuntime(
          job.id,
          {
            currentAccountId: account.id,
            currentAccountEmail: account.email,
            currentAccountName: account.displayName,
            currentBatchIndex: rtState ? Number(rtState.batch_number || 1) : 1,
            lastRrCursor: selection.nextRrCursor ?? job.last_rr_cursor,
            waitReason: null,
            nextSendAt: null,
          },
          nowIso
        );

        const trackingToken = crypto.randomBytes(12).toString('hex');
        const trackingUrl = tpl.enableTrackingPixel
          ? `${job.base_url}/api/track/open/${trackingToken}`
          : '';
        const vars = {
          ho_ten: claimedItem.recipient_name,
          email: claimedItem.recipient_email,
          don_vi: claimedItem.recipient_dept || '',
          ten_ky_khao_sat: job.campaign_name,
          link_khao_sat: job.survey_url,
          ten_nguoi_gui: account.displayName || tpl.senderName,
        };
        const subject = replaceEmailTemplateVars(tpl.subject, vars, false);
        const bodyHtml = replaceEmailTemplateVars(tpl.htmlBody, vars, true);
        const sigHtml = replaceEmailTemplateVars(tpl.signatureHtml || '', vars, true);
        const pixelHtml = trackingUrl
          ? `<img src="${trackingUrl}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;opacity:0;" />`
          : '';
        const fullHtml = `<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;line-height:1.65;color:#1E293B;max-width:660px;margin:0 auto;padding:24px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:8px;"><div>${bodyHtml}</div>${
          sigHtml
            ? `<hr style="border:none;border-top:1px solid #E2E8F0;margin:24px 0 16px;" /><div style="font-size:13px;color:#475569;">${sigHtml}</div>`
            : ''
        }${pixelHtml}</div>`;
        const textBody = fullHtml
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/(p|div|li|tr)>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .trim();

        try {
          const sendRes = await this.transport({
            account,
            to: claimedItem.recipient_email,
            recipientName: claimedItem.recipient_name,
            subject,
            html: fullHtml,
            text: textBody,
            attachments,
            gmailAccessToken: this.sessionGmailTokensByJob.get(job.id),
          });

          const completedAtMs = this.nowMs();
          const completedAtIso = new Date(completedAtMs).toISOString();

          if (trackingUrl && this.onTrackingTokenCreated) {
            this.onTrackingTokenCreated({
              token: trackingToken,
              campaignId: job.campaign_id,
              recipientId: claimedItem.recipient_id,
              round: job.round === 2 ? 2 : 1,
              createdAt: completedAtIso,
            });
          }

          this.db.finalizeQueueItemAndLog({
            jobId: job.id,
            item: claimedItem,
            status: 'sent',
            account: {
              id: account.id,
              email: account.email,
              displayName: account.displayName,
              provider: account.authMode as EmailProviderType,
            },
            campaignCode: job.campaign_code,
            subject,
            messageId: sendRes.messageId,
            trackingToken: trackingUrl ? trackingToken : undefined,
            providerStatusCode: sendRes.providerStatusCode || '200_OK',
            completedAtIso,
          });

          this.onItemOutcome?.({
            jobId: job.id,
            campaignId: job.campaign_id,
            ownerUid: job.owner_uid,
            recipientId: claimedItem.recipient_id,
            round: job.round === 2 ? 2 : 1,
            status: 'sent',
            sentAt: completedAtIso,
            provider: account.authMode as EmailProviderType,
            accountId: account.id,
            accountEmail: account.email,
            subject,
            messageId: sendRes.messageId,
          });

          const outcomeState = this.db.recordAccountSendOutcomeState({
            accountId: account.id,
            emailsPerBatch: op.emailsPerBatch,
            emailDelaySec: op.emailDelaySec,
            batchCooldownSec: op.batchCooldownSec,
            nowMs: completedAtMs,
          });
          this.db.updateJobRuntime(
            job.id,
            { currentBatchIndex: outcomeState.batchNumber },
            completedAtIso
          );
          this.jobLastAccountUsed.set(job.id, {
            accountId: account.id,
            completedAtMs,
          });
        } catch (err: unknown) {
          const errAny = err as {
            httpStatus?: number;
            retryAfter?: string | null;
            smtpCode?: number | string;
            responseCode?: number;
          };
          const classified = classifyTransportError(err, {
            httpStatus: errAny?.httpStatus,
            retryAfterHeader: errAny?.retryAfter,
            smtpCode: errAny?.smtpCode ?? errAny?.responseCode,
          });

          const errNowMs = this.nowMs();
          const errNowIso = new Date(errNowMs).toISOString();

          if (classified.shouldMarkNeedsReconciliation) {
            // Ambiguous outcome: keep conservative quota count & mark 'unknown' (never auto-resend!)
            this.db.finalizeQueueItemAndLog({
              jobId: job.id,
              item: claimedItem,
              status: 'unknown',
              account: {
                id: account.id,
                email: account.email,
                displayName: account.displayName,
                provider: account.authMode as EmailProviderType,
              },
              campaignCode: job.campaign_code,
              subject,
              providerStatusCode: classified.statusCode,
              errorMessage: classified.userMessage,
              completedAtIso: errNowIso,
            });
            this.onItemOutcome?.({
              jobId: job.id,
              campaignId: job.campaign_id,
              ownerUid: job.owner_uid,
              recipientId: claimedItem.recipient_id,
              round: job.round === 2 ? 2 : 1,
              status: 'pending_confirm',
              sentAt: errNowIso,
              errorMessage: classified.userMessage,
              provider: account.authMode as EmailProviderType,
              accountId: account.id,
              accountEmail: account.email,
              subject,
            });
          } else if (classified.shouldPauseAccountCooldown) {
            this.db.releaseAccountSendSlot(account.id, usageDate, errNowIso);
            const untilIso = new Date(
              errNowMs + (classified.retryAfterSec || 30) * 1000
            ).toISOString();
            this.db.setAccountRateLimit(
              account.id,
              untilIso,
              classified.userMessage,
              errNowIso
            );

            if (claimedItem.attempt_count >= this.maxAttemptsPerItem) {
              this.db.finalizeQueueItemAndLog({
                jobId: job.id,
                item: claimedItem,
                status: 'failed',
                account: {
                  id: account.id,
                  email: account.email,
                  displayName: account.displayName,
                  provider: account.authMode as EmailProviderType,
                },
                campaignCode: job.campaign_code,
                subject,
                providerStatusCode: classified.statusCode,
                errorMessage: classified.userMessage,
                completedAtIso: errNowIso,
              });
              this.onItemOutcome?.({
                jobId: job.id,
                campaignId: job.campaign_id,
                ownerUid: job.owner_uid,
                recipientId: claimedItem.recipient_id,
                round: job.round === 2 ? 2 : 1,
                status: 'failed',
                sentAt: errNowIso,
                errorMessage: classified.userMessage,
                provider: account.authMode as EmailProviderType,
                accountId: account.id,
                accountEmail: account.email,
                subject,
              });
            } else {
              this.db.appendAttemptLogOnly({
                jobId: job.id,
                item: claimedItem,
                status: 'retry',
                account: {
                  id: account.id,
                  email: account.email,
                  displayName: account.displayName,
                  provider: account.authMode as EmailProviderType,
                },
                campaignCode: job.campaign_code,
                subject,
                providerStatusCode: classified.statusCode,
                errorMessage: `${classified.userMessage} (Đã xếp retry / chuyển tài khoản khả dụng khác)`,
                completedAtIso: errNowIso,
              });
              this.db.releaseItemBackToPending({
                itemId: claimedItem.id,
                jobId: job.id,
                asRetry: true,
                nextRetryAtIso: errNowIso,
                providerStatusCode: classified.statusCode,
                errorMessage: classified.userMessage,
                nowIso: errNowIso,
              });
            }
            this.db.updateJobRuntime(job.id, { lastError: classified.userMessage }, errNowIso);
          } else if (classified.shouldMarkExpired) {
            this.db.releaseAccountSendSlot(account.id, usageDate, errNowIso);
            this.updateAccountStatus?.(account.id, {
              status: 'expired',
              lastError: classified.userMessage,
            });
            if (
              job.strategy !== 'single' &&
              claimedItem.attempt_count < this.maxAttemptsPerItem
            ) {
              this.db.appendAttemptLogOnly({
                jobId: job.id,
                item: claimedItem,
                status: 'retry',
                account: {
                  id: account.id,
                  email: account.email,
                  displayName: account.displayName,
                  provider: account.authMode as EmailProviderType,
                },
                campaignCode: job.campaign_code,
                subject,
                providerStatusCode: classified.statusCode,
                errorMessage: classified.userMessage,
                completedAtIso: errNowIso,
              });
              this.db.releaseItemBackToPending({
                itemId: claimedItem.id,
                jobId: job.id,
                asRetry: true,
                nextRetryAtIso: errNowIso,
                providerStatusCode: classified.statusCode,
                errorMessage: classified.userMessage,
                nowIso: errNowIso,
              });
            } else {
              this.db.finalizeQueueItemAndLog({
                jobId: job.id,
                item: claimedItem,
                status: 'failed',
                account: {
                  id: account.id,
                  email: account.email,
                  displayName: account.displayName,
                  provider: account.authMode as EmailProviderType,
                },
                campaignCode: job.campaign_code,
                subject,
                providerStatusCode: classified.statusCode,
                errorMessage: classified.userMessage,
                completedAtIso: errNowIso,
              });
              this.onItemOutcome?.({
                jobId: job.id,
                campaignId: job.campaign_id,
                ownerUid: job.owner_uid,
                recipientId: claimedItem.recipient_id,
                round: job.round === 2 ? 2 : 1,
                status: 'failed',
                sentAt: errNowIso,
                errorMessage: classified.userMessage,
                provider: account.authMode as EmailProviderType,
                accountId: account.id,
                accountEmail: account.email,
                subject,
              });
            }
            this.db.updateJobRuntime(job.id, { lastError: classified.userMessage }, errNowIso);
          } else {
            this.db.releaseAccountSendSlot(account.id, usageDate, errNowIso);
            const finalStatus = classified.category === 'bounce' ? 'bounced' : 'failed';
            this.db.finalizeQueueItemAndLog({
              jobId: job.id,
              item: claimedItem,
              status: finalStatus,
              account: {
                id: account.id,
                email: account.email,
                displayName: account.displayName,
                provider: account.authMode as EmailProviderType,
              },
              campaignCode: job.campaign_code,
              subject,
              providerStatusCode: classified.statusCode,
              errorMessage: classified.userMessage,
              completedAtIso: errNowIso,
            });
            this.onItemOutcome?.({
              jobId: job.id,
              campaignId: job.campaign_id,
              ownerUid: job.owner_uid,
              recipientId: claimedItem.recipient_id,
              round: job.round === 2 ? 2 : 1,
              status: finalStatus,
              sentAt: errNowIso,
              errorMessage: classified.userMessage,
              provider: account.authMode as EmailProviderType,
              accountId: account.id,
              accountEmail: account.email,
              subject,
            });
            this.db.updateJobRuntime(job.id, { lastError: classified.userMessage }, errNowIso);
          }
        }
      } catch (unexpectedErr) {
        if (reservedSlot && !claimedItem) {
          this.db.releaseAccountSendSlot(account.id, usageDate, new Date(this.nowMs()).toISOString());
        }
        const msg = unexpectedErr instanceof Error ? unexpectedErr.message : 'Lỗi điều phối gửi email';
        this.db.updateJobRuntime(job.id, { lastError: msg }, new Date(this.nowMs()).toISOString());
      } finally {
        this.inFlightAccounts.delete(account.id);
        this.wakeAllJobLoops();
      }
    }
  }
}
