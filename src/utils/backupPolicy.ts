import type {
  BackupConfig,
  BackupHistoryRecord,
  BackupScope,
  DatabaseEngineType,
} from '../types/survey';

export const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

export const BACKUP_SCOPE_LABELS: Record<BackupScope, { label: string; description: string }> = {
  all: {
    label: 'Toàn bộ dữ liệu hệ thống',
    description:
      'Năm học, kỳ lấy ý kiến, người nhận, nhật ký gửi, đối chiếu phản hồi, cấu hình hệ thống, chiến dịch gửi nền & hàng đợi.',
  },
  business_only: {
    label: 'Dữ liệu khảo sát nghiệp vụ',
    description:
      'Năm học, kỳ lấy ý kiến, danh sách người nhận, nhật ký gửi, đối chiếu phản hồi và cấu hình đơn vị (không gồm hàng đợi worker tạm).',
  },
  operations_only: {
    label: 'Nhật ký gửi & hàng đợi nền',
    description:
      'Nhật ký gửi thư, lịch sử đối chiếu, chiến dịch gửi nền và bộ đếm hạn mức gửi email theo ngày.',
  },
};

export function getBackupMethodDescription(dbType: DatabaseEngineType): string {
  switch (dbType) {
    case 'mssql':
      return 'Microsoft SQL Server — Truy xuất giao dịch tham số hóa qua driver mssql (T-SQL / Transaction & Identity-safe Restore)';
    case 'postgresql':
      return 'PostgreSQL — Truy xuất chuẩn pg client qua schema & transaction cô lập (DELETE + INSERT tham số hóa $1..$n)';
    case 'mysql':
      return 'MySQL — Truy xuất chuẩn mysql2/promise qua transaction với kiểm soát FOREIGN_KEY_CHECKS';
    case 'mariadb':
      return 'MariaDB — Truy xuất chuẩn mysql2/promise tương thích MariaDB với transaction & FOREIGN_KEY_CHECKS';
    default:
      return 'SQLite WAL nội bộ — Snapshot giao dịch BEGIN IMMEDIATE trên tệp .data/app.db';
  }
}

export interface VnDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun ... 6 = Sat
  dateStr: string; // YYYY-MM-DD
  timeStr: string; // HH:MM
}

export function getVnDateParts(nowMs = Date.now()): VnDateParts {
  const dt = new Date(nowMs);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(dt)) {
    map[part.type] = part.value;
  }
  const year = Number(map.year || dt.getUTCFullYear());
  const month = Number(map.month || dt.getUTCMonth() + 1);
  const day = Number(map.day || dt.getUTCDate());
  let hour = Number(map.hour || 0);
  if (hour === 24) hour = 0;
  const minute = Number(map.minute || 0);
  const wdMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const weekday = wdMap[map.weekday || 'Sun'] ?? 0;
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;
  const timeStr = `${pad(hour)}:${pad(minute)}`;
  return { year, month, day, hour, minute, weekday, dateStr, timeStr };
}

export function getSchedulePeriodKey(cfg: Pick<BackupConfig, 'frequency'>, parts: VnDateParts): string {
  if (cfg.frequency === 'monthly') {
    return `${parts.year}-${String(parts.month).padStart(2, '0')}`;
  }
  if (cfg.frequency === 'weekly') {
    // ISO-like Monday-anchored week start date string in VN time
    const utcAnchor = Date.UTC(parts.year, parts.month - 1, parts.day);
    const diffToMon = (parts.weekday + 6) % 7;
    const mon = new Date(utcAnchor - diffToMon * 86_400_000);
    return `W-${mon.toISOString().slice(0, 10)}`;
  }
  return parts.dateStr;
}

export function isScheduledBackupDue(
  cfg: Pick<
    BackupConfig,
    'autoEnabled' | 'frequency' | 'scheduleTime' | 'weeklyDay' | 'monthlyDay' | 'lastScheduledKey' | 'lastRunStatus'
  >,
  nowMs = Date.now()
): { due: boolean; periodKey: string; reason: string } {
  const parts = getVnDateParts(nowMs);
  const periodKey = getSchedulePeriodKey(cfg, parts);

  if (!cfg.autoEnabled) {
    return { due: false, periodKey, reason: 'auto_disabled' };
  }
  if (cfg.lastRunStatus === 'running') {
    return { due: false, periodKey, reason: 'already_running' };
  }
  if (cfg.lastScheduledKey === periodKey) {
    return { due: false, periodKey, reason: 'already_ran_for_period' };
  }

  const targetTime = /^\d{2}:\d{2}$/.test(cfg.scheduleTime) ? cfg.scheduleTime : '02:00';
  if (parts.timeStr < targetTime) {
    return { due: false, periodKey, reason: 'before_schedule_time' };
  }

  if (cfg.frequency === 'weekly' && parts.weekday !== Number(cfg.weeklyDay ?? 0)) {
    return { due: false, periodKey, reason: 'wrong_weekday' };
  }
  if (cfg.frequency === 'monthly' && parts.day !== Math.min(28, Math.max(1, Number(cfg.monthlyDay ?? 1)))) {
    return { due: false, periodKey, reason: 'wrong_month_day' };
  }

  return { due: true, periodKey, reason: 'due' };
}

/**
 * Determines which backups may be safely pruned under retention policy:
 * - Never deletes running backups or the newest successful backup.
 * - Never deletes pre_restore safety snapshots unless they are ALSO older than retentionDays AND beyond maxRetainedBackups.
 * - Never deletes ANY backup unless BOTH conditions are satisfied:
 *   1) Strictly older than retentionDays, AND
 *   2) Outside the newest maxRetainedBackups successful backups.
 */
export function selectBackupsEligibleForPrune(
  records: BackupHistoryRecord[],
  policy: { retentionDays: number; maxRetainedBackups: number },
  nowMs = Date.now()
): BackupHistoryRecord[] {
  const retentionDays = Math.max(1, Math.floor(policy.retentionDays || 30));
  const maxRetained = Math.max(1, Math.floor(policy.maxRetainedBackups || 1));
  const cutoffMs = nowMs - retentionDays * 86_400_000;

  const sortedNewestFirst = [...records]
    .filter((r) => r.status === 'success' && Boolean(r.fileName))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  if (sortedNewestFirst.length <= maxRetained) {
    return [];
  }

  const protectedIds = new Set(sortedNewestFirst.slice(0, maxRetained).map((r) => r.id));
  return sortedNewestFirst.filter((r) => {
    if (protectedIds.has(r.id)) return false;
    const createdMs = Date.parse(r.createdAt);
    if (Number.isNaN(createdMs)) return false;
    return createdMs < cutoffMs;
  });
}
