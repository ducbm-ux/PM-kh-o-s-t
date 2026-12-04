import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Layers,
  Pause,
  Play,
  RefreshCw,
  Send,
  Square,
  X,
} from 'lucide-react';
import type {
  DispatchJobSnapshot,
  DispatchStrategy,
  OrchestrationPlan,
  PublicSenderAccount,
} from '../types/survey';
import { apiClient } from '../lib/apiClient';
import { formatEmailProviderLabel } from '../utils/emailProviders';

interface MultiAccountDispatchPanelProps {
  campaignId: string;
  round: 1 | 2;
  targetCount: number;
  senderAccounts: PublicSenderAccount[];
  strategy: DispatchStrategy;
  singleAccountId: string;
  scheduleAt: string;
  onStrategyChange: (s: DispatchStrategy) => void;
  onSingleAccountChange: (id: string) => void;
  onScheduleAtChange: (val: string) => void;
  activeJob: DispatchJobSnapshot | null;
  onOpenConfirmPlan: () => void;
  onJobControl: (action: 'pause' | 'resume' | 'cancel' | 'retry') => Promise<void>;
  onNavigateTracking?: () => void;
}

export function MultiAccountDispatchPanel({
  round,
  targetCount,
  senderAccounts,
  strategy,
  singleAccountId,
  scheduleAt,
  onStrategyChange,
  onSingleAccountChange,
  onScheduleAtChange,
  activeJob,
  onOpenConfirmPlan,
  onJobControl,
  onNavigateTracking,
}: MultiAccountDispatchPanelProps) {
  const activeConnected = senderAccounts.filter((a) => a.isActive && a.status === 'connected');
  const totalRemainingToday = activeConnected.reduce((s, a) => s + (a.remainingToday ?? 0), 0);

  return (
    <div className="space-y-4">
      {/* Multi-Account Orchestration Controls */}
      <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#1E293B]">
            <Layers className="w-4 h-4 text-[#2563EB]" />
            Cấu hình điều phối nhiều tài khoản &amp; Xử lý nền (Background Worker)
          </div>
          <div className="text-xs text-slate-600 tabular-nums">
            Tài khoản sẵn sàng: <strong>{activeConnected.length}/{senderAccounts.length}</strong> ·{' '}
            Tổng hạn mức còn lại hôm nay: <strong className="text-[#0D9488]">{totalRemainingToday}</strong> email
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Chiến lược điều phối
            </label>
            <select
              value={strategy}
              onChange={(e) => onStrategyChange(e.target.value as DispatchStrategy)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
            >
              <option value="round_robin">Chia đều luân phiên nhiều tài khoản (Round-Robin)</option>
              <option value="remaining_quota">Ưu tiên tài khoản còn nhiều hạn mức nhất</option>
              <option value="single">Chỉ gửi bằng 1 tài khoản cố định</option>
            </select>
          </div>

          {strategy === 'single' ? (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Chọn tài khoản gửi cố định
              </label>
              <select
                value={singleAccountId}
                onChange={(e) => onSingleAccountChange(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                <option value="">-- Chọn tài khoản --</option>
                {senderAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.displayName} ({acc.email}) · Còn {acc.remainingToday}/{acc.dailyLimit}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Lịch hẹn giờ chạy (Tùy chọn)
              </label>
              <div className="relative">
                <CalendarClock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={(e) => onScheduleAtChange(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                />
              </div>
            </div>
          )}

          <div className="flex items-end">
            <button
              type="button"
              disabled={targetCount === 0}
              onClick={onOpenConfirmPlan}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
              {round === 1
                ? `Lập kế hoạch & Gửi nền Lần 1 (${targetCount})`
                : `Lập kế hoạch & Gửi email nhắc (${targetCount})`}
            </button>
          </div>
        </div>

        <p className="text-[11px] text-slate-500">
          Sau khi xác nhận, tiến trình chạy hoàn toàn trên máy chủ nội bộ (Background Worker). Quản trị viên có thể đóng trình duyệt hoặc tắt máy cá nhân mà chiến dịch vẫn tự động chạy tiếp và tự phục hồi nếu server khởi động lại.
        </p>
      </div>

      {/* Live Background Job Progress Banner */}
      {activeJob && (
        <div className="bg-white border border-blue-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-[#1E293B]">
                  Chiến dịch nền #{activeJob.id.slice(-8)} — Đợt {activeJob.round}
                </span>
                <span
                  className={`px-2 py-0.5 text-[11px] font-medium rounded border ${
                    activeJob.status === 'running'
                      ? 'bg-blue-50 text-[#2563EB] border-blue-200'
                      : activeJob.status === 'paused'
                      ? 'bg-amber-50 text-[#D97706] border-amber-200'
                      : activeJob.status === 'waiting' || activeJob.status === 'recovering'
                      ? 'bg-sky-50 text-sky-700 border-sky-200'
                      : activeJob.status === 'completed'
                      ? 'bg-teal-50 text-[#0D9488] border-teal-200'
                      : 'bg-red-50 text-[#DC2626] border-red-200'
                  }`}
                >
                  {activeJob.status === 'running'
                    ? 'Đang chạy trên Worker'
                    : activeJob.status === 'waiting'
                    ? 'Đang chờ lịch / hạn mức'
                    : activeJob.status === 'paused'
                    ? 'Đang tạm dừng'
                    : activeJob.status === 'recovering'
                    ? 'Đang phục hồi'
                    : activeJob.status === 'completed'
                    ? 'Đã hoàn tất'
                    : activeJob.status === 'stopped' || activeJob.status === 'cancelled'
                    ? 'Đã dừng'
                    : 'Lỗi'}
                </span>
              </div>

              <div className="text-xs text-slate-600 tabular-nums mt-1 flex flex-wrap gap-3">
                <span>
                  Tổng: <strong>{activeJob.totalCount}</strong>
                </span>
                <span className="text-[#0D9488]">
                  Đã gửi: <strong>{activeJob.sentCount}</strong>
                </span>
                <span>
                  Đang chờ/thử lại: <strong>{activeJob.queuedCount + activeJob.retryCount}</strong>
                </span>
                <span className="text-[#DC2626]">
                  Thất bại: <strong>{activeJob.failedCount}</strong>
                </span>
                {activeJob.needsReconciliationCount > 0 && (
                  <span className="text-[#D97706] font-medium">
                    Unknown cần đối chiếu: <strong>{activeJob.needsReconciliationCount}</strong>
                  </span>
                )}
              </div>
              {activeJob.currentAccountEmail && activeJob.status === 'running' && (
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Đang gửi qua: <span className="font-mono">{activeJob.currentAccountEmail}</span>
                  {activeJob.waitReason ? ` · ${activeJob.waitReason}` : ''}
                </div>
              )}
              {activeJob.waitReason && activeJob.status !== 'running' && (
                <div className="text-[11px] text-[#D97706] mt-0.5">{activeJob.waitReason}</div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(activeJob.status === 'running' || activeJob.status === 'waiting') && (
                <button
                  type="button"
                  onClick={() => void onJobControl('pause')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#D97706] border border-amber-300 rounded hover:bg-amber-50"
                >
                  <Pause className="w-3.5 h-3.5" />
                  Tạm dừng
                </button>
              )}
              {(activeJob.status === 'paused' || activeJob.status === 'error') && (
                <button
                  type="button"
                  onClick={() => void onJobControl('resume')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#0D9488] border border-teal-300 rounded hover:bg-teal-50"
                >
                  <Play className="w-3.5 h-3.5" />
                  Tiếp tục
                </button>
              )}
              {(activeJob.status === 'running' ||
                activeJob.status === 'paused' ||
                activeJob.status === 'waiting') && (
                <button
                  type="button"
                  onClick={() => void onJobControl('cancel')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#DC2626] border border-red-300 rounded hover:bg-red-50"
                >
                  <Square className="w-3.5 h-3.5" />
                  Dừng hẳn
                </button>
              )}
              {activeJob.failedCount > 0 && (
                <button
                  type="button"
                  onClick={() => void onJobControl('retry')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#2563EB] border border-blue-300 rounded hover:bg-blue-50"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Gửi lại lỗi ({activeJob.failedCount})
                </button>
              )}
              {onNavigateTracking && (
                <button
                  type="button"
                  onClick={onNavigateTracking}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50"
                >
                  Xem hàng đợi chi tiết →
                </button>
              )}
            </div>
          </div>

          <div className="w-full h-2.5 bg-slate-100 rounded overflow-hidden">
            <div
              className="h-full bg-[#2563EB] transition-all"
              style={{
                width: `${
                  activeJob.totalCount > 0
                    ? Math.min(
                        100,
                        Math.round(
                          ((activeJob.sentCount +
                            activeJob.failedCount +
                            activeJob.cancelledCount +
                            activeJob.needsReconciliationCount) /
                            activeJob.totalCount) *
                            100
                        )
                      )
                    : 0
                }%`,
              }}
            />
          </div>

          {activeJob.accountBreakdown.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
              {activeJob.accountBreakdown.map((ab) => (
                <div
                  key={ab.accountId}
                  className="p-2 bg-slate-50 border border-slate-200 rounded text-[11px] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-[#1E293B] truncate">{ab.displayName}</div>
                    <div className="font-mono text-slate-500 truncate">{ab.email}</div>
                  </div>
                  <div className="text-right tabular-nums shrink-0">
                    <div className="text-[#0D9488] font-semibold">+{ab.sentInJob} gửi</div>
                    {ab.failedInJob > 0 && (
                      <div className="text-[#DC2626]">{ab.failedInJob} lỗi</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface OrchestrationPlanModalProps {
  open: boolean;
  round: 1 | 2;
  targetCount: number;
  excludedCount?: number;
  strategy: DispatchStrategy;
  singleAccountId?: string;
  scheduleAt?: string;
  gmailAccessToken: string | null;
  onClose: () => void;
  onConfirmStart: () => Promise<void>;
}

export function OrchestrationPlanModal({
  open,
  round,
  targetCount,
  excludedCount,
  strategy,
  singleAccountId,
  scheduleAt,
  gmailAccessToken,
  onClose,
  onConfirmStart,
}: OrchestrationPlanModalProps) {
  const [plan, setPlan] = useState<OrchestrationPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await apiClient.buildDispatchPlan({
          totalRecipients: targetCount,
          strategy,
          singleAccountId: strategy === 'single' ? singleAccountId : undefined,
        });
        if (!cancelled) setPlan(res.plan);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Không thể tính toán kế hoạch điều phối.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, targetCount, strategy, singleAccountId, gmailAccessToken]);

  if (!open) return null;

  const canStart = Boolean(plan && plan.eligibleAccountCount > 0 && plan.allocatedCount > 0 && !starting);

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
    >
      <div className="bg-white border border-slate-200 rounded-xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-semibold text-[#1E293B]">
              Kế hoạch điều phối gửi email nền — Lần {round}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Tổng số người nhận: <strong>{targetCount}</strong>
              {scheduleAt ? ` · Hẹn giờ chạy: ${new Date(scheduleAt).toLocaleString('vi-VN')}` : ' · Chạy ngay trên Background Worker'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded"
            aria-label="Đóng"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {excludedCount !== undefined && excludedCount > 0 && (
          <div className="p-3 bg-blue-50 border border-blue-200 rounded text-xs text-[#2563EB]">
            Hệ thống đã tự động loại trừ <strong>{excludedCount}</strong> người vừa được ghi nhận đã phản hồi để tránh gửi trùng nhắc.
          </div>
        )}

        {loading ? (
          <div className="py-10 text-center text-sm text-slate-500">
            Đang tính toán phân bổ hạn mức theo các tài khoản khả dụng...
          </div>
        ) : error ? (
          <div className="p-4 bg-red-50 border border-red-200 rounded text-xs text-[#DC2626]">
            {error}
          </div>
        ) : plan ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                <div className="text-slate-500">Tài khoản hợp lệ</div>
                <div className="text-lg font-bold text-[#1E293B] tabular-nums mt-0.5">
                  {plan.eligibleAccountCount}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                <div className="text-slate-500">Sẽ phân bổ gửi</div>
                <div className="text-lg font-bold text-[#0D9488] tabular-nums mt-0.5">
                  {plan.allocatedCount}/{plan.totalRecipients}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                <div className="text-slate-500">Số đợt (Batch)</div>
                <div className="text-lg font-bold text-[#1E293B] tabular-nums mt-0.5">
                  {plan.estimatedBatches}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                <div className="text-slate-500">Ước tính thời gian</div>
                <div className="text-lg font-bold text-[#2563EB] tabular-nums mt-0.5">
                  ~{Math.max(1, Math.ceil(plan.estimatedDurationSec / 60))} phút
                </div>
              </div>
            </div>

            {plan.warnings.length > 0 && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900 space-y-1">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-[#D97706]" />
                  Cảnh báo hạn mức / tài khoản
                </div>
                <ul className="list-disc pl-5 space-y-0.5">
                  {plan.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="overflow-x-auto border border-slate-200 rounded">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-3">Ưu tiên</th>
                    <th className="py-2 px-3">Tài khoản</th>
                    <th className="py-2 px-3">Nhà cung cấp</th>
                    <th className="py-2 px-3 text-right">Đã gửi hôm nay</th>
                    <th className="py-2 px-3 text-right">Dự kiến gửi</th>
                    <th className="py-2 px-3 text-right">Còn lại sau đợt</th>
                    <th className="py-2 px-3">Trạng thái điều phối</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {plan.accounts.map((acc) => (
                    <tr key={acc.accountId} className={acc.eligible ? '' : 'bg-slate-50/70 opacity-75'}>
                      <td className="py-2 px-3 tabular-nums font-semibold">#{acc.priorityOrder}</td>
                      <td className="py-2 px-3">
                        <div className="font-medium text-[#1E293B]">{acc.displayName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{acc.email}</div>
                      </td>
                      <td className="py-2 px-3">
                        {formatEmailProviderLabel(acc.authMode, acc.providerSubtype)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">
                        {acc.sentTodayBefore}/{acc.dailyLimit}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums font-semibold text-[#2563EB]">
                        {acc.plannedSendCount}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums text-[#0D9488]">
                        {acc.projectedRemainingTodayAfter}
                      </td>
                      <td className="py-2 px-3">
                        {acc.eligible ? (
                          <span className="inline-flex items-center gap-1 text-[#0D9488] font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Sẵn sàng ({acc.emailsPerBatch}/batch · {acc.emailDelaySec}s)
                          </span>
                        ) : (
                          <span className="text-[#DC2626]">{acc.excludedReason || 'Không khả dụng'}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="text-[11px] text-slate-500 bg-slate-50 p-2.5 rounded border border-slate-200">
              {plan.disclaimer}
            </div>
          </div>
        ) : null}

        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
          <button
            type="button"
            disabled={starting}
            onClick={onClose}
            className="px-4 py-2 text-sm text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
          >
            Hủy bỏ
          </button>
          <button
            type="button"
            disabled={!canStart}
            onClick={async () => {
              setStarting(true);
              try {
                await onConfirmStart();
              } finally {
                setStarting(false);
              }
            }}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            <Send className="w-4 h-4" />
            {starting ? 'Đang khởi tạo...' : 'Xác nhận & Chạy chiến dịch nền'}
          </button>
        </div>
      </div>
    </div>
  );
}
