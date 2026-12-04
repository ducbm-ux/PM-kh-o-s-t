import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client as PgClient } from 'pg';
import mysql from 'mysql2/promise';
import type {
  BackupHistoryRecord,
  BackupScope,
  BackupStorageInfo,
  BackupTriggerType,
  BackupValidationManifest,
} from '../types/survey';
import {
  getBackupMethodDescription,
  isScheduledBackupDue,
  selectBackupsEligibleForPrune,
} from '../utils/backupPolicy';
import type { InternalDb, ServerDbConfigInternal } from './internalDb';
import { MssqlDataRepository } from './mssqlConnector';

export const BACKUP_DIR = path.resolve(process.cwd(), '.data', 'backups');

export type BackupDataKey =
  | 'academicYears'
  | 'surveyPeriods'
  | 'recipients'
  | 'sendLogs'
  | 'reconciliations'
  | 'trackingEvents'
  | 'systemSettings'
  | 'dispatchJobs'
  | 'dispatchQueueItems'
  | 'dispatchLogs'
  | 'accountDailyUsage'
  | 'accountMetadataHistory';

const TABLE_TO_KEY: { table: string; key: BackupDataKey }[] = [
  { table: 'academic_years', key: 'academicYears' },
  { table: 'survey_periods', key: 'surveyPeriods' },
  { table: 'recipients', key: 'recipients' },
  { table: 'send_logs', key: 'sendLogs' },
  { table: 'reconciliations', key: 'reconciliations' },
  { table: 'tracking_events', key: 'trackingEvents' },
  { table: 'system_settings', key: 'systemSettings' },
  { table: 'dispatch_jobs', key: 'dispatchJobs' },
  { table: 'dispatch_queue_items', key: 'dispatchQueueItems' },
  { table: 'dispatch_logs', key: 'dispatchLogs' },
  { table: 'account_daily_usage', key: 'accountDailyUsage' },
  { table: 'account_metadata_history', key: 'accountMetadataHistory' },
];

const SCOPE_DATA_KEYS: Record<BackupScope, BackupDataKey[]> = {
  all: TABLE_TO_KEY.map((t) => t.key),
  business_only: [
    'academicYears',
    'surveyPeriods',
    'recipients',
    'sendLogs',
    'reconciliations',
    'trackingEvents',
    'systemSettings',
  ],
  operations_only: [
    'sendLogs',
    'reconciliations',
    'dispatchJobs',
    'dispatchQueueItems',
    'dispatchLogs',
    'accountDailyUsage',
    'accountMetadataHistory',
  ],
};

export interface BackupArchiveData {
  academicYears?: Record<string, unknown>[];
  surveyPeriods?: Record<string, unknown>[];
  recipients?: Record<string, unknown>[];
  sendLogs?: Record<string, unknown>[];
  reconciliations?: Record<string, unknown>[];
  trackingEvents?: Record<string, unknown>[];
  systemSettings?: Record<string, unknown>[];
  dispatchJobs?: Record<string, unknown>[];
  dispatchQueueItems?: Record<string, unknown>[];
  dispatchLogs?: Record<string, unknown>[];
  accountDailyUsage?: Record<string, unknown>[];
  accountMetadataHistory?: Record<string, unknown>[];
}

export interface BackupArchivePayload {
  manifest: {
    format: 'qa-email-survey-backup';
    version: number;
    exportedAt: string;
    exportedBy: string;
    dbType: string;
    scope?: BackupScope;
    triggerType?: BackupTriggerType;
    checksumSha256?: string;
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
  data: BackupArchiveData;
}

function sanitizeSqlIdentifier(name: string, fallback: string): string {
  const cleaned = (name || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
  return cleaned || fallback;
}

const FORBIDDEN_SYSTEM_PREFIXES = [
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
];

export function resolveSafeBackupDirectory(customDir?: string): string {
  const raw = (customDir || '').trim();
  if (!raw) return BACKUP_DIR;
  if (raw.includes('\0')) {
    throw new Error('Đường dẫn thư mục sao lưu chứa ký tự không hợp lệ.');
  }
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) {
    throw new Error('Đường dẫn thư mục sao lưu không được phép chứa "..".');
  }
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(process.cwd(), raw);
  if (resolved === '/' || resolved === path.parse(resolved).root) {
    throw new Error('Không thể sử dụng thư mục gốc hệ điều hành làm thư mục sao lưu.');
  }
  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (resolved === prefix || resolved.startsWith(prefix + path.sep)) {
      throw new Error(`Không được phép lưu tệp sao lưu vào thư mục hệ thống (${prefix}).`);
    }
  }
  return resolved;
}

