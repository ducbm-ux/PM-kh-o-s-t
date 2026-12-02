import fs from 'fs';
import path from 'path';
import type { BackupHistoryRecord } from '../types/survey';
import type { InternalDb } from './internalDb';
import { MssqlDataRepository } from './mssqlConnector';

export const BACKUP_DIR = path.resolve(process.cwd(), '.data', 'backups');

export interface BackupArchivePayload {
  manifest: {
    format: 'qa-email-survey-backup';
    version: 2;
    exportedAt: string;
    exportedBy: string;
    dbType: string;
    notes: string;
    counts: {
      academicYears: number;
      campaigns: number;
      recipients: number;
      sendLogs: number;
      reconciliations: number;
      dispatchJobs: number;
      dispatchLogs: number;
    };
  };
  data: {
    academicYears: Record<string, unknown>[];
    surveyPeriods: Record<string, unknown>[];
    recipients: Record<string, unknown>[];
    sendLogs: Record<string, unknown>[];
    reconciliations: Record<string, unknown>[];
    trackingEvents: Record<string, unknown>[];
    systemSettings: Record<string, unknown>[];
    dispatchJobs: Record<string, unknown>[];
    dispatchQueueItems: Record<string, unknown>[];
    dispatchLogs: Record<string, unknown>[];
    accountDailyUsage: Record<string, unknown>[];
    accountMetadataHistory: Record<string, unknown>[];
  };
}

export function ensureBackupDir(): void {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  }
}

export function resolveSafeBackupPath(fileName: string): string {
  const clean = (fileName || '').trim();
  if (!clean || !/^[a-zA-Z0-9._-]+\.json$/.test(clean)) {
    throw new Error('Tên tệp sao lưu không hợp lệ.');
  }
  ensureBackupDir();
  const resolved = path.resolve(BACKUP_DIR, clean);
  if (!resolved.startsWith(BACKUP_DIR + path.sep)) {
    throw new Error('Đường dẫn tệp sao lưu không hợp lệ.');
  }
  return resolved;
}

