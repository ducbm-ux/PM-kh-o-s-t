import crypto from 'crypto';
import type { WorkerStatusSnapshot } from '../types/survey';
import type { DispatchEngine } from './dispatchEngine';
import type { InternalDb } from './internalDb';
import { runScheduledBackupIfDue } from './backupManager';
import { getUsageDateKey, type OrchestratorDb } from './orchestratorDb';

export class EmailWorkerService {
  public readonly workerId: string;
  private readonly mode: 'embedded' | 'standalone';
  private readonly internalDb: InternalDb;
  private readonly orchestratorDb: OrchestratorDb;
  private readonly engine: DispatchEngine;
  private readonly startedAtIso: string;

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private backupTimer: ReturnType<typeof setInterval> | null = null;
  private backupInFlight = false;
  private hasLeadership = false;
  private hasBootRecovered = false;
  private lastJobAt: string | null = null;
  private lastError: string | null = null;
  private stopped = false;

  constructor(opts: {
    mode: 'embedded' | 'standalone';
    internalDb: InternalDb;
    orchestratorDb: OrchestratorDb;
    engine: DispatchEngine;
    workerId?: string;
  }) {
    this.mode = opts.mode;
    this.internalDb = opts.internalDb;
    this.orchestratorDb = opts.orchestratorDb;
    this.engine = opts.engine;
    this.workerId = opts.workerId || `ewrk_${opts.mode}_${crypto.randomBytes(3).toString('hex')}`;
    this.startedAtIso = new Date().toISOString();
  }

  public start(): boolean {
    if (this.stopped) return false;
    const acquired = this.renewLeaseAndMaybeRecover();

    this.heartbeatTimer = setInterval(() => {
      this.renewLeaseAndMaybeRecover();
    }, 5_000);

    this.pollTimer = setInterval(() => {
      if (this.hasLeadership && !this.stopped) {
        try {
          const res = this.engine.tick();
          if (res.promotedJobIds.length > 0 || res.activeJobIds.length > 0) {
            this.lastJobAt = new Date().toISOString();
          }
          this.lastError = null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : 'Lỗi chu kỳ worker';
          this.internalDb.addWorkerLog({
            level: 'error',
            workerId: this.workerId,
            message: 'Lỗi trong chu kỳ xử lý hàng đợi email',
            details: this.lastError,
          });
        }
      }
    }, 2_000);

    this.backupTimer = setInterval(() => {
      if (!this.hasLeadership || this.stopped || this.backupInFlight) return;
      this.backupInFlight = true;
      void runScheduledBackupIfDue(this.internalDb)
        .catch((err) => {
          this.internalDb.addWorkerLog({
            level: 'error',
            workerId: this.workerId,
            message: 'Lỗi kiểm tra lịch sao lưu CSDL tự động',
            details: err instanceof Error ? err.message : 'Lỗi không xác định',
          });
        })
        .finally(() => {
          this.backupInFlight = false;
        });
    }, 30_000);

    return acquired;
  }

  private renewLeaseAndMaybeRecover(): boolean {
    if (this.stopped) return false;
    try {
      const ok = this.internalDb.tryAcquireWorkerLease({
        workerId: this.workerId,
        pid: process.pid,
        mode: this.mode,
        leaseDurationMs: 20_000,
        lastStartedAt: this.startedAtIso,
        lastJobAt: this.lastJobAt,
        lastError: this.lastError,
      });

      if (ok && !this.hasLeadership) {
        this.hasLeadership = true;
        this.internalDb.addWorkerLog({
          level: 'info',
          workerId: this.workerId,
          message: `Worker nền (${this.mode}, PID ${process.pid}) đã tiếp quản quyền xử lý hàng đợi email.`,
        });
        if (!this.hasBootRecovered) {
          this.hasBootRecovered = true;
          this.engine.bootRecover(true);
        }
      } else if (!ok && this.hasLeadership) {
        this.hasLeadership = false;
      }
      return ok;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Lease error';
      return false;
    }
  }

  public isLeading(): boolean {
    return this.hasLeadership;
  }

  public runHealthCheck(): {
    ok: boolean;
    message: string;
    snapshot: WorkerStatusSnapshot;
  } {
    const snap = this.getStatusSnapshot();
    const ok = snap.status === 'active';
    const message = ok
      ? `Worker đang hoạt động bình thường (${snap.mode}, PID ${snap.pid}). Hàng đợi: ${snap.queueCounts.pending} chờ gửi, ${snap.queueCounts.processing} đang xử lý, ${snap.queueCounts.unknown} unknown.`
      : snap.status === 'stale'
      ? 'Cảnh báo: Heartbeat của Worker bị trễ hạn — tiến trình nền có thể đang treo hoặc vừa khởi động lại.'
      : 'Cảnh báo: Worker nền hiện đang dừng (stopped). Các chiến dịch chờ sẽ chưa được gửi cho đến khi Worker hoạt động trở lại.';
    this.internalDb.addWorkerLog({
      level: ok ? 'info' : 'warn',
      workerId: this.workerId,
      message: `Kiểm tra sức khỏe Worker: ${message}`,
    });
    return { ok, message, snapshot: snap };
  }

  public getStatusSnapshot(): WorkerStatusSnapshot {
    const row = this.internalDb.getWorkerStatusRow();
    const aggs = this.orchestratorDb.getWorkerDashboardAggregates();
    const nowIso = new Date().toISOString();
    return {
      workerId: row?.workerId || this.workerId,
      pid: row?.pid ?? process.pid,
      status: row?.status || 'stopped',
      mode: row?.mode || this.mode,
      lastStartedAt: row?.lastStartedAt || this.startedAtIso,
      lastHeartbeatAt: row?.lastHeartbeatAt || nowIso,
      leaseExpiresAt: row?.leaseExpiresAt || nowIso,
      lastJobAt: row?.lastJobAt || this.lastJobAt || undefined,
      lastError: row?.lastError || this.lastError || undefined,
      runningCampaignsCount: aggs.runningCampaignsCount,
      waitingCampaignsCount: aggs.waitingCampaignsCount,
      pausedCampaignsCount: aggs.pausedCampaignsCount,
      queueCounts: aggs.queueCounts,
      timezone: process.env.TZ || 'Asia/Ho_Chi_Minh',
      usageDateKey: getUsageDateKey(Date.now()),
    };
  }

  public stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    this.engine.shutdown();
    if (this.hasLeadership) {
      this.internalDb.addWorkerLog({
        level: 'warn',
        workerId: this.workerId,
        message: `Worker nền (${this.mode}, PID ${process.pid}) đã dừng an toàn.`,
      });
      this.internalDb.releaseWorkerLease(this.workerId);
      this.hasLeadership = false;
    }
  }
}