export function ensureBackupDir(customDir?: string): string {
  const dir = resolveSafeBackupDirectory(customDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function resolveSafeBackupPath(fileName: string, customDir?: string): string {
  const clean = (fileName || '').trim();
  if (!clean || !/^[a-zA-Z0-9._-]+\.json$/.test(clean)) {
    throw new Error('Tên tệp sao lưu không hợp lệ.');
  }
  const dir = ensureBackupDir(customDir);
  const resolved = path.resolve(dir, clean);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new Error('Đường dẫn tệp sao lưu không hợp lệ.');
  }
  return resolved;
}

export function computeBackupDataChecksum(data: BackupArchiveData): string {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function inspectBackupStorage(
  internalDb: InternalDb,
  customDir?: string
): BackupStorageInfo {
  const cfg = internalDb.getServerDbConfigInternal();
  const backupCfg = internalDb.getBackupConfig();
  const dirInput = customDir !== undefined ? customDir : backupCfg.backupDir;

  let resolvedDir = BACKUP_DIR;
  let exists = false;
  let writable = false;
  let writeError: string | undefined;
  let totalFiles = 0;
  let usedBytes = 0;
  let diskTotalBytes: number | null = null;
  let diskFreeBytes: number | null = null;

  try {
    resolvedDir = resolveSafeBackupDirectory(dirInput);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    }
    exists = fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory();
    if (!exists) {
      writeError = 'Đường dẫn không phải là thư mục hợp lệ.';
    } else {
      const probe = path.join(resolvedDir, `.write_probe_${process.pid}_${Date.now()}`);
      fs.writeFileSync(probe, 'ok', { mode: 0o600 });
      fs.unlinkSync(probe);
      writable = true;

      const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          totalFiles += 1;
          try {
            const st = fs.statSync(path.join(resolvedDir, entry.name));
            usedBytes += st.size;
          } catch {
            // ignore stat error
          }
        }
      }

      if (typeof fs.statfsSync === 'function') {
        const statfs = fs.statfsSync(resolvedDir);
        const bsize = Number(statfs.bsize || 0);
        const blocks = Number(statfs.blocks || 0);
        const bavail = Number(statfs.bavail ?? statfs.bfree ?? 0);
        if (bsize > 0 && blocks > 0) {
          diskTotalBytes = bsize * blocks;
          diskFreeBytes = bsize * bavail;
        }
      }
    }
  } catch (err) {
    writable = false;
    writeError = err instanceof Error ? err.message : 'Không thể truy cập thư mục sao lưu.';
  }

  return {
    backupDir: dirInput || '.data/backups',
    resolvedDir,
    exists,
    writable,
    writeError,
    totalFiles,
    usedBytes,
    diskTotalBytes,
    diskFreeBytes,
    activeDbType: cfg.dbType,
    backupMethodLabel: getBackupMethodDescription(cfg.dbType),
  };
}

// ==================== ENGINE-SPECIFIC EXPORT / RESTORE ====================

async function createPgClient(cfg: ServerDbConfigInternal): Promise<PgClient> {
  const client = new PgClient({
    host: cfg.dbHost,
    port: Number(cfg.dbPort || 5432),
    database: cfg.dbName || 'qa_email_survey',
    user: cfg.dbUser,
    password: cfg.dbPasswordPlain || '',
    ssl: cfg.dbSsl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 10000,
  });
  await client.connect();
  return client;
}

async function createMysqlConn(cfg: ServerDbConfigInternal): Promise<mysql.Connection> {
  return mysql.createConnection({
    host: cfg.dbHost,
    port: Number(cfg.dbPort || 3306),
    database: cfg.dbName,
    user: cfg.dbUser,
    password: cfg.dbPasswordPlain || '',
    ssl: cfg.dbSsl ? { rejectUnauthorized: false } : undefined,
    connectTimeout: 10000,
  });
}