export async function createServerBackup(
  internalDb: InternalDb,
  opts: { createdBy: string; notes?: string }
): Promise<BackupHistoryRecord> {
  ensureBackupDir();
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = `qa_backup_${stamp}.json`;
  const targetPath = resolveSafeBackupPath(fileName);

  const cfg = internalDb.getServerDbConfigInternal();

  let academicYears: Record<string, unknown>[];
  let surveyPeriods: Record<string, unknown>[];
  let recipients: Record<string, unknown>[];
  let sendLogs: Record<string, unknown>[];
  let reconciliations: Record<string, unknown>[];
  let trackingEvents: Record<string, unknown>[];
  let systemSettings: Record<string, unknown>[];
  let dispatchJobs: Record<string, unknown>[];
  let dispatchQueueItems: Record<string, unknown>[];
  let dispatchLogs: Record<string, unknown>[];
  let accountDailyUsage: Record<string, unknown>[];
  let accountMetadataHistory: Record<string, unknown>[];

  if (cfg.dbType === 'mssql') {
    const repo = new MssqlDataRepository(cfg);
    const exported = await repo.exportBackupTables();
    academicYears = exported.academic_years || [];
    surveyPeriods = exported.survey_periods || [];
    recipients = exported.recipients || [];
    sendLogs = exported.send_logs || [];
    reconciliations = exported.reconciliations || [];
    trackingEvents = exported.tracking_events || [];
    systemSettings = exported.system_settings || [];
    dispatchJobs = exported.dispatch_jobs || [];
    dispatchQueueItems = exported.dispatch_queue_items || [];
    dispatchLogs = exported.dispatch_logs || [];
    accountDailyUsage = exported.account_daily_usage || [];
    accountMetadataHistory = exported.account_metadata_history || [];
  } else {
    academicYears = internalDb.db
      .prepare(`SELECT * FROM academic_years`)
      .all() as Record<string, unknown>[];
    surveyPeriods = internalDb.db
      .prepare(`SELECT * FROM survey_periods`)
      .all() as Record<string, unknown>[];
    recipients = internalDb.db
      .prepare(`SELECT * FROM recipients`)
      .all() as Record<string, unknown>[];
    sendLogs = internalDb.db
      .prepare(`SELECT * FROM send_logs`)
      .all() as Record<string, unknown>[];
    reconciliations = internalDb.db
      .prepare(`SELECT * FROM reconciliations`)
      .all() as Record<string, unknown>[];
    trackingEvents = internalDb.db
      .prepare(`SELECT * FROM tracking_events`)
      .all() as Record<string, unknown>[];
    systemSettings = internalDb.db
      .prepare(`SELECT * FROM system_settings`)
      .all() as Record<string, unknown>[];
    dispatchJobs = internalDb.db
      .prepare(`SELECT * FROM dispatch_jobs`)
      .all() as Record<string, unknown>[];
    dispatchQueueItems = internalDb.db
      .prepare(`SELECT * FROM dispatch_queue_items`)
      .all() as Record<string, unknown>[];
    dispatchLogs = internalDb.db
      .prepare(`SELECT * FROM dispatch_logs`)
      .all() as Record<string, unknown>[];
    accountDailyUsage = internalDb.db
      .prepare(`SELECT * FROM account_daily_usage`)
      .all() as Record<string, unknown>[];
    accountMetadataHistory = internalDb.db
      .prepare(`SELECT * FROM account_metadata_history`)
      .all() as Record<string, unknown>[];
  }

  const payload: BackupArchivePayload = {
    manifest: {
      format: 'qa-email-survey-backup',
      version: 2,
      exportedAt: now.toISOString(),
      exportedBy: opts.createdBy,
      dbType: cfg.dbType,
      notes: opts.notes || 'Sao lưu thủ công từ Quản trị hệ thống',
      counts: {
        academicYears: academicYears.length,
        campaigns: surveyPeriods.length,
        recipients: recipients.length,
        sendLogs: sendLogs.length,
        reconciliations: reconciliations.length,
        dispatchJobs: dispatchJobs.length,
        dispatchLogs: dispatchLogs.length,
      },
    },
    data: {
      academicYears,
      surveyPeriods,
      recipients,
      sendLogs,
      reconciliations,
      trackingEvents,
      systemSettings,
      dispatchJobs,
      dispatchQueueItems,
      dispatchLogs,
      accountDailyUsage,
      accountMetadataHistory,
    },
  };

  const jsonStr = JSON.stringify(payload, null, 2);
  fs.writeFileSync(targetPath, jsonStr, { mode: 0o600 });
  const stat = fs.statSync(targetPath);

  return internalDb.addBackupHistory({
    fileName,
    fileSize: stat.size,
    dbType: cfg.dbType,
    createdBy: opts.createdBy,
    notes: payload.manifest.notes,
  });
}

export function validateBackupArchive(rawPayload: unknown): {
  valid: boolean;
  error?: string;
  manifest?: BackupArchivePayload['manifest'];
  payload?: BackupArchivePayload;
} {
  if (!rawPayload || typeof rawPayload !== 'object') {
    return { valid: false, error: 'Tệp sao lưu không phải định dạng JSON hợp lệ.' };
  }
  const obj = rawPayload as Partial<BackupArchivePayload>;
  if (obj.manifest?.format !== 'qa-email-survey-backup' || !obj.data) {
    return {
      valid: false,
      error: 'Cấu trúc tệp sao lưu không khớp định dạng chuẩn qa-email-survey-backup.',
    };
  }
  if (!Array.isArray(obj.data.academicYears) || !Array.isArray(obj.data.surveyPeriods)) {
    return { valid: false, error: 'Thiếu dữ liệu năm học hoặc kỳ lấy ý kiến trong bản sao lưu.' };
  }
  return {
    valid: true,
    manifest: obj.manifest,
    payload: obj as BackupArchivePayload,
  };
}

