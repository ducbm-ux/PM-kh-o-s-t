import { useEffect, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Upload,
  X,
} from 'lucide-react';
import { apiClient, getSessionToken } from '../../../lib/apiClient';
import type { BackupHistoryRecord } from '../../../types/survey';

interface BackupRestoreViewProps {
  onDataRestored: () => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

interface ValidationManifest {
  format: string;
  exportedAt: string;
  exportedBy: string;
  dbType: string;
  counts: Record<string, number>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BackupRestoreView({
  onDataRestored,
  onNotify,
}: BackupRestoreViewProps) {
  const [backups, setBackups] = useState<BackupHistoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [notes, setNotes] = useState('');

  // Pending restore state
  const [pendingRestore, setPendingRestore] = useState<{
    sourceLabel: string;
    fileName?: string;
    payload?: unknown;
    manifest: ValidationManifest;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);

  const loadBackups = async () => {
    setLoading(true);
    try {
      const res = await apiClient.listBackups();
      setBackups(res.backups);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không tải được lịch sử sao lưu.');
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
      const res = await apiClient.createBackup(notes.trim());
      setBackups(res.backups);
      setNotes('');
      onNotify('success', `Đã tạo bản sao lưu ${res.backup.fileName} trên máy chủ.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Tạo bản sao lưu thất bại.');
    } finally {
      setCreating(false);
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
        throw new Error('Không thể tải tệp sao lưu từ máy chủ.');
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
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi tải bản sao lưu.');
    }
  };

  const handleValidateServerBackup = async (fileName: string) => {
    try {
      const res = await apiClient.validateBackup({ fileName });
      if (!res.valid || !res.manifest) {
        onNotify('error', res.error || 'Tệp sao lưu không hợp lệ.');
        return;
      }
      setPendingRestore({
        sourceLabel: fileName,
        fileName,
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
      setPendingRestore({
        sourceLabel: file.name,
        payload,
        manifest: res.manifest,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không đọc được tệp JSON sao lưu.');
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore) return;
    setRestoring(true);
    try {
      const res = await apiClient.restoreBackup({
        fileName: pendingRestore.fileName,
        payload: pendingRestore.payload,
        confirmOverwrite: true,
      });
      setBackups(res.backups);
      setPendingRestore(null);
      onNotify('success', res.message);
      await onDataRestored();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Phục hồi dữ liệu thất bại.');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1E293B]">
            Sao lưu & Phục hồi Cơ sở dữ liệu nội bộ
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Tạo bản sao lưu toàn vẹn dữ liệu nghiệp vụ (năm học, kỳ khảo sát, người nhận, lịch sử gửi, đối chiếu, vai trò & người dùng). Bản sao lưu tự động loại bỏ mật khẩu SMTP/Client Secret và hash đăng nhập để đảm bảo an toàn.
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

      {/* Create & Upload Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Archive className="w-4 h-4 text-[#2563EB]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">Tạo bản sao lưu mới trên máy chủ</h3>
          </div>
          <p className="text-xs text-slate-600">
            Lưu một bản snapshot JSON chuẩn hóa vào thư mục sao lưu nội bộ của server và ghi nhận lịch sử.
          </p>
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

        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Upload className="w-4 h-4 text-[#0D9488]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Phục hồi từ tệp sao lưu (.json) tải lên
            </h3>
          </div>
          <p className="text-xs text-slate-600">
            Hệ thống sẽ kiểm tra tính hợp lệ, hiển thị số lượng bản ghi và yêu cầu xác nhận trước khi phục hồi.
          </p>
          <label className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-[#0D9488] bg-teal-50 border border-teal-200 rounded-md hover:bg-teal-100 cursor-pointer">
            <Upload className="w-3.5 h-3.5" />
            Chọn tệp sao lưu JSON để kiểm tra
            <input type="file" accept=".json,application/json" onChange={handleFileUpload} className="hidden" />
          </label>
        </div>
      </div>

      {/* Backup History Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-[#1E293B]">
            Lịch sử các bản sao lưu trên máy chủ ({backups.length})
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                <th className="py-3 px-4">Tên tệp</th>
                <th className="py-3 px-4">Dung lượng</th>
                <th className="py-3 px-4">Người tạo</th>
                <th className="py-3 px-4">Ghi chú</th>
                <th className="py-3 px-4">Thời gian tạo</th>
                <th className="py-3 px-4">Phục hồi gần nhất</th>
                <th className="py-3 px-4 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {backups.map((b) => (
                <tr key={b.id} className="hover:bg-slate-50/70">
                  <td className="py-3 px-4 font-mono font-medium text-[#1E293B]">{b.fileName}</td>
                  <td className="py-3 px-4 text-slate-600">{formatBytes(b.fileSize)}</td>
                  <td className="py-3 px-4 text-slate-700">{b.createdBy}</td>
                  <td className="py-3 px-4 text-slate-600">{b.notes || '—'}</td>
                  <td className="py-3 px-4 text-slate-500">
                    {new Date(b.createdAt).toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-4 text-slate-500">
                    {b.restoredAt ? (
                      <span className="inline-flex items-center gap-1 text-[#0D9488]">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {new Date(b.restoredAt).toLocaleString('vi-VN')}
                      </span>
                    ) : (
                      'Chưa từng'
                    )}
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                    <button
                      type="button"
                      onClick={() => void handleDownloadBackup(b.fileName)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50"
                    >
                      <Download className="w-3 h-3" />
                      Tải về
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleValidateServerBackup(b.fileName)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#D97706] border border-amber-300 rounded hover:bg-amber-50"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Kiểm tra & Phục hồi
                    </button>
                  </td>
                </tr>
              ))}
              {backups.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500">
                    Chưa có bản sao lưu nào trên máy chủ.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confirmation Modal */}
      {pendingRestore && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-lg p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2 text-[#D97706]">
                <ShieldAlert className="w-5 h-5" />
                <h3 className="text-base font-semibold text-[#1E293B]">
                  Xác nhận phục hồi dữ liệu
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

            <div className="text-xs text-slate-700 space-y-2">
              <div>
                Nguồn bản sao lưu: <strong className="font-mono">{pendingRestore.sourceLabel}</strong>
              </div>
              <div>
                Thời điểm xuất:{' '}
                <strong>
                  {new Date(pendingRestore.manifest.exportedAt).toLocaleString('vi-VN')}
                </strong>{' '}
                (bởi {pendingRestore.manifest.exportedBy})
              </div>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-md p-3 grid grid-cols-2 gap-2 text-xs">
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
                Tài khoản người dùng: <strong>{pendingRestore.manifest.counts.users ?? 0}</strong>
              </div>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-md p-3 text-xs text-amber-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
              <div>
                Thao tác phục hồi sẽ <strong>ghi đè toàn bộ dữ liệu nghiệp vụ hiện tại</strong> (năm học, kỳ khảo sát, người nhận, lịch sử gửi, đối chiếu và mẫu email) bằng nội dung trong bản sao lưu này. Các tài khoản đăng nhập hiện có không bị xóa và thông tin mật khẩu SMTP/Client Secret cần kiểm tra lại nếu chuyển máy chủ.
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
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
                disabled={restoring}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#D97706] rounded-md hover:bg-amber-700 disabled:opacity-60"
              >
                {restoring ? 'Đang phục hồi...' : 'Xác nhận ghi đè & Phục hồi'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