async function exportTablesForScope(
  internalDb: InternalDb,
  cfg: ServerDbConfigInternal,
  keysToExport: BackupDataKey[]
): Promise<BackupArchiveData> {
  const selectedTables = TABLE_TO_KEY.filter((t) => keysToExport.includes(t.key));
  const out: BackupArchiveData = {};

  if (cfg.dbType === 'mssql') {
    const repo = new MssqlDataRepository(cfg);
    const exported = await repo.exportBackupTables();
    for (const item of selectedTables) {
      out[item.key] = (exported[item.table] || []) as Record<string, unknown>[];
    }
    return out;
  }

  if (cfg.dbType === 'postgresql') {
    const schema = sanitizeSqlIdentifier(cfg.dbSchema || 'public', 'public');
    const client = await createPgClient(cfg);
    try {
      for (const item of selectedTables) {
        const res = await client.query(`SELECT * FROM "${schema}"."${item.table}"`);
        out[item.key] = (res.rows || []) as Record<string, unknown>[];
      }
      return out;
    } finally {
      try {
        await client.end();
      } catch {
        // ignore close error
      }
    }
  }

  if (cfg.dbType === 'mysql' || cfg.dbType === 'mariadb') {
    const conn = await createMysqlConn(cfg);
    try {
      for (const item of selectedTables) {
        const [rows] = await conn.query(`SELECT * FROM \`${item.table}\``);
        out[item.key] = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
      }
      return out;
    } finally {
      try {
        await conn.end();
      } catch {
        // ignore close error
      }
    }
  }

  // Default: SQLite WAL (internalDb)
  for (const item of selectedTables) {
    out[item.key] = internalDb.db
      .prepare(`SELECT * FROM ${item.table}`)
      .all() as Record<string, unknown>[];
  }
  return out;
}

function normalizeSqliteValue(val: unknown): string | number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') return JSON.stringify(val);
  return val as string | number;
}

function restoreSqliteTableRows(
  internalDb: InternalDb,
  table: string,
  rows: Record<string, unknown>[]
): number {
  internalDb.db.prepare(`DELETE FROM ${table}`).run();
  if (rows.length === 0) return 0;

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
    stmt.run(...cols.map((c) => normalizeSqliteValue(r[c])));
  }
  return rows.length;
}

function normalizePgValue(val: unknown, dataType: string): unknown {
  if (val === null || val === undefined) return null;
  if (dataType === 'boolean') {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') return val === 'true' || val === '1' || val === 't';
  }
  return val;
}

function normalizeMysqlValue(val: unknown, dataType: string): string | number | boolean | null {
  if (val === null || val === undefined) return null;
  if (dataType === 'tinyint') {
    if (typeof val === 'boolean') return val ? 1 : 0;
  }
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') return JSON.stringify(val);
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  return String(val);
}

// ==================== BACKUP CREATION & PRUNING ====================