function restoreTableRows(
  internalDb: InternalDb,
  table: string,
  rows: Record<string, unknown>[] | undefined
): number {
  internalDb.db.prepare(`DELETE FROM ${table}`).run();
  if (!rows || rows.length === 0) return 0;

  const validCols = (
    internalDb.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  ).map((c) => c.name);
  const cols = Object.keys(rows[0]).filter((c) => validCols.includes(c));
  if (cols.length === 0) return 0;

  const placeholders = cols.map(() => '?').join(', ');
  const stmt = internalDb.db.prepare(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`
  );
  for (const r of rows) {
    stmt.run(...cols.map((c) => (r[c] ?? null) as string | number | null));
  }
  return rows.length;
}

export async function restoreBackupArchive(
  internalDb: InternalDb,
  payload: BackupArchivePayload,
  sourceFileName?: string
): Promise<{ restoredCounts: Record<string, number> }> {
  const { data } = payload;
  const cfg = internalDb.getServerDbConfigInternal();

  if (cfg.dbType === 'mssql') {
    const repo = new MssqlDataRepository(cfg);
    const tableCounts = await repo.restoreBackupTables({
      academic_years: data.academicYears,
      survey_periods: data.surveyPeriods,
      recipients: data.recipients,
      send_logs: data.sendLogs,
      reconciliations: data.reconciliations,
      tracking_events: data.trackingEvents,
      system_settings: data.systemSettings,
      dispatch_jobs: data.dispatchJobs,
      dispatch_queue_items: data.dispatchQueueItems,
      dispatch_logs: data.dispatchLogs,
      account_daily_usage: data.accountDailyUsage,
      account_metadata_history: data.accountMetadataHistory,
    });
    if (sourceFileName) {
      internalDb.markBackupRestored(sourceFileName);
    }
    return {
      restoredCounts: {
        academicYears: tableCounts.academic_years || 0,
        surveyPeriods: tableCounts.survey_periods || 0,
        recipients: tableCounts.recipients || 0,
        sendLogs: tableCounts.send_logs || 0,
        reconciliations: tableCounts.reconciliations || 0,
        trackingEvents: tableCounts.tracking_events || 0,
        systemSettings: tableCounts.system_settings || 0,
        dispatchJobs: tableCounts.dispatch_jobs || 0,
        dispatchQueueItems: tableCounts.dispatch_queue_items || 0,
        dispatchLogs: tableCounts.dispatch_logs || 0,
        accountDailyUsage: tableCounts.account_daily_usage || 0,
        accountMetadataHistory: tableCounts.account_metadata_history || 0,
      },
    };
  }

  internalDb.db.exec('BEGIN IMMEDIATE');
  try {
    const restoredCounts = {
      academicYears: restoreTableRows(internalDb, 'academic_years', data.academicYears),
      surveyPeriods: restoreTableRows(internalDb, 'survey_periods', data.surveyPeriods),
      recipients: restoreTableRows(internalDb, 'recipients', data.recipients),
      sendLogs: restoreTableRows(internalDb, 'send_logs', data.sendLogs),
      reconciliations: restoreTableRows(internalDb, 'reconciliations', data.reconciliations),
      trackingEvents: restoreTableRows(internalDb, 'tracking_events', data.trackingEvents),
      systemSettings: restoreTableRows(internalDb, 'system_settings', data.systemSettings),
      dispatchJobs: restoreTableRows(internalDb, 'dispatch_jobs', data.dispatchJobs),
      dispatchQueueItems: restoreTableRows(internalDb, 'dispatch_queue_items', data.dispatchQueueItems),
      dispatchLogs: restoreTableRows(internalDb, 'dispatch_logs', data.dispatchLogs),
      accountDailyUsage: restoreTableRows(internalDb, 'account_daily_usage', data.accountDailyUsage),
      accountMetadataHistory: restoreTableRows(
        internalDb,
        'account_metadata_history',
        data.accountMetadataHistory
      ),
    };
    internalDb.db.exec('COMMIT');

    if (sourceFileName) {
      internalDb.markBackupRestored(sourceFileName);
    }
    return { restoredCounts };
  } catch (err) {
    internalDb.db.exec('ROLLBACK');
    throw err;
  }
}
