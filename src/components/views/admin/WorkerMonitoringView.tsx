import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  HeartPulse,
  RefreshCw,
  Server,
} from 'lucide-react';
import { apiClient } from '../../../lib/apiClient';
import type { WorkerLogRecord, WorkerStatusSnapshot } from '../../../types/survey';

interface WorkerMonitoringViewProps {
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function WorkerMonitoringView({ onNotify }: WorkerMonitoringViewProps) {
  const [worker, setWorker] = useState<WorkerStatusSnapshot | null>(null);
  const [logs, setLogs] = useState<WorkerLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const fetchStatus = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiClient.getWorkerStatus();
      setWorker(res.worker);
      setLogs(res.logs);
    } catch (err) {
      if (!silent) {
        onNotify(
          'error',
          err instanceof Error ? err.message : 'Không tải được trạng thái Background Worker.'
        );
      }
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void fetchStatus();
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      void fetchStatus(true);
    }, 4000);
    return () => clearInterval(timer);
  }, [autoRefresh]);

  const handleHealthCheck = async () => {
    setChecking(true);
    try {
      const res = await apiClient.runWorkerHealthCheck();
      setWorker(res.snapshot);
      setLogs(res.logs);
      onNotify(res.ok ? 'success' : 'error', res.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Kiểm tra sức khỏe Worker thất bại.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1E293B]">
            Giám sát hệ thống & Background Email Worker
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Theo dõi tiến trình Worker xử lý hàng đợi gửi email nền, cơ chế khóa thuê đơn (Single-Active Lease), khôi phục sau khởi động lại và log sự kiện.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer mr-2">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            Tự động cập nhật (4s)
          </label>
          <button
            type="button"
            onClick={() => void fetchStatus()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          <button
            type="button"
            onClick={() => void handleHealthCheck()}
            disabled={checking}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
          >
            <HeartPulse className="w-3.5 h-3.5" />
            {checking ? 'Đang kiểm tra...' : 'Kiểm tra sức khỏe Worker'}
          </button>
        </div>
      </div>

      {worker && (worker.status === 'stopped' || worker.status === 'stale') && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 flex items-start gap-3 text-xs text-red-800">
          <AlertTriangle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold text-sm text-[#DC2626]">
              Cảnh báo: Background Email Worker đang {worker.status === 'stopped' ? 'dừng' : 'quá hạn heartbeat'}!
            </div>
            <p className="mt-1">
              Các chiến dịch ở trạng thái Chờ gửi / Đang chạy sẽ không thể tiếp tục gửi cho đến khi tiến trình Worker (nhúng hoặc dịch vụ systemd/Docker `npm run worker`) hoạt động trở lại.
            </p>
          </div>
        </div>
      )}

      {worker && (
        <>
          {/* Summary cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Trạng thái Worker</span>
                <Activity className="w-4 h-4 text-[#0D9488]" />
              </div>
              <div className="mt-2 flex items-center gap-2">
                {worker.status === 'active' ? (
                  <span className="inline-flex items-center gap-1.5 text-base font-bold text-[#0D9488]">
                    <CheckCircle2 className="w-4 h-4" />
                    Đang hoạt động
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-base font-bold text-[#DC2626]">
                    <AlertTriangle className="w-4 h-4" />
                    {worker.status === 'stale' ? 'Mất tín hiệu (Stale)' : 'Đã dừng'}
                  </span>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                Chế độ: <strong>{worker.mode === 'standalone' ? 'Tiến trình độc lập' : 'Nhúng trong Server'}</strong> · PID {worker.pid}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Chiến dịch nền</span>
                <Server className="w-4 h-4 text-[#2563EB]" />
              </div>
              <div className="mt-2 text-xl font-bold text-[#1E293B]">
                {worker.runningCampaignsCount}{' '}
                <span className="text-xs font-normal text-slate-500">đang chạy</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                Chờ lịch: {worker.waitingCampaignsCount} · Tạm dừng: {worker.pausedCampaignsCount}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Heartbeat & Lease</span>
                <Clock className="w-4 h-4 text-slate-500" />
              </div>
              <div className="mt-2 text-xs font-semibold text-[#1E293B]">
                {worker.lastHeartbeatAt
                  ? new Date(worker.lastHeartbeatAt).toLocaleString('vi-VN')
                  : '—'}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                Hết hạn lease:{' '}
                {worker.leaseExpiresAt
                  ? new Date(worker.leaseExpiresAt).toLocaleTimeString('vi-VN')
                  : '—'}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Múi giờ Quota ngày</span>
                <Cpu className="w-4 h-4 text-[#D97706]" />
              </div>
              <div className="mt-2 text-base font-bold text-[#1E293B]">{worker.usageDateKey}</div>
              <div className="mt-1 text-[11px] text-slate-500 font-mono">{worker.timezone}</div>
            </div>
          </div>

          {/* Queue Breakdown */}
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <h3 className="text-sm font-semibold text-[#1E293B] mb-3">
              Thống kê hàng đợi Email toàn hệ thống
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-center">
              <div className="p-3 rounded-md bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Pending (Chờ gửi)</div>
                <div className="text-lg font-bold text-[#1E293B] mt-1">
                  {worker.queueCounts.pending}
                </div>
              </div>
              <div className="p-3 rounded-md bg-blue-50 border border-blue-200">
                <div className="text-[11px] text-[#2563EB]">Processing (Đang gửi)</div>
                <div className="text-lg font-bold text-[#2563EB] mt-1">
                  {worker.queueCounts.processing}
                </div>
              </div>
              <div className="p-3 rounded-md bg-amber-50 border border-amber-200">
                <div className="text-[11px] text-[#D97706]">Retry (Chờ thử lại)</div>
                <div className="text-lg font-bold text-[#D97706] mt-1">
                  {worker.queueCounts.retry}
                </div>
              </div>
              <div className="p-3 rounded-md bg-teal-50 border border-teal-200">
                <div className="text-[11px] text-[#0D9488]">Sent (Đã gửi)</div>
                <div className="text-lg font-bold text-[#0D9488] mt-1">
                  {worker.queueCounts.sent}
                </div>
              </div>
              <div className="p-3 rounded-md bg-red-50 border border-red-200">
                <div className="text-[11px] text-[#DC2626]">Failed (Thất bại)</div>
                <div className="text-lg font-bold text-[#DC2626] mt-1">
                  {worker.queueCounts.failed}
                </div>
              </div>
              <div className="p-3 rounded-md bg-amber-50 border border-amber-300">
                <div className="text-[11px] text-amber-800">Unknown (Cần đối chiếu)</div>
                <div className="text-lg font-bold text-amber-800 mt-1">
                  {worker.queueCounts.unknown}
                </div>
              </div>
              <div className="p-3 rounded-md bg-slate-100 border border-slate-200">
                <div className="text-[11px] text-slate-500">Cancelled (Đã hủy)</div>
                <div className="text-lg font-bold text-slate-600 mt-1">
                  {worker.queueCounts.cancelled}
                </div>
              </div>
            </div>
            <div className="mt-3 text-[11px] text-slate-500">
              Worker ID: <code className="text-slate-700">{worker.workerId}</code> · Khởi động lúc:{' '}
              {worker.lastStartedAt ? new Date(worker.lastStartedAt).toLocaleString('vi-VN') : '—'}
              {worker.lastJobAt && (
                <> · Xử lý job gần nhất: {new Date(worker.lastJobAt).toLocaleString('vi-VN')}</>
              )}
            </div>
          </div>
        </>
      )}

      {/* Worker Logs */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[#1E293B]">
            Nhật ký hoạt động Worker ({logs.length} dòng gần nhất)
          </h3>
        </div>
        <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                <th className="py-2.5 px-4">Thời gian</th>
                <th className="py-2.5 px-4">Mức độ</th>
                <th className="py-2.5 px-4">Worker ID</th>
                <th className="py-2.5 px-4">Job ID</th>
                <th className="py-2.5 px-4">Thông điệp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.map((l) => (
                <tr key={l.id} className="hover:bg-slate-50/70">
                  <td className="py-2 px-4 whitespace-nowrap text-slate-500">
                    {new Date(l.createdAt).toLocaleString('vi-VN')}
                  </td>
                  <td className="py-2 px-4">
                    <span
                      className={`font-semibold uppercase text-[11px] ${
                        l.level === 'error'
                          ? 'text-[#DC2626]'
                          : l.level === 'warn'
                          ? 'text-[#D97706]'
                          : 'text-[#0D9488]'
                      }`}
                    >
                      {l.level}
                    </span>
                  </td>
                  <td className="py-2 px-4 font-mono text-[11px] text-slate-600">{l.workerId}</td>
                  <td className="py-2 px-4 font-mono text-[11px] text-slate-500">
                    {l.jobId || '—'}
                  </td>
                  <td className="py-2 px-4 text-slate-700">{l.message}</td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    Chưa có nhật ký Worker.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
