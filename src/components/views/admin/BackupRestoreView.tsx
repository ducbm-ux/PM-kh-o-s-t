import { useEffect, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  CalendarClock,
  CheckCircle2,
  Clock,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  History,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { apiClient, getSessionToken } from '../../../lib/apiClient';
import type {
  AuditLog,
  BackupConfig,
  BackupFrequency,
  BackupHistoryRecord,
  BackupScope,
  BackupStorageInfo,
  BackupTriggerType,
  BackupValidationManifest,
} from '../../../types/survey';
import { BACKUP_SCOPE_LABELS, getBackupMethodDescription } from '../../../utils/backupPolicy';

interface BackupRestoreViewProps {
  onDataRestored: () => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const WEEKDAY_LABELS = [
  'Chủ nhật',
  'Thứ hai',
  'Thứ ba',
  'Thứ tư',
  'Thứ năm',
  'Thứ sáu',
  'Thứ bảy',
];

const FREQUENCY_LABELS: Record<BackupFrequency, string> = {
  daily: 'Hàng ngày',
  weekly: 'Hàng tuần',
  monthly: 'Hàng tháng',
};

const TRIGGER_LABELS: Record<BackupTriggerType, { label: string; cls: string }> = {
  manual: { label: 'Thủ công', cls: 'bg-blue-50 text-[#2563EB] border-blue-200' },
  scheduled: { label: 'Tự động', cls: 'bg-teal-50 text-[#0D9488] border-teal-200' },
  pre_restore: { label: 'An toàn trước phục hồi', cls: 'bg-amber-50 text-[#D97706] border-amber-200' },
};

const AUDIT_ACTION_LABELS: Record<string, string> = {
  CREATE_BACKUP: 'Tạo sao lưu',
  CREATE_BACKUP_FAILED: 'Lỗi tạo sao lưu',
  AUTO_BACKUP_SUCCESS: 'Sao lưu tự động',
  AUTO_BACKUP_FAILED: 'Lỗi sao lưu tự động',
  DOWNLOAD_BACKUP: 'Tải tệp sao lưu',
  RESTORE_BACKUP: 'Phục hồi dữ liệu',
  RESTORE_BACKUP_FAILED: 'Lỗi phục hồi',
  UPDATE_BACKUP_CONFIG: 'Cập nhật cấu hình',
  PRUNE_BACKUPS: 'Dọn bản quá hạn',
};

export function BackupRestoreView({
  onDataRestored,
  onNotify,
}: BackupRestoreViewProps) {
  const [backups, setBackups] = useState<BackupHistoryRecord[]>([]);
  const [config, setConfig] = useState<BackupConfig | null>(null);
  const [configDraft, setConfigDraft] = useState<{
    backupDir: string;
    autoEnabled: boolean;
    frequency: BackupFrequency;
    scheduleTime: string;
    weeklyDay: number;
    monthlyDay: number;
    scope: BackupScope;
    retentionDays: number;
    maxRetainedBackups: number;
    autoPruneEnabled: boolean;
  }>({
    backupDir: '.data/backups',
    autoEnabled: false,
    frequency: 'daily',
    scheduleTime: '02:00',
    weeklyDay: 0,
    monthlyDay: 1,
    scope: 'all',
    retentionDays: 30,
    maxRetainedBackups: 15,
    autoPruneEnabled: false,
  });
  const [storage, setStorage] = useState<BackupStorageInfo | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);

  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [pruning, setPruning] = useState(false);

  const [notes, setNotes] = useState('');
  const [manualScope, setManualScope] = useState<BackupScope>('all');

  // Confirmation dialogs
  const [confirmAutoPruneSaveModal, setConfirmAutoPruneSaveModal] = useState(false);
  const [confirmPruneNowModal, setConfirmPruneNowModal] = useState(false);

  // Pending restore state
  const [pendingRestore, setPendingRestore] = useState<{
    sourceLabel: string;
    fileSize?: number;
    fileName?: string;
    payload?: unknown;
    manifest: BackupValidationManifest;
  } | null>(null);
  const [restoreOverwriteChecked, setRestoreOverwriteChecked] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const applyDashboardPayload = (res: {
    backups: BackupHistoryRecord[];
    config: BackupConfig;
    storage: BackupStorageInfo;
    backupAuditLogs: AuditLog[];
  }) => {
    setBackups(res.backups);
    setConfig(res.config);
    setStorage(res.storage);
    setAuditLogs(res.backupAuditLogs || []);
    setConfigDraft({
      backupDir: res.config.backupDir,
      autoEnabled: res.config.autoEnabled,
      frequency: res.config.frequency,
      scheduleTime: res.config.scheduleTime,
      weeklyDay: res.config.weeklyDay,
      monthlyDay: res.config.monthlyDay,
      scope: res.config.scope,
      retentionDays: res.config.retentionDays,
      maxRetainedBackups: res.config.maxRetainedBackups,
      autoPruneEnabled: res.config.autoPruneEnabled,
    });
  };

  const loadBackups = async () => {
    setLoading(true);
    try {
      const res = await apiClient.listBackups();
      applyDashboardPayload(res);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không tải được dữ liệu sao lưu.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadBackups();
  }, []);

  const handleCreateBackup = async () => {
    setCreating(true);
    try {
      const res = await apiClient.createBackup(notes.trim(), manualScope);
      applyDashboardPayload(res);
      setNotes('');
      onNotify('success', `Đã tạo bản sao lưu ${res.backup.fileName} trên máy chủ.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Tạo bản sao lưu thất bại.');
      void loadBackups();
    } finally {
      setCreating(false);
    }
  };

  const executeSaveConfig = async (confirmAutoPrune: boolean) => {
    setSavingConfig(true);
    try {
      const res = await apiClient.saveBackupConfig({
        ...configDraft,
        retentionDays: Math.max(1, Number(configDraft.retentionDays || 30)),
        maxRetainedBackups: Math.max(1, Number(configDraft.maxRetainedBackups || 1)),
        confirmAutoPrune,
      });
      setConfig(res.config);
      setStorage(res.storage);
      setAuditLogs(res.backupAuditLogs || []);
      setConfirmAutoPruneSaveModal(false);
      onNotify('success', res.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lưu cấu hình sao lưu thất bại.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveConfigClick = () => {
    if (configDraft.autoPruneEnabled && !config?.autoPruneEnabled) {
      setConfirmAutoPruneSaveModal(true);
      return;
    }
    void executeSaveConfig(false);
  };

  const handleConfirmPruneNow = async () => {
    setPruning(true);
    try {
      const res = await apiClient.pruneBackups(true);
      applyDashboardPayload(res);
      setConfirmPruneNowModal(false);
      onNotify(res.deletedCount > 0 ? 'success' : 'info', res.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể dọn bản sao lưu cũ.');
    } finally {
      setPruning(false);
    }
  };

  const handleDownloadBackup = async (fileName: string) => {
    try {
      const token = getSessionToken();
      const headers: Record<string, string> = {
        'X-Requested-With': 'XMLHttpRequest',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const resp = await fetch(`/api/admin/backups/${encodeURIComponent(fileName)}/download`, {
        credentials: 'include',
        headers,
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => null);
        throw new Error(errData?.error || 'Không thể tải tệp sao lưu từ máy chủ.');
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      void loadBackups();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi tải bản sao lưu.');
    }
  };

  const handleValidateServerBackup = async (rec: BackupHistoryRecord) => {
    try {
      const res = await apiClient.validateBackup({ fileName: rec.fileName });
      if (!res.valid || !res.manifest) {
        onNotify('error', res.error || 'Tệp sao lưu không hợp lệ.');
        return;
      }
      setRestoreOverwriteChecked(false);
      setPendingRestore({
        sourceLabel: rec.fileName,
        fileSize: rec.fileSize,
        fileName: rec.fileName,
        manifest: res.manifest,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Kiểm tra bản sao lưu thất bại.');
    }
  };

  const handleFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const res = await apiClient.validateBackup({ payload });
      if (!res.valid || !res.manifest) {
        onNotify('error', res.error || 'Tệp JSON sao lưu không đúng định dạng hệ thống.');
        return;
      }
      setRestoreOverwriteChecked(false);
      setPendingRestore({
        sourceLabel: file.name,
        fileSize: file.size,
        payload,
        manifest: res.manifest,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không đọc được tệp JSON sao lưu.');
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore || !restoreOverwriteChecked) return;
    setRestoring(true);
    try {
      const res = await apiClient.restoreBackup({
        fileName: pendingRestore.fileName,
        payload: pendingRestore.payload,
        confirmOverwrite: true,
      });
      applyDashboardPayload(res);
      setPendingRestore(null);
      setRestoreOverwriteChecked(false);
      onNotify('success', res.message);
      await onDataRestored();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Phục hồi dữ liệu thất bại.');
      void loadBackups();
    } finally {
      setRestoring(false);
    }
  };

  const lastStatusMeta = (() => {
    const st = config?.lastRunStatus || 'idle';
    if (st === 'success') {
      return { label: 'Thành công', cls: 'bg-teal-50 text-[#0D9488] border-teal-200', icon: CheckCircle2 };
    }
    if (st === 'failed') {
      return { label: 'Thất bại', cls: 'bg-red-50 text-[#DC2626] border-red-200', icon: XCircle };
    }
    if (st === 'running') {
      return { label: 'Đang thực hiện', cls: 'bg-blue-50 text-[#2563EB] border-blue-200', icon: RefreshCw };
    }
    return { label: 'Chưa chạy', cls: 'bg-slate-100 text-slate-600 border-slate-200', icon: Clock };
  })();
  const LastStatusIcon = lastStatusMeta.icon;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-3xl">
          <h2 className="text-base font-semibold text-[#1E293B]">
            Sao lưu và phục hồi Cơ sở dữ liệu
          </h2>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            Trung tâm duy nhất quản lý sao lưu thủ công, lịch sao lưu tự động trên máy chủ nội bộ, kiểm tra toàn vẹn SHA-256 và phục hồi an toàn cho hệ quản trị CSDL đang kích hoạt (SQLite WAL, PostgreSQL, MySQL, MariaDB, Microsoft SQL Server).
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadBackups()}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Làm mới
        </button>
      </div>

      {/* 4 Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
              CSDL đang hoạt động
            </span>
            <Database className="w-4 h-4 text-[#2563EB]" />
          </div>
          <div className="text-sm font-bold text-[#1E293B] uppercase">
            {storage?.activeDbType || 'sqlite'}
          </div>
          <p className="text-[11px] text-slate-500 leading-snug">
            {storage?.backupMethodLabel || getBackupMethodDescription('sqlite')}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
              Sao lưu gần nhất
            </span>
            <LastStatusIcon
              className={`w-4 h-4 ${
                config?.lastRunStatus === 'running' ? 'animate-spin text-[#2563EB]' : 'text-slate-400'
              }`}
            />
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border ${lastStatusMeta.cls}`}
            >
              {lastStatusMeta.label}
            </span>
          </div>
          <div className="text-[11px] text-slate-500">
            {config?.lastRunAt
              ? new Date(config.lastRunAt).toLocaleString('vi-VN')
              : backups[0]
              ? new Date(backups[0].createdAt).toLocaleString('vi-VN')
              : 'Chưa có lượt sao lưu nào'}
          </div>
          {config?.lastRunError && (
            <div className="text-[11px] text-[#DC2626] truncate" title={config.lastRunError}>
              Lỗi: {config.lastRunError}
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
              Dung lượng lưu trữ
            </span>
            <HardDrive className="w-4 h-4 text-[#0D9488]" />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-[#1E293B]">
              {formatBytes(storage?.usedBytes)}
            </span>
            <span className="text-[11px] text-slate-500">({storage?.totalFiles ?? 0} tệp .json)</span>
          </div>
          <div className="text-[11px] text-slate-500">
            Ổ đĩa còn trống:{' '}
            <strong className="text-slate-700">{formatBytes(storage?.diskFreeBytes)}</strong>
            {storage?.diskTotalBytes ? ` / ${formatBytes(storage.diskTotalBytes)}` : ''}
          </div>
          <div className="text-[11px] font-mono text-slate-500 truncate" title={storage?.resolvedDir}>
            {storage?.resolvedDir || config?.backupDir || '.data/backups'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
              Lịch tự động &amp; Lưu giữ
            </span>
            <CalendarClock className="w-4 h-4 text-[#D97706]" />
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded border ${
                config?.autoEnabled
                  ? 'bg-teal-50 text-[#0D9488] border-teal-200'
                  : 'bg-slate-100 text-slate-600 border-slate-200'
              }`}
            >
              {config?.autoEnabled ? 'Đang bật tự động' : 'Đang tắt'}
            </span>
          </div>
          <div className="text-[11px] text-slate-600">
            {config?.autoEnabled
              ? `${FREQUENCY_LABELS[config.frequency]} lúc ${config.scheduleTime} (GMT+7)`
              : 'Chỉ sao lưu khi Admin thao tác thủ công'}
          </div>
          <div className="text-[11px] text-slate-500">
            Giữ tối thiểu <strong>{config?.maxRetainedBackups ?? 15}</strong> bản &amp; tối đa{' '}
            <strong>{config?.retentionDays ?? 30}</strong> ngày
          </div>
        </div>
      </div>

      {/* Manual Backup & Upload Restore */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Archive className="w-4 h-4 text-[#2563EB]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Tạo bản sao lưu thủ công trên máy chủ
            </h3>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-700">
              Phạm vi dữ liệu sao lưu
            </label>
            <select
              value={manualScope}
              onChange={(e) => setManualScope(e.target.value as BackupScope)}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
            >
              {(Object.keys(BACKUP_SCOPE_LABELS) as BackupScope[]).map((key) => (
                <option key={key} value={key}>
                  {BACKUP_SCOPE_LABELS[key].label}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-500">
              {BACKUP_SCOPE_LABELS[manualScope].description}
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ghi chú bản sao lưu (vd: Trước đợt khảo sát HK1)..."
              className="flex-1 px-3 py-2 text-xs border border-slate-300 rounded-md"
            />
            <button
              type="button"
              onClick={() => void handleCreateBackup()}
              disabled={creating}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
            >
              <Archive className="w-3.5 h-3.5" />
              {creating ? 'Đang sao lưu...' : 'Tạo bản sao lưu ngay'}
            </button>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4 flex flex-col justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Upload className="w-4 h-4 text-[#0D9488]" />
              <h3 className="text-sm font-semibold text-[#1E293B]">
                Phục hồi từ tệp sao lưu (.json) tải lên
              </h3>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Hệ thống kiểm tra định dạng chuẩn, đối chiếu mã băm toàn vẹn SHA-256, hiển thị thống kê bản ghi và tự động tạo bản sao lưu an toàn của dữ liệu hiện tại trước khi ghi đè.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-[#0D9488] bg-teal-50 border border-teal-200 rounded-md hover:bg-teal-100 cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              Chọn tệp sao lưu JSON để kiểm tra
              <input
                type="file"
                accept=".json,application/json"
                onChange={handleFileUpload}
                className="hidden"
              />
            </label>
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
              <Lock className="w-3.5 h-3.5 text-slate-400" />
              Chỉ Admin có quyền Sao lưu mới được phép phục hồi
            </span>
          </div>
        </div>
      </div>

      {/* Storage, Automatic Schedule & Retention Config */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <FolderOpen className="w-4 h-4 text-[#2563EB]" />
            <div>
              <h3 className="text-sm font-semibold text-[#1E293B]">
                Cấu hình Lưu trữ, Lịch sao lưu tự động &amp; Chính sách lưu giữ
              </h3>
              <p className="text-[11px] text-slate-500">
                Thiết lập được lưu bền vững trên máy chủ; Worker nền tự động thực hiện sao lưu khi đến khung giờ cấu hình (múi giờ Asia/Ho_Chi_Minh).
              </p>
            </div>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border ${
              storage?.writable
                ? 'bg-teal-50 text-[#0D9488] border-teal-200'
                : 'bg-red-50 text-[#DC2626] border-red-200'
            }`}
          >
            {storage?.writable ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" />
                Thư mục sẵn sàng ghi
              </>
            ) : (
              <>
                <XCircle className="w-3.5 h-3.5" />
                {storage?.writeError || 'Không có quyền ghi thư mục'}
              </>
            )}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
          <div className="lg:col-span-2 space-y-1">
            <label className="block font-medium text-slate-700">
              Đường dẫn thư mục lưu trữ trên máy chủ
            </label>
            <input
              type="text"
              value={configDraft.backupDir}
              onChange={(e) => setConfigDraft((d) => ({ ...d, backupDir: e.target.value }))}
              placeholder=".data/backups"
              className="w-full px-3 py-2 font-mono text-xs border border-slate-300 rounded-md"
            />
            <p className="text-[11px] text-slate-500">
              Đường dẫn thực tế: <span className="font-mono">{storage?.resolvedDir || '.data/backups'}</span>
            </p>
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">
              Phạm vi mặc định khi chạy tự động
            </label>
            <select
              value={configDraft.scope}
              onChange={(e) =>
                setConfigDraft((d) => ({ ...d, scope: e.target.value as BackupScope }))
              }
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
            >
              {(Object.keys(BACKUP_SCOPE_LABELS) as BackupScope[]).map((key) => (
                <option key={key} value={key}>
                  {BACKUP_SCOPE_LABELS[key].label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">Chế độ sao lưu tự động</label>
            <label className="flex items-center gap-2.5 px-3 py-2 border border-slate-300 rounded-md cursor-pointer bg-slate-50/50">
              <input
                type="checkbox"
                checked={configDraft.autoEnabled}
                onChange={(e) =>
                  setConfigDraft((d) => ({ ...d, autoEnabled: e.target.checked }))
                }
                className="rounded border-slate-300 text-[#2563EB]"
              />
              <span className="text-slate-700 font-medium">
                Bật lịch sao lưu tự động trên Worker nền
              </span>
            </label>
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">Tần suất chạy</label>
            <select
              value={configDraft.frequency}
              onChange={(e) =>
                setConfigDraft((d) => ({ ...d, frequency: e.target.value as BackupFrequency }))
              }
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="daily">Hàng ngày</option>
              <option value="weekly">Hàng tuần</option>
              <option value="monthly">Hàng tháng</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Giờ thực hiện (GMT+7)</label>
              <input
                type="time"
                value={configDraft.scheduleTime}
                onChange={(e) =>
                  setConfigDraft((d) => ({ ...d, scheduleTime: e.target.value }))
                }
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>

            {configDraft.frequency === 'weekly' && (
              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Thứ trong tuần</label>
                <select
                  value={configDraft.weeklyDay}
                  onChange={(e) =>
                    setConfigDraft((d) => ({ ...d, weeklyDay: Number(e.target.value) }))
                  }
                  className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-md bg-white"
                >
                  {WEEKDAY_LABELS.map((label, idx) => (
                    <option key={label} value={idx}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {configDraft.frequency === 'monthly' && (
              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Ngày trong tháng</label>
                <input
                  type="number"
                  min={1}
                  max={28}
                  value={configDraft.monthlyDay}
                  onChange={(e) =>
                    setConfigDraft((d) => ({
                      ...d,
                      monthlyDay: Math.min(28, Math.max(1, Number(e.target.value || 1))),
                    }))
                  }
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
            )}
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">
              Thời gian giữ bản sao lưu (ngày)
            </label>
            <input
              type="number"
              min={1}
              max={3650}
              value={configDraft.retentionDays}
              onChange={(e) =>
                setConfigDraft((d) => ({
                  ...d,
                  retentionDays: Math.max(1, Number(e.target.value || 1)),
                }))
              }
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
            />
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">
              Số bản tối thiểu luôn được bảo vệ
            </label>
            <input
              type="number"
              min={1}
              max={500}
              value={configDraft.maxRetainedBackups}
              onChange={(e) =>
                setConfigDraft((d) => ({
                  ...d,
                  maxRetainedBackups: Math.max(1, Number(e.target.value || 1)),
                }))
              }
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
            />
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-slate-700">
              Tự động dọn bản quá hạn lưu trữ
            </label>
            <label className="flex items-center gap-2.5 px-3 py-2 border border-slate-300 rounded-md cursor-pointer bg-slate-50/50">
              <input
                type="checkbox"
                checked={configDraft.autoPruneEnabled}
                onChange={(e) =>
                  setConfigDraft((d) => ({ ...d, autoPruneEnabled: e.target.checked }))
                }
                className="rounded border-slate-300 text-[#D97706]"
              />
              <span className="text-slate-700">
                Xóa bản vượt quá cả {configDraft.retentionDays} ngày &amp; {configDraft.maxRetainedBackups} bản gần nhất
              </span>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <p className="text-[11px] text-slate-500">
            Nguyên tắc bảo vệ: Hệ thống không bao giờ tự xóa bất kỳ bản sao lưu nào còn trong hạn {configDraft.retentionDays} ngày hoặc thuộc {configDraft.maxRetainedBackups} bản thành công gần nhất.
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmPruneNowModal(true)}
              disabled={pruning}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#D97706] bg-amber-50 border border-amber-200 rounded-md hover:bg-amber-100 disabled:opacity-60"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Dọn bản quá hạn
            </button>
            <button
              type="button"
              onClick={handleSaveConfigClick}
              disabled={savingConfig}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              {savingConfig ? 'Đang lưu...' : 'Lưu cấu hình sao lưu'}
            </button>
          </div>
        </div>
      </div>

      {/* Backup History Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[#1E293B]">
            Lịch sử các bản sao lưu trên máy chủ ({backups.length})
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                <th className="py-3 px-4">Tên tệp &amp; Toàn vẹn</th>
                <th className="py-3 px-4">Loại / Phạm vi</th>
                <th className="py-3 px-4">CSDL</th>
                <th className="py-3 px-4">Dung lượng</th>
                <th className="py-3 px-4">Trạng thái</th>
                <th className="py-3 px-4">Người tạo &amp; Ghi chú</th>
                <th className="py-3 px-4">Thời gian</th>
                <th className="py-3 px-4 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {backups.map((b) => {
                const triggerMeta = TRIGGER_LABELS[b.triggerType || 'manual'] || TRIGGER_LABELS.manual;
                const scopeLabel = BACKUP_SCOPE_LABELS[b.scope || 'all']?.label || 'Toàn bộ';
                const canOperate = b.status === 'success' && b.existsOnDisk !== false;
                return (
                  <tr key={b.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <div className="font-mono font-medium text-[#1E293B]">{b.fileName}</div>
                      <div className="flex items-center gap-2 mt-0.5 text-[10px] text-slate-400">
                        {b.checksumSha256 ? (
                          <span className="font-mono">SHA-256: {b.checksumSha256.slice(0, 12)}…</span>
                        ) : (
                          <span>Chưa gắn SHA-256 (bản cũ)</span>
                        )}
                        {b.existsOnDisk === false && (
                          <span className="text-[#DC2626] font-medium">
                            • Không thấy tệp trên đĩa
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded border ${triggerMeta.cls}`}
                      >
                        {triggerMeta.label}
                      </span>
                      <div className="text-[11px] text-slate-500 mt-1">{scopeLabel}</div>
                    </td>
                    <td className="py-3 px-4 uppercase font-medium text-slate-700">{b.dbType}</td>
                    <td className="py-3 px-4 text-slate-600">{formatBytes(b.fileSize)}</td>
                    <td className="py-3 px-4">
                      {b.status === 'success' && (
                        <span className="inline-flex items-center gap-1 text-[#0D9488] font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Thành công
                        </span>
                      )}
                      {b.status === 'running' && (
                        <span className="inline-flex items-center gap-1 text-[#2563EB] font-medium">
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          Đang thực hiện
                        </span>
                      )}
                      {b.status === 'failed' && (
                        <span
                          className="inline-flex items-center gap-1 text-[#DC2626] font-medium"
                          title={b.errorMessage || ''}
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Thất bại
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-700">{b.createdBy}</div>
                      <div className="text-[11px] text-slate-500 max-w-xs truncate" title={b.notes}>
                        {b.errorMessage || b.notes || '—'}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-slate-500">
                      <div>{new Date(b.createdAt).toLocaleString('vi-VN')}</div>
                      {b.restoredAt && (
                        <div className="text-[11px] text-[#0D9488] mt-0.5">
                          Phục hồi: {new Date(b.restoredAt).toLocaleString('vi-VN')}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        disabled={!canOperate}
                        onClick={() => void handleDownloadBackup(b.fileName)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40"
                      >
                        <Download className="w-3 h-3" />
                        Tải về
                      </button>
                      <button
                        type="button"
                        disabled={!canOperate}
                        onClick={() => void handleValidateServerBackup(b)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#D97706] border border-amber-300 rounded hover:bg-amber-50 disabled:opacity-40"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Kiểm tra &amp; Phục hồi
                      </button>
                    </td>
                  </tr>
                );
              })}
              {backups.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500">
                    Chưa có bản sao lưu nào trên máy chủ.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Audit Logs for Backup & Restore */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center gap-2">
          <History className="w-4 h-4 text-slate-600" />
          <h3 className="text-sm font-semibold text-[#1E293B]">
            Nhật ký thao tác Sao lưu &amp; Phục hồi ({auditLogs.length})
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                <th className="py-2.5 px-4">Thời gian</th>
                <th className="py-2.5 px-4">Người thực hiện</th>
                <th className="py-2.5 px-4">Hành động</th>
                <th className="py-2.5 px-4">Đối tượng</th>
                <th className="py-2.5 px-4">Chi tiết</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {auditLogs.map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/70">
                  <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">
                    {new Date(log.createdAt).toLocaleString('vi-VN')}
                  </td>
                  <td className="py-2.5 px-4 font-medium text-slate-700">
                    {log.actorUsername || log.actorEmail}
                  </td>
                  <td className="py-2.5 px-4">
                    <span
                      className={`inline-flex px-2 py-0.5 text-[10px] font-medium rounded border ${
                        log.action.includes('FAILED')
                          ? 'bg-red-50 text-[#DC2626] border-red-200'
                          : log.action === 'RESTORE_BACKUP'
                          ? 'bg-amber-50 text-[#D97706] border-amber-200'
                          : 'bg-slate-100 text-slate-700 border-slate-200'
                      }`}
                    >
                      {AUDIT_ACTION_LABELS[log.action] || log.action}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600">
                    {log.targetId}
                  </td>
                  <td className="py-2.5 px-4 text-slate-600">{log.details}</td>
                </tr>
              ))}
              {auditLogs.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500">
                    Chưa có nhật ký thao tác sao lưu hoặc phục hồi nào.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal: Pre-Restore Validation & Safety Confirmation */}
      {pendingRestore && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="restore-confirm-title"
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2 text-[#D97706]">
                <ShieldAlert className="w-5 h-5" />
                <h3 id="restore-confirm-title" className="text-base font-semibold text-[#1E293B]">
                  Kiểm tra toàn vẹn &amp; Xác nhận phục hồi dữ liệu
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingRestore(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-3">
              <div>
                Nguồn tệp: <strong className="font-mono break-all">{pendingRestore.sourceLabel}</strong>
              </div>
              <div>
                Dung lượng: <strong>{formatBytes(pendingRestore.fileSize)}</strong>
              </div>
              <div>
                Thời điểm tạo:{' '}
                <strong>
                  {new Date(pendingRestore.manifest.exportedAt).toLocaleString('vi-VN')}
                </strong>
              </div>
              <div>
                Động cơ CSDL nguồn: <strong className="uppercase">{pendingRestore.manifest.dbType}</strong>
              </div>
              <div>
                Phạm vi dữ liệu:{' '}
                <strong>
                  {BACKUP_SCOPE_LABELS[pendingRestore.manifest.scope || 'all']?.label || 'Toàn bộ'}
                </strong>
              </div>
              <div>
                Người tạo: <strong>{pendingRestore.manifest.exportedBy}</strong>
              </div>
            </div>

            {/* Integrity verification badge */}
            <div
              className={`rounded-md border px-3 py-2 text-xs flex items-center gap-2 ${
                pendingRestore.manifest.integrityStatus === 'verified'
                  ? 'bg-teal-50 border-teal-200 text-[#0D9488]'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <div>
                {pendingRestore.manifest.integrityStatus === 'verified' ? (
                  <>
                    <strong>Toàn vẹn SHA-256 đã xác thực:</strong> Dữ liệu tệp khớp hoàn toàn với mã băm{' '}
                    <span className="font-mono">{pendingRestore.manifest.checksumSha256?.slice(0, 16)}…</span>
                  </>
                ) : (
                  <>
                    <strong>Bản sao lưu phiên bản cũ:</strong> Tệp đúng chuẩn cấu trúc hệ thống nhưng chưa gắn mã băm SHA-256 gốc.
                  </>
                )}
              </div>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-md p-3 grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
              <div>
                Năm học: <strong>{pendingRestore.manifest.counts.academicYears ?? 0}</strong>
              </div>
              <div>
                Kỳ lấy ý kiến: <strong>{pendingRestore.manifest.counts.campaigns ?? 0}</strong>
              </div>
              <div>
                Người nhận: <strong>{pendingRestore.manifest.counts.recipients ?? 0}</strong>
              </div>
              <div>
                Nhật ký gửi: <strong>{pendingRestore.manifest.counts.sendLogs ?? 0}</strong>
              </div>
              <div>
                Đối chiếu: <strong>{pendingRestore.manifest.counts.reconciliations ?? 0}</strong>
              </div>
              <div>
                Chiến dịch nền: <strong>{pendingRestore.manifest.counts.dispatchJobs ?? 0}</strong>
              </div>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-md p-3 text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
              <div className="space-y-1">
                <div>
                  <strong>Cảnh báo ghi đè dữ liệu:</strong> Các bảng thuộc phạm vi sao lưu (
                  <strong>{BACKUP_SCOPE_LABELS[pendingRestore.manifest.scope || 'all']?.label}</strong>) trong cơ sở dữ liệu hiện tại sẽ được thay thế bằng nội dung từ bản sao lưu này.
                </div>
                <div className="text-amber-800">
                  <strong>Bảo vệ an toàn tự động:</strong> Ngay trước khi phục hồi, hệ thống sẽ tự động chụp một bản sao lưu dự phòng (<code>pre_restore</code>) lưu trên máy chủ để Admin có thể quay lại trạng thái hiện tại nếu cần.
                </div>
              </div>
            </div>

            <label className="flex items-start gap-2 text-xs text-slate-800 bg-slate-50 border border-slate-200 rounded-md p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={restoreOverwriteChecked}
                onChange={(e) => setRestoreOverwriteChecked(e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-[#D97706]"
              />
              <span>
                Tôi xác nhận đã kiểm tra thông tin tệp sao lưu và đồng ý ghi đè dữ liệu hiện tại theo phạm vi đã chọn.
              </span>
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPendingRestore(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRestore()}
                disabled={restoring || !restoreOverwriteChecked}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#D97706] rounded-md hover:bg-amber-700 disabled:opacity-50"
              >
                {restoring ? 'Đang tạo bản an toàn & phục hồi...' : 'Xác nhận ghi đè & Phục hồi'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirm enabling auto-prune */}
      {confirmAutoPruneSaveModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center gap-2 text-[#D97706]">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-sm font-semibold text-[#1E293B]">
                Xác nhận bật tự động dọn bản sao lưu cũ
              </h3>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Khi bật tùy chọn này, sau mỗi lần sao lưu tự động thành công, hệ thống chỉ xóa những tệp sao lưu <strong>đồng thời</strong> cũ hơn <strong>{configDraft.retentionDays} ngày</strong> và nằm ngoài <strong>{configDraft.maxRetainedBackups} bản thành công gần nhất</strong>.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmAutoPruneSaveModal(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => void executeSaveConfig(true)}
                disabled={savingConfig}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#D97706] rounded-md hover:bg-amber-700 disabled:opacity-60"
              >
                {savingConfig ? 'Đang lưu...' : 'Đồng ý & Lưu cấu hình'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirm manual retention prune */}
      {confirmPruneNowModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center gap-2 text-[#D97706]">
              <Trash2 className="w-5 h-5" />
              <h3 className="text-sm font-semibold text-[#1E293B]">
                Xác nhận dọn bản sao lưu quá hạn lưu trữ
              </h3>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Hệ thống sẽ kiểm tra và xóa các tệp sao lưu <strong>vượt quá cả {config?.retentionDays ?? configDraft.retentionDays} ngày và ngoài {config?.maxRetainedBackups ?? configDraft.maxRetainedBackups} bản gần nhất</strong>. Mọi bản sao lưu vẫn còn trong chính sách lưu giữ sẽ được giữ nguyên an toàn.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPruneNowModal(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmPruneNow()}
                disabled={pruning}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#D97706] rounded-md hover:bg-amber-700 disabled:opacity-60"
              >
                {pruning ? 'Đang kiểm tra...' : 'Thực hiện dọn bản quá hạn'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