export async function createServerBackup(
  internalDb: InternalDb,
  opts: {
    createdBy: string;
    notes?: string;
    triggerType?: BackupTriggerType;
    scope?: BackupScope;
    backupDir?: string;
  }
): Promise<BackupHistoryRecord> {
  const backupCfg = internalDb.getBackupConfig();
  const targetDir = opts.backupDir !== undefined ? opts.backupDir : backupCfg.backupDir;
  const scope: BackupScope = opts.scope || backupCfg.scope || 'all';
  const triggerType: BackupTriggerType = opts.triggerType || 'manual';

  const resolvedDir = ensureBackupDir(targetDir);
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let fileName = `qa_backup_${stamp}.json`;
  let targetPath = resolveSafeBackupPath(fileName, resolvedDir);
  if (fs.existsSync(targetPath)) {
    fileName = `qa_backup_${stamp}_${crypto.randomBytes(2).toString('hex')}.json`;
    targetPath = resolveSafeBackupPath(fileName, resolvedDir);
  }

  const cfg = internalDb.getServerDbConfigInternal();
  const defaultNote =
    triggerType === 'scheduled'
      ? 'Sao lưu tự động theo lịch định kỳ'
      : triggerType === 'pre_restore'
      ? 'Bản sao lưu an toàn tự động trước khi phục hồi dữ liệu'
      : 'Sao lưu thủ công từ Quản trị hệ thống';
  const notes = (opts.notes || '').trim() || defaultNote;

  const historyEntry = internalDb.addBackupHistory({
    fileName,
    fileSize: 0,
    dbType: cfg.dbType,
    createdBy: opts.createdBy,
    notes,
    status: 'running',
    triggerType,
    scope,
  });

  internalDb.updateBackupRunState({
    lastRunStatus: 'running',
    lastRunError: null,
  });

  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  try {
    const keys = SCOPE_DATA_KEYS[scope] || SCOPE_DATA_KEYS.all;
    const data = await exportTablesForScope(internalDb, cfg, keys);
    const checksumSha256 = computeBackupDataChecksum(data);

    const payload: BackupArchivePayload = {
      manifest: {
        format: 'qa-email-survey-backup',
        version: 3,
        exportedAt: now.toISOString(),
        exportedBy: opts.createdBy,
        dbType: cfg.dbType,
        scope,
        triggerType,
        checksumSha256,
        notes,
        counts: {
          academicYears: data.academicYears?.length || 0,
          campaigns: data.surveyPeriods?.length || 0,
          recipients: data.recipients?.length || 0,
          sendLogs: data.sendLogs?.length || 0,
          reconciliations: data.reconciliations?.length || 0,
          dispatchJobs: data.dispatchJobs?.length || 0,
          dispatchLogs: data.dispatchLogs?.length || 0,
        },
      },
      data,
    };

    const jsonStr = JSON.stringify(payload, null, 2);
    fs.writeFileSync(tmpPath, jsonStr, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
    const stat = fs.statSync(targetPath);

    const updated = internalDb.updateBackupHistoryEntry(historyEntry.id, {
      fileSize: stat.size,
      status: 'success',
      checksumSha256,
      errorMessage: null,
    });

    internalDb.updateBackupRunState({
      lastRunAt: now.toISOString(),
      lastRunStatus: 'success',
      lastRunError: null,
    });

    if (triggerType === 'scheduled' && backupCfg.autoPruneEnabled) {
      pruneExpiredBackups(internalDb);
    }

    return (
      updated || {
        ...historyEntry,
        fileSize: stat.size,
        status: 'success',
        checksumSha256,
      }
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Lỗi tạo bản sao lưu';
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    internalDb.updateBackupHistoryEntry(historyEntry.id, {
      status: 'failed',
      errorMessage: errMsg,
    });
    internalDb.updateBackupRunState({
      lastRunAt: now.toISOString(),
      lastRunStatus: 'failed',
      lastRunError: errMsg,
    });
    throw err;
  }
}

export function pruneExpiredBackups(
  internalDb: InternalDb,
  nowMs = Date.now()
): { deletedCount: number; deletedFiles: string[] } {
  const cfg = internalDb.getBackupConfig();
  const records = internalDb.listBackupHistory(500);
  const victims = selectBackupsEligibleForPrune(
    records,
    {
      retentionDays: cfg.retentionDays,
      maxRetainedBackups: cfg.maxRetainedBackups,
    },
    nowMs
  );

  if (victims.length === 0) {
    return { deletedCount: 0, deletedFiles: [] };
  }

  const deletedFiles: string[] = [];
  const deletedIds: string[] = [];
  for (const v of victims) {
    try {
      const p = resolveSafeBackupPath(v.fileName, cfg.backupDir);
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    } catch {
      // If file path invalid or missing, still clean metadata record of expired backup
    }
    deletedFiles.push(v.fileName);
    deletedIds.push(v.id);
  }

  internalDb.deleteBackupHistoryByIds(deletedIds);
  return { deletedCount: deletedIds.length, deletedFiles };
}

export async function runScheduledBackupIfDue(
  internalDb: InternalDb,
  nowMs = Date.now()
): Promise<{ ran: boolean; reason: string; backup?: BackupHistoryRecord; error?: string }> {
  const cfg = internalDb.getBackupConfig();
  const check = isScheduledBackupDue(cfg, nowMs);
  if (!check.due) {
    return { ran: false, reason: check.reason };
  }

  // Mark scheduled period key before starting so repeated ticks never duplicate within the same window
  internalDb.updateBackupRunState({
    lastRunStatus: 'running',
    lastRunError: null,
    lastScheduledKey: check.periodKey,
  });

  try {
    const backup = await createServerBackup(internalDb, {
      createdBy: 'system-scheduler',
      triggerType: 'scheduled',
      scope: cfg.scope,
      notes: `Sao lưu tự động (${cfg.frequency}, kỳ ${check.periodKey})`,
    });

    internalDb.addAuditLog({
      actorUid: 'system-scheduler',
      actorUsername: 'scheduler',
      actorEmail: 'scheduler@internal',
      action: 'AUTO_BACKUP_SUCCESS',
      targetType: 'backup',
      targetId: backup.fileName,
      details: `Sao lưu tự động thành công: ${backup.fileName} (phạm vi: ${cfg.scope}, kỳ ${check.periodKey}, kích thước: ${backup.fileSize} bytes).`,
    });
    internalDb.addWorkerLog({
      level: 'info',
      workerId: 'backup-scheduler',
      message: `Sao lưu CSDL tự động thành công: ${backup.fileName}`,
      details: `Phạm vi=${cfg.scope}, kỳ=${check.periodKey}`,
    });
    return { ran: true, reason: 'success', backup };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Lỗi sao lưu tự động';
    internalDb.addAuditLog({
      actorUid: 'system-scheduler',
      actorUsername: 'scheduler',
      actorEmail: 'scheduler@internal',
      action: 'AUTO_BACKUP_FAILED',
      targetType: 'backup',
      targetId: check.periodKey,
      details: `Sao lưu tự động thất bại (kỳ ${check.periodKey}): ${errMsg}`,
    });
    internalDb.addWorkerLog({
      level: 'error',
      workerId: 'backup-scheduler',
      message: `Sao lưu CSDL tự động thất bại: ${errMsg}`,
      details: `Kỳ=${check.periodKey}`,
    });
    return { ran: true, reason: 'failed', error: errMsg };
  }
}

// ==================== VALIDATION & RESTORE ====================

export function validateBackupArchive(
  rawPayload: unknown,
  opts?: { expectedChecksum?: string }
): {
  valid: boolean;
  error?: string;
  manifest?: BackupValidationManifest;
  payload?: BackupArchivePayload;
} {
  if (!rawPayload || typeof rawPayload !== 'object') {
    return { valid: false, error: 'Tệp sao lưu không phải định dạng JSON hợp lệ.' };
  }
  const obj = rawPayload as Partial<BackupArchivePayload>;
  if (obj.manifest?.format !== 'qa-email-survey-backup' || !obj.data || typeof obj.data !== 'object') {
    return {
      valid: false,
      error: 'Cấu trúc tệp sao lưu không khớp định dạng chuẩn qa-email-survey-backup.',
    };
  }

  const scope: BackupScope = obj.manifest.scope || 'all';
  const expectedKeys = SCOPE_DATA_KEYS[scope] || SCOPE_DATA_KEYS.all;
  const hasAnyTable = TABLE_TO_KEY.some((t) => Array.isArray((obj.data as Record<string, unknown>)[t.key]));
  if (!hasAnyTable) {
    return { valid: false, error: 'Tệp sao lưu không chứa bảng dữ liệu hợp lệ nào.' };
  }
  if (scope === 'all' || scope === 'business_only') {
    if (!Array.isArray(obj.data.academicYears) || !Array.isArray(obj.data.surveyPeriods)) {
      return { valid: false, error: 'Thiếu dữ liệu năm học hoặc kỳ lấy ý kiến trong bản sao lưu.' };
    }
  } else {
    const missingKey = expectedKeys.find((k) => !Array.isArray((obj.data as Record<string, unknown>)[k]));
    if (missingKey) {
      return { valid: false, error: `Thiếu bảng dữ liệu bắt buộc (${missingKey}) trong bản sao lưu.` };
    }
  }

  const computedHash = computeBackupDataChecksum(obj.data);
  const manifestHash = obj.manifest.checksumSha256;
  let integrityStatus: BackupValidationManifest['integrityStatus'] = 'legacy_unhashed';

  if (manifestHash) {
    if (manifestHash !== computedHash) {
      return {
        valid: false,
        error:
          'Kiểm tra toàn vẹn SHA-256 thất bại: nội dung tệp sao lưu không khớp với mã băm gốc (tệp có thể bị hỏng hoặc bị chỉnh sửa).',
        manifest: {
          ...obj.manifest,
          scope,
          integrityStatus: 'mismatch',
        },
      };
    }
    integrityStatus = 'verified';
  }

  if (opts?.expectedChecksum && opts.expectedChecksum !== computedHash) {
    return {
      valid: false,
      error:
        'Kiểm tra toàn vẹn SHA-256 thất bại: tệp trên đĩa không khớp với mã băm đã lưu trong lịch sử sao lưu.',
      manifest: {
        ...obj.manifest,
        scope,
        integrityStatus: 'mismatch',
      },
    };
  }

  return {
    valid: true,
    manifest: {
      ...obj.manifest,
      scope,
      checksumSha256: manifestHash || computedHash,
      integrityStatus,
    },
    payload: obj as BackupArchivePayload,
  };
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
    const mssqlPayload: Record<string, Record<string, unknown>[] | undefined> = {};
    for (const item of TABLE_TO_KEY) {
      if (Array.isArray(data[item.key])) {
        mssqlPayload[item.table] = data[item.key];
      }
    }
    const tableCounts = await repo.restoreBackupTables(mssqlPayload);
    if (sourceFileName) {
      internalDb.markBackupRestored(sourceFileName);
    }
    const restoredCounts: Record<string, number> = {};
    for (const item of TABLE_TO_KEY) {
      if (Array.isArray(data[item.key])) {
        restoredCounts[item.key] = tableCounts[item.table] || 0;
      }
    }
    return { restoredCounts };
  }

  if (cfg.dbType === 'postgresql') {
    const schema = sanitizeSqlIdentifier(cfg.dbSchema || 'public', 'public');
    const client = await createPgClient(cfg);
    const restoredCounts: Record<string, number> = {};
    try {
      await client.query('BEGIN');
      for (const item of TABLE_TO_KEY) {
        const rows = data[item.key];
        if (!Array.isArray(rows)) continue;
        await client.query(`DELETE FROM "${schema}"."${item.table}"`);
        if (rows.length === 0) {
          restoredCounts[item.key] = 0;
          continue;
        }
        const colRes = await client.query(
          `SELECT column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2`,
          [schema, item.table]
        );
        const colTypeMap = new Map<string, string>();
        for (const r of colRes.rows as { column_name: string; data_type: string }[]) {
          colTypeMap.set(r.column_name, r.data_type);
        }
        const cols = Object.keys(rows[0]).filter((c) => colTypeMap.has(c));
        if (cols.length === 0) {
          restoredCounts[item.key] = 0;
          continue;
        }
        const colList = cols.map((c) => `"${c}"`).join(', ');
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const insertSql = `INSERT INTO "${schema}"."${item.table}" (${colList}) VALUES (${placeholders})`;
        for (const row of rows) {
          await client.query(
            insertSql,
            cols.map((c) => normalizePgValue(row[c], colTypeMap.get(c) || ''))
          );
        }
        restoredCounts[item.key] = rows.length;
      }
      await client.query('COMMIT');
      if (sourceFileName) {
        internalDb.markBackupRestored(sourceFileName);
      }
      return { restoredCounts };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      try {
        await client.end();
      } catch {
        // ignore close error
      }
    }
  }

  if (cfg.dbType === 'mysql' || cfg.dbType === 'mariadb') {
    const conn = await createMysqlConn(cfg);
    const restoredCounts: Record<string, number> = {};
    try {
      await conn.beginTransaction();
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const item of TABLE_TO_KEY) {
        const rows = data[item.key];
        if (!Array.isArray(rows)) continue;
        await conn.query(`DELETE FROM \`${item.table}\``);
        if (rows.length === 0) {
          restoredCounts[item.key] = 0;
          continue;
        }
        const [colRows] = await conn.query(
          `SELECT COLUMN_NAME, DATA_TYPE
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [item.table]
        );
        const colTypeMap = new Map<string, string>();
        for (const r of (colRows as { COLUMN_NAME: string; DATA_TYPE: string }[]) || []) {
          colTypeMap.set(r.COLUMN_NAME, String(r.DATA_TYPE || '').toLowerCase());
        }
        const cols = Object.keys(rows[0]).filter((c) => colTypeMap.has(c));
        if (cols.length === 0) {
          restoredCounts[item.key] = 0;
          continue;
        }
        const colList = cols.map((c) => `\`${c}\``).join(', ');
        const placeholders = cols.map(() => '?').join(', ');
        const insertSql = `INSERT INTO \`${item.table}\` (${colList}) VALUES (${placeholders})`;
        for (const row of rows) {
          await conn.execute(
            insertSql,
            cols.map((c) => normalizeMysqlValue(row[c], colTypeMap.get(c) || ''))
          );
        }
        restoredCounts[item.key] = rows.length;
      }
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.commit();
      if (sourceFileName) {
        internalDb.markBackupRestored(sourceFileName);
      }
      return { restoredCounts };
    } catch (err) {
      try {
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      } catch {
        // ignore
      }
      try {
        await conn.rollback();
      } catch {
        // ignore
      }
      throw err;
    } finally {
      try {
        await conn.end();
      } catch {
        // ignore
      }
    }
  }

  // Default: SQLite WAL (internalDb)
  internalDb.db.exec('BEGIN IMMEDIATE');
  try {
    const restoredCounts: Record<string, number> = {};
    for (const item of TABLE_TO_KEY) {
      const rows = data[item.key];
      if (!Array.isArray(rows)) continue;
      restoredCounts[item.key] = restoreSqliteTableRows(internalDb, item.table, rows);
    }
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

export function getOsTempBackupTestDir(): string {
  return path.join(os.tmpdir(), 'qa_survey_backups_test');
}
