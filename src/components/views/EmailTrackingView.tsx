import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Info,
  Layers,
  Pause,
  Play,
  RefreshCw,
  Search,
  Server,
  Square,
} from 'lucide-react';
import type {
  Campaign,
  DispatchItemStatus,
  DispatchJobSnapshot,
  DispatchLogRecord,
  DispatchQueueItemView,
  Recipient,
  SendLog,
} from '../../types/survey';
import { OpenStatusText, SendStatusText } from '../StatusLabel';
import { exportTrackingExcel } from '../../utils/exportReports';
import { apiClient } from '../../lib/apiClient';
import { formatEmailProviderLabel } from '../../utils/emailProviders';

interface EmailTrackingViewProps {
  campaign: Campaign | null;
  recipients: Recipient[];
  sendLogs: SendLog[];
  onSyncTrackingEvents: () => Promise<void>;
  onReloadCampaignData?: () => Promise<void>;
  onNotify?: (type: 'success' | 'error' | 'info', message: string) => void;
}

const PAGE_SIZE = 15;

const JOB_STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: 'Nháp', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  waiting: { label: 'Đang chờ lịch / hạn mức', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  queued: { label: 'Trong hàng đợi', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  running: { label: 'Đang gửi nền', cls: 'bg-blue-50 text-[#2563EB] border-blue-200' },
  paused: { label: 'Đang tạm dừng', cls: 'bg-amber-50 text-[#D97706] border-amber-200' },
  recovering: { label: 'Đang khôi phục', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  completed: { label: 'Hoàn tất', cls: 'bg-teal-50 text-[#0D9488] border-teal-200' },
  stopped: { label: 'Đã dừng', cls: 'bg-slate-200 text-slate-700 border-slate-300' },
  cancelled: { label: 'Đã hủy', cls: 'bg-slate-200 text-slate-700 border-slate-300' },
  error: { label: 'Lỗi Worker', cls: 'bg-red-50 text-[#DC2626] border-red-200' },
};

const ITEM_STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: { label: 'Chờ gửi', cls: 'text-slate-600' },
  queued: { label: 'Chờ gửi', cls: 'text-slate-600' },
  processing: { label: 'Đang xử lý', cls: 'text-[#2563EB] font-medium' },
  sending: { label: 'Đang gửi', cls: 'text-[#2563EB] font-medium' },
  sent: { label: 'Đã gửi', cls: 'text-[#0D9488] font-medium' },
  retry: { label: 'Chờ gửi lại', cls: 'text-[#D97706] font-medium' },
  failed: { label: 'Thất bại', cls: 'text-[#DC2626] font-medium' },
  bounced: { label: 'Bị trả lại (Bounce)', cls: 'text-[#DC2626] font-medium' },
  unknown: { label: 'Unknown (Cần đối chiếu)', cls: 'text-[#D97706] font-semibold' },
  needs_reconciliation: { label: 'Unknown (Cần đối chiếu)', cls: 'text-[#D97706] font-semibold' },
  cancelled: { label: 'Đã hủy', cls: 'text-slate-400' },
};

export function EmailTrackingView({
  campaign,
  recipients,
  sendLogs,
  onSyncTrackingEvents,
  onReloadCampaignData,
  onNotify,
}: EmailTrackingViewProps) {
  const [search, setSearch] = useState('');
  const [sendFilter, setSendFilter] = useState('all');
  const [openFilter, setOpenFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [syncing, setSyncing] = useState(false);

  // Background Dispatch Jobs & Queue State
  const [dispatchJobs, setDispatchJobs] = useState<DispatchJobSnapshot[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [queueFilter, setQueueFilter] = useState<DispatchItemStatus | 'all'>('all');
  const [queueItems, setQueueItems] = useState<DispatchQueueItemView[]>([]);
  const [dispatchLogs, setDispatchLogs] = useState<DispatchLogRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const loadJobsAndLogs = async (silent = false) => {
    if (!campaign) return;
    if (!silent) setLoadingJobs(true);
    try {
      const [jobsRes, logsRes] = await Promise.all([
        apiClient.listDispatchJobs(campaign.id, 15),
        apiClient.listDispatchLogs({ campaignId: campaign.id, limit: 50 }),
      ]);
      setDispatchJobs(jobsRes.jobs);
      setDispatchLogs(logsRes.logs);
      if (jobsRes.jobs.length > 0 && !jobsRes.jobs.some((j) => j.id === selectedJobId)) {
        setSelectedJobId(jobsRes.jobs[0].id);
      } else if (jobsRes.jobs.length === 0) {
        setSelectedJobId('');
        setQueueItems([]);
      }
    } catch {
      // Ignore transient
    } finally {
      if (!silent) setLoadingJobs(false);
    }
  };

  const loadQueueForSelectedJob = async (jobId: string, status: DispatchItemStatus | 'all') => {
    if (!jobId) {
      setQueueItems([]);
      return;
    }
    try {
      const res = await apiClient.getDispatchQueueItems(jobId, status);
      setQueueItems(res.items);
    } catch {
      // Ignore transient
    }
  };

  useEffect(() => {
    setSelectedJobId('');
    setQueueItems([]);
    void loadJobsAndLogs(false);
  }, [campaign?.id]);

  useEffect(() => {
    if (selectedJobId) {
      void loadQueueForSelectedJob(selectedJobId, queueFilter);
    }
  }, [selectedJobId, queueFilter]);

  const hasActiveBackgroundJob = dispatchJobs.some(
    (j) =>
      j.status === 'running' ||
      j.status === 'waiting' ||
      j.status === 'recovering' ||
      j.status === 'queued'
  );

  useEffect(() => {
    if (!hasActiveBackgroundJob || !campaign?.id) return;
    const timer = setInterval(() => {
      void loadJobsAndLogs(true);
      if (selectedJobId) {
        void loadQueueForSelectedJob(selectedJobId, queueFilter);
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [hasActiveBackgroundJob, campaign?.id, selectedJobId, queueFilter]);

  const handleJobAction = async (
    jobId: string,
    action: 'pause' | 'resume' | 'cancel' | 'retry'
  ) => {
    setBusyJobId(jobId);
    try {
      if (action === 'pause') {
        await apiClient.pauseDispatchJob(jobId);
        onNotify?.('info', 'Đã tạm dừng chiến dịch gửi email nền.');
      } else if (action === 'resume') {
        await apiClient.resumeDispatchJob(jobId);
        onNotify?.('success', 'Đã tiếp tục chiến dịch gửi email nền.');
      } else if (action === 'cancel') {
        await apiClient.cancelDispatchJob(jobId);
        onNotify?.('info', 'Đã dừng chiến dịch gửi email nền.');
      } else if (action === 'retry') {
        const res = await apiClient.retryFailedDispatchJob(jobId, false);
        onNotify?.('success', `Đã xếp hàng gửi lại ${res.retriedCount} email thất bại.`);
      }
      await loadJobsAndLogs(true);
      if (selectedJobId === jobId) {
        await loadQueueForSelectedJob(jobId, queueFilter);
      }
      await onReloadCampaignData?.();
    } catch (err) {
      onNotify?.('error', err instanceof Error ? err.message : 'Thao tác thất bại.');
    } finally {
      setBusyJobId(null);
    }
  };

  const handleResolveUnknown = async (
    jobId: string,
    itemId: string,
    resolution: 'sent' | 'retry'
  ) => {
    setBusyItemId(itemId);
    try {
      await apiClient.resolveUnknownDispatchItem(jobId, itemId, resolution);
      onNotify?.(
        'success',
        resolution === 'sent'
          ? 'Đã xác nhận email ở trạng thái Đã gửi (không gửi lại để tránh trùng lặp).'
          : 'Đã đưa email vào hàng đợi Gửi lại.'
      );
      await loadJobsAndLogs(true);
      await loadQueueForSelectedJob(jobId, queueFilter);
      await onReloadCampaignData?.();
    } catch (err) {
      onNotify?.(
        'error',
        err instanceof Error ? err.message : 'Không thể đối chiếu trạng thái Unknown.'
      );
    } finally {
      setBusyItemId(null);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return recipients.filter((r) => {
      if (sendFilter !== 'all' && r.sendStatus1 !== sendFilter) return false;
      if (openFilter !== 'all' && r.openStatus !== openFilter) return false;
      if (!q) return true;
      return r.fullName.toLowerCase().includes(q) || r.email.toLowerCase().includes(q);
    });
  }, [recipients, search, sendFilter, openFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncTrackingEvents();
      await loadJobsAndLogs(true);
    } finally {
      setSyncing(false);
    }
  };

  if (!campaign) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-slate-500">
        Vui lòng chọn kỳ lấy ý kiến để theo dõi tình trạng gửi và mở email.
      </div>
    );
  }

  const selectedJob = dispatchJobs.find((j) => j.id === selectedJobId) || null;
  const unknownItemsInQueue = queueItems.filter(
    (it) => it.status === 'unknown' || it.status === 'needs_reconciliation'
  );

  return (
    <div className="space-y-5">
      {/* Technical Accuracy Notice */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex items-start gap-3">
        <Info className="w-5 h-5 text-[#2563EB] shrink-0 mt-0.5" />
        <div className="text-xs text-slate-600 leading-relaxed space-y-1">
          <div className="font-semibold text-[#1E293B]">
            Nguyên tắc kỹ thuật theo dõi gửi &amp; mở email
          </div>
          <p>
            Trạng thái <strong>Đã gửi thành công</strong> ghi nhận thư đã được máy chủ SMTP, Gmail API hoặc Microsoft Graph API chấp nhận chuyển đi — không mặc định đồng nghĩa người nhận đã mở hoặc chắc chắn nhận vào hộp thư đến. Các email đang gửi dở khi máy chủ khởi động lại được đánh dấu <strong>Unknown</strong> để Quản trị viên đối chiếu thủ công, tuyệt đối không tự động gửi trùng.
          </p>
        </div>
      </div>

      {/* Background Email Campaign Queue & Unknown Reconciliation */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-[#2563EB]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Quản lý chiến dịch gửi email nền ({dispatchJobs.length})
            </h3>
          </div>
          <button
            type="button"
            disabled={loadingJobs}
            onClick={() => {
              void loadJobsAndLogs(false);
              if (selectedJobId) void loadQueueForSelectedJob(selectedJobId, queueFilter);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingJobs ? 'animate-spin' : ''}`} />
            Làm mới hàng đợi
          </button>
        </div>

        {dispatchJobs.length === 0 ? (
          <p className="text-xs text-slate-500">
            Chưa có chiến dịch gửi email nền nào được khởi tạo trong kỳ này.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="overflow-x-auto border border-slate-200 rounded">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-3">Mã chiến dịch</th>
                    <th className="py-2.5 px-3">Đợt</th>
                    <th className="py-2.5 px-3">Trạng thái</th>
                    <th className="py-2.5 px-3 text-right">Tiến độ</th>
                    <th className="py-2.5 px-3 text-right">Đã gửi</th>
                    <th className="py-2.5 px-3 text-right">Lỗi / Unknown</th>
                    <th className="py-2.5 px-3">Cập nhật</th>
                    <th className="py-2.5 px-3 text-right">Điều khiển</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dispatchJobs.map((job) => {
                    const meta = JOB_STATUS_META[job.status] || JOB_STATUS_META.queued;
                    const isSelected = job.id === selectedJobId;
                    const isBusy = busyJobId === job.id;
                    return (
                      <tr
                        key={job.id}
                        onClick={() => setSelectedJobId(job.id)}
                        className={`cursor-pointer ${
                          isSelected ? 'bg-blue-50/50' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-2.5 px-3 font-mono font-medium text-[#1E293B]">
                          #{job.id.slice(-8)}
                        </td>
                        <td className="py-2.5 px-3">Lần {job.round}</td>
                        <td className="py-2.5 px-3">
                          <span className={`px-2 py-0.5 rounded border text-[11px] font-medium ${meta.cls}`}>
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">
                          {job.sentCount + job.failedCount + job.needsReconciliationCount + job.cancelledCount}/{job.totalCount}
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-[#0D9488]">
                          {job.sentCount}
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">
                          <span className="text-[#DC2626]">{job.failedCount}</span>
                          {job.needsReconciliationCount > 0 && (
                            <span className="ml-1.5 text-[#D97706] font-semibold">
                              / {job.needsReconciliationCount} Unknown
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-slate-500 tabular-nums whitespace-nowrap">
                          {new Date(job.updatedAt).toLocaleString('vi-VN')}
                        </td>
                        <td
                          className="py-2.5 px-3 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center gap-1">
                            {(job.status === 'running' || job.status === 'waiting') && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleJobAction(job.id, 'pause')}
                                className="px-2 py-1 text-[11px] text-[#D97706] border border-amber-300 rounded hover:bg-amber-50"
                                title="Tạm dừng"
                              >
                                <Pause className="w-3 h-3" />
                              </button>
                            )}
                            {(job.status === 'paused' || job.status === 'error') && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleJobAction(job.id, 'resume')}
                                className="px-2 py-1 text-[11px] text-[#0D9488] border border-teal-300 rounded hover:bg-teal-50"
                                title="Tiếp tục"
                              >
                                <Play className="w-3 h-3" />
                              </button>
                            )}
                            {(job.status === 'running' ||
                              job.status === 'paused' ||
                              job.status === 'waiting') && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleJobAction(job.id, 'cancel')}
                                className="px-2 py-1 text-[11px] text-[#DC2626] border border-red-300 rounded hover:bg-red-50"
                                title="Dừng hẳn"
                              >
                                <Square className="w-3 h-3" />
                              </button>
                            )}
                            {job.failedCount > 0 && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleJobAction(job.id, 'retry')}
                                className="px-2 py-1 text-[11px] text-[#2563EB] border border-blue-300 rounded hover:bg-blue-50"
                                title="Gửi lại các email lỗi"
                              >
                                <RefreshCw className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {selectedJob && (
              <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-slate-50/40">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#1E293B]">
                    <Layers className="w-4 h-4 text-[#2563EB]" />
                    Chi tiết hàng đợi chiến dịch #{selectedJob.id.slice(-8)} ({queueItems.length} mục)
                  </div>
                  <select
                    value={queueFilter}
                    onChange={(e) =>
                      setQueueFilter(e.target.value as DispatchItemStatus | 'all')
                    }
                    className="px-2.5 py-1 text-xs border border-slate-300 rounded bg-white"
                  >
                    <option value="all">Tất cả trạng thái</option>
                    <option value="pending">Chờ gửi (Pending)</option>
                    <option value="processing">Đang xử lý (Processing)</option>
                    <option value="retry">Chờ thử lại (Retry)</option>
                    <option value="sent">Đã gửi (Sent)</option>
                    <option value="failed">Thất bại (Failed)</option>
                    <option value="unknown">Unknown (Cần đối chiếu)</option>
                    <option value="cancelled">Đã hủy (Cancelled)</option>
                  </select>
                </div>

                {unknownItemsInQueue.length > 0 && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
                    <span>
                      Có <strong>{unknownItemsInQueue.length}</strong> email ở trạng thái{' '}
                      <strong>Unknown</strong> (đang gửi dở khi mất kết nối/khởi động lại). Vui lòng kiểm tra hộp thư <em>Sent</em> của tài khoản gửi rồi chọn <strong>Xác nhận đã gửi</strong> hoặc <strong>Xếp hàng gửi lại</strong>.
                    </span>
                  </div>
                )}

                <div className="overflow-x-auto max-h-64 border border-slate-200 rounded bg-white">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <th className="py-2 px-3">#</th>
                        <th className="py-2 px-3">Họ và tên</th>
                        <th className="py-2 px-3">Email</th>
                        <th className="py-2 px-3">Trạng thái</th>
                        <th className="py-2 px-3 text-right">Số lần thử</th>
                        <th className="py-2 px-3">Ghi chú / Lỗi</th>
                        <th className="py-2 px-3 text-right">Đối chiếu Unknown</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {queueItems.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-6 text-center text-slate-500">
                            Không có mục hàng đợi nào phù hợp bộ lọc.
                          </td>
                        </tr>
                      ) : (
                        queueItems.slice(0, 100).map((it) => {
                          const stMeta = ITEM_STATUS_META[it.status] || {
                            label: it.status,
                            cls: 'text-slate-600',
                          };
                          const isUnknown =
                            it.status === 'unknown' || it.status === 'needs_reconciliation';
                          const isItemBusy = busyItemId === it.id;
                          return (
                            <tr key={it.id}>
                              <td className="py-2 px-3 tabular-nums text-slate-500">
                                {it.seqIndex + 1}
                              </td>
                              <td className="py-2 px-3 font-medium">{it.recipientName}</td>
                              <td className="py-2 px-3 font-mono">{it.recipientEmail}</td>
                              <td className="py-2 px-3">
                                <span className={stMeta.cls}>{stMeta.label}</span>
                              </td>
                              <td className="py-2 px-3 text-right tabular-nums">
                                {it.attemptCount}
                              </td>
                              <td className="py-2 px-3 text-slate-500 max-w-xs truncate">
                                {it.errorMessage || it.messageId || '—'}
                              </td>
                              <td className="py-2 px-3 text-right whitespace-nowrap">
                                {isUnknown ? (
                                  <div className="inline-flex gap-1.5">
                                    <button
                                      type="button"
                                      disabled={isItemBusy}
                                      onClick={() =>
                                        void handleResolveUnknown(selectedJob.id, it.id, 'sent')
                                      }
                                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-[#0D9488] border border-teal-300 rounded hover:bg-teal-50"
                                    >
                                      <CheckCircle2 className="w-3 h-3" />
                                      Xác nhận đã gửi
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isItemBusy}
                                      onClick={() =>
                                        void handleResolveUnknown(selectedJob.id, it.id, 'retry')
                                      }
                                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-[#2563EB] border border-blue-300 rounded hover:bg-blue-50"
                                    >
                                      <RefreshCw className="w-3 h-3" />
                                      Gửi lại
                                    </button>
                                  </div>
                                ) : (
                                  '—'
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Filters & Export */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Tìm theo họ tên hoặc email..."
              aria-label="Tìm kiếm theo dõi email"
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md"
            />
          </div>

          <select
            value={sendFilter}
            onChange={(e) => {
              setSendFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Lọc trạng thái gửi"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
          >
            <option value="all">Tất cả trạng thái gửi</option>
            <option value="unsent">Chưa gửi</option>
            <option value="sending">Đang gửi</option>
            <option value="sent">Đã gửi thành công</option>
            <option value="failed">Gửi thất bại</option>
            <option value="bounced">Email bị trả lại (Bounce)</option>
            <option value="pending_confirm">Cần đối chiếu / Chờ xác nhận</option>
          </select>

          <select
            value={openFilter}
            onChange={(e) => {
              setOpenFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Lọc trạng thái mở"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
          >
            <option value="all">Tất cả trạng thái mở</option>
            <option value="opened">Đã mở email</option>
            <option value="not_recorded">Chưa ghi nhận mở email</option>
            <option value="unknown">Không xác định</option>
          </select>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Cập nhật dữ liệu mở thư
          </button>
          <button
            type="button"
            onClick={() => void exportTrackingExcel(filtered, campaign.code)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#0D9488] rounded-md hover:bg-teal-700"
          >
            <Download className="w-3.5 h-3.5" />
            Xuất Excel
          </button>
        </div>
      </div>

      {/* Main Tracking Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <th className="py-3 px-4">STT</th>
                <th className="py-3 px-4">Họ và tên</th>
                <th className="py-3 px-4">Email</th>
                <th className="py-3 px-4">Thời gian gửi</th>
                <th className="py-3 px-4">Trạng thái gửi</th>
                <th className="py-3 px-4">Trạng thái mở</th>
                <th className="py-3 px-4">Chi tiết lỗi / Ghi chú</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {paged.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    Không có bản ghi nào khớp với tiêu chí tìm kiếm.
                  </td>
                </tr>
              ) : (
                paged.map((r, i) => (
                  <tr key={r.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 text-xs text-slate-500 tabular-nums">
                      {(safePage - 1) * PAGE_SIZE + i + 1}
                    </td>
                    <td className="py-2.5 px-4 font-medium text-[#1E293B]">{r.fullName}</td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-700">{r.email}</td>
                    <td className="py-2.5 px-4 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                      {r.sentAt1 ? new Date(r.sentAt1).toLocaleString('vi-VN') : '—'}
                    </td>
                    <td className="py-2.5 px-4">
                      <SendStatusText status={r.sendStatus1} />
                    </td>
                    <td className="py-2.5 px-4">
                      <OpenStatusText status={r.openStatus} />
                      {r.openedAt && (
                        <div className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                          {new Date(r.openedAt).toLocaleString('vi-VN')}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-xs text-slate-500 max-w-xs truncate">
                      {r.sendError1 || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-600">
            <span className="tabular-nums">
              Trang {safePage} / {totalPages} ({filtered.length} bản ghi)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 border border-slate-300 rounded disabled:opacity-40"
              >
                Trước
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1 border border-slate-300 rounded disabled:opacity-40"
              >
                Sau
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Combined Recent Dispatch & Send History Log */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
        <h3 className="text-sm font-semibold text-[#1E293B]">
          Lịch sử sự kiện gửi email từ Background Worker &amp; Chiến dịch ({dispatchLogs.length || sendLogs.length})
        </h3>
        {dispatchLogs.length > 0 ? (
          <div className="overflow-x-auto max-h-64 border border-slate-200 rounded">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Thời gian</th>
                  <th className="py-2 px-3">Đợt</th>
                  <th className="py-2 px-3">Người nhận</th>
                  <th className="py-2 px-3">Tài khoản gửi</th>
                  <th className="py-2 px-3">Kết quả</th>
                  <th className="py-2 px-3">Thông điệp / Mã thư</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {dispatchLogs.slice(0, 50).map((log) => (
                  <tr key={log.id}>
                    <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                      {new Date(log.completedAt || log.startedAt).toLocaleString('vi-VN')}
                    </td>
                    <td className="py-2 px-3">Lần {log.round}</td>
                    <td className="py-2 px-3 font-mono">{log.recipientEmail}</td>
                    <td className="py-2 px-3">
                      <div className="font-mono text-[11px]">{log.senderAccountEmail}</div>
                      <div className="text-[10px] text-slate-400">
                        {formatEmailProviderLabel(log.provider)}
                      </div>
                    </td>
                    <td className="py-2 px-3">
                      <span
                        className={
                          log.status === 'sent'
                            ? 'text-[#0D9488] font-medium'
                            : log.status === 'unknown' || log.status === 'needs_reconciliation'
                            ? 'text-[#D97706] font-medium'
                            : 'text-[#DC2626] font-medium'
                        }
                      >
                        {ITEM_STATUS_META[log.status]?.label || log.status}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-slate-500 truncate max-w-xs">
                      {log.errorMessage || log.messageId || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : sendLogs.length === 0 ? (
          <p className="text-xs text-slate-500">
            Chưa ghi nhận lượt gửi email thực tế nào trong kỳ này.
          </p>
        ) : (
          <div className="overflow-x-auto max-h-60 border border-slate-200 rounded">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Thời gian</th>
                  <th className="py-2 px-3">Đợt</th>
                  <th className="py-2 px-3">Người nhận</th>
                  <th className="py-2 px-3">Kênh gửi</th>
                  <th className="py-2 px-3">Kết quả</th>
                  <th className="py-2 px-3">Thông điệp / Mã thư</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sendLogs.slice(0, 30).map((log) => (
                  <tr key={log.id}>
                    <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                      {new Date(log.sentAt).toLocaleString('vi-VN')}
                    </td>
                    <td className="py-2 px-3">Lần {log.round}</td>
                    <td className="py-2 px-3 font-mono">{log.recipientEmail}</td>
                    <td className="py-2 px-3">{formatEmailProviderLabel(log.provider)}</td>
                    <td className="py-2 px-3">
                      <span
                        className={
                          log.status === 'sent'
                            ? 'text-[#0D9488] font-medium'
                            : 'text-[#DC2626] font-medium'
                        }
                      >
                        {log.status === 'sent' ? 'Thành công' : log.status}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-slate-500 truncate max-w-xs">
                      {log.errorMessage || log.messageId || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
