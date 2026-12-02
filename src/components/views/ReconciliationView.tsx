import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  FileSpreadsheet,
  History,
  Search,
  Upload,
  UserCheck,
  XCircle,
} from 'lucide-react';
import type {
  Campaign,
  ColumnMapping,
  ReconciliationRecord,
  Recipient,
  ResponseStatus,
} from '../../types/survey';
import { parseExcelWorkbook, type ParsedWorkbookData } from '../../utils/exportReports';
import { autoMapColumns } from '../../utils/validation';
import { reconcileSurveyResponses } from '../../utils/reconciliation';
import { OpenStatusText, ResponseStatusText, SendStatusText } from '../StatusLabel';

interface ReconciliationViewProps {
  campaign: Campaign | null;
  recipients: Recipient[];
  reconciliations: ReconciliationRecord[];
  ownerUid: string;
  actorEmail: string;
  onApplyReconciliation: (
    updatedRecipients: Recipient[],
    record: ReconciliationRecord
  ) => Promise<void>;
  onManualStatusChange: (
    recipient: Recipient,
    newStatus: ResponseStatus
  ) => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const PAGE_SIZE = 15;

export function ReconciliationView({
  campaign,
  recipients,
  reconciliations,
  ownerUid,
  actorEmail,
  onApplyReconciliation,
  onManualStatusChange,
  onNotify,
}: ReconciliationViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [workbook, setWorkbook] = useState<ParsedWorkbookData | null>(null);
  const [selectedSheet, setSelectedSheet] = useState('');
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [isAfterReminderPhase, setIsAfterReminderPhase] = useState(false);
  const [processing, setProcessing] = useState(false);

  const activeSheet = workbook && selectedSheet ? workbook.sheets[selectedSheet] : null;
  const previewResult = useMemo(() => {
    if (!activeSheet) return null;
    return reconcileSurveyResponses(recipients, activeSheet.rows, mapping, {
      isAfterReminderPhase,
    });
  }, [activeSheet, mapping, recipients, isAfterReminderPhase]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return recipients.filter((r) => {
      if (statusFilter !== 'all' && r.responseStatus !== statusFilter) return false;
      if (!q) return true;
      return r.fullName.toLowerCase().includes(q) || r.email.toLowerCase().includes(q);
    });
  }, [recipients, search, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = await parseExcelWorkbook(file);
      if (parsed.sheetNames.length === 0) {
        onNotify('error', 'File kết quả khảo sát không có dữ liệu.');
        return;
      }
      const first = parsed.sheetNames[0];
      setWorkbook(parsed);
      setSelectedSheet(first);
      setMapping(autoMapColumns(parsed.sheets[first]?.headers ?? []));
    } catch (err) {
      onNotify(
        'error',
        `Lỗi đọc file phản hồi: ${err instanceof Error ? err.message : 'Định dạng không hỗ trợ'}`
      );
    }
  };

  const handleConfirmReconcile = async () => {
    if (!campaign || !workbook || !activeSheet || !previewResult) return;
    setProcessing(true);
    try {
      const rec: ReconciliationRecord = {
        id: `recon_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        campaignId: campaign.id,
        ownerId: ownerUid,
        fileName: workbook.fileName,
        sheetName: selectedSheet,
        totalRows: activeSheet.rows.length,
        matchedCount: previewResult.matchedCount,
        manualCheckCount: previewResult.manualCheckCount,
        unlistedCount: previewResult.unlistedCount,
        duplicateCount: previewResult.duplicateCount,
        unlistedEntries: previewResult.unlistedEntries,
        importedBy: actorEmail || 'Quản trị viên',
        createdAt: new Date().toISOString(),
      };
      await onApplyReconciliation(previewResult.updatedRecipients, rec);
      onNotify(
        'success',
        `Đã đối chiếu xong: ${previewResult.matchedCount} đã phản hồi, ${previewResult.manualCheckCount} cần kiểm tra thủ công, ${previewResult.unlistedCount} ngoài danh sách.`
      );
      setWorkbook(null);
    } finally {
      setProcessing(false);
    }
  };

  if (!campaign) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-slate-500">
        Vui lòng chọn kỳ lấy ý kiến để đối chiếu dữ liệu phản hồi.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header & Upload */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1E293B]">
            Đối chiếu dữ liệu phản hồi — {campaign.code}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Ưu tiên khớp Email chuẩn hóa → Khớp Họ tên tiếng Việt duy nhất → Trùng tên đưa vào Cần kiểm tra thủ công. Bảo toàn kết quả đã xác nhận trước đó.
          </p>
        </div>

        <label className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 cursor-pointer whitespace-nowrap shrink-0">
          <Upload className="w-4 h-4" />
          Tải file Excel kết quả khảo sát (.xlsx, .xls, .csv)
          <input
            type="file"
            accept=".xlsx,.xls,.csv"
            onChange={handleFileUpload}
            className="hidden"
          />
        </label>
      </div>

      {/* Mapping & Preview Panel */}
      {workbook && activeSheet && previewResult && (
        <div className="bg-white border border-blue-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-[#2563EB]" />
              <div>
                <h3 className="text-sm font-semibold text-[#1E293B]">
                  Xem trước đối chiếu: {workbook.fileName}
                </h3>
                <p className="text-xs text-slate-500">
                  Tổng {activeSheet.rows.length} dòng trong sheet {selectedSheet}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <select
                value={selectedSheet}
                onChange={(e) => {
                  const next = e.target.value;
                  setSelectedSheet(next);
                  setMapping(autoMapColumns(workbook.sheets[next]?.headers ?? []));
                }}
                aria-label="Chọn sheet kết quả khảo sát"
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                {workbook.sheetNames.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {(
              [
                ['email', 'Cột Email'],
                ['fullName', 'Cột Họ và tên'],
                ['department', 'Cột Đơn vị'],
                ['respondedAt', 'Cột Thời gian phản hồi'],
              ] as [keyof ColumnMapping, string][]
            ).map(([k, label]) => (
              <div key={k}>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {label}
                </label>
                <select
                  value={mapping[k] ?? ''}
                  onChange={(e) =>
                    setMapping({ ...mapping, [k]: e.target.value || undefined })
                  }
                  className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded bg-white"
                >
                  <option value="">-- Không ánh xạ --</option>
                  {activeSheet.headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-700">
            <input
              type="checkbox"
              checked={isAfterReminderPhase}
              onChange={(e) => setIsAfterReminderPhase(e.target.checked)}
            />
            Đánh dấu lượt đối chiếu này thuộc giai đoạn sau khi gửi email nhắc lần 2
          </label>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 p-3 rounded border border-slate-200 text-xs">
            <div>
              <span className="text-slate-500">Khớp đã phản hồi:</span>{' '}
              <strong className="text-[#0D9488] tabular-nums">
                {previewResult.matchedCount}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Cần kiểm tra thủ công:</span>{' '}
              <strong className="text-[#D97706] tabular-nums">
                {previewResult.manualCheckCount}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Ngoài danh sách gửi:</span>{' '}
              <strong className="text-slate-700 tabular-nums">
                {previewResult.unlistedCount}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Trùng lặp trong file:</span>{' '}
              <strong className="text-[#DC2626] tabular-nums">
                {previewResult.duplicateCount}
              </strong>
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setWorkbook(null)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Hủy
            </button>
            <button
              type="button"
              disabled={processing}
              onClick={handleConfirmReconcile}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {processing ? 'Đang cập nhật...' : 'Xác nhận cập nhật trạng thái đối chiếu'}
            </button>
          </div>
        </div>
      )}

      {/* Filter & Search */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Tìm theo họ tên hoặc email..."
              aria-label="Tìm kiếm đối chiếu phản hồi"
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Lọc trạng thái phản hồi"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
          >
            <option value="all">Tất cả trạng thái phản hồi</option>
            <option value="responded">Đã phản hồi</option>
            <option value="not_responded">Chưa phản hồi</option>
            <option value="manual_check">Cần kiểm tra thủ công</option>
          </select>
        </div>
        <div className="text-xs text-slate-500 tabular-nums">
          Hiển thị: <strong className="text-[#1E293B]">{filtered.length}</strong> người
        </div>
      </div>

      {/* Reconciliation Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <th className="py-3 px-4">STT</th>
                <th className="py-3 px-4">Họ và tên</th>
                <th className="py-3 px-4">Email</th>
                <th className="py-3 px-4">Trạng thái gửi</th>
                <th className="py-3 px-4">Trạng thái mở</th>
                <th className="py-3 px-4">Trạng thái phản hồi</th>
                <th className="py-3 px-4 text-right">Xác nhận thủ công</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {paged.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    Không có bản ghi nào phù hợp.
                  </td>
                </tr>
              ) : (
                paged.map((r, i) => (
                  <tr key={r.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 text-xs text-slate-500 tabular-nums">
                      {(safePage - 1) * PAGE_SIZE + i + 1}
                    </td>
                    <td className="py-2.5 px-4 font-medium text-[#1E293B]">
                      {r.fullName}
                      {r.manualVerified && (
                        <span className="ml-2 text-[11px] text-slate-500 font-normal">
                          (Đã xác nhận tay)
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-700">{r.email}</td>
                    <td className="py-2.5 px-4">
                      <SendStatusText status={r.sendStatus1} />
                    </td>
                    <td className="py-2.5 px-4">
                      <OpenStatusText status={r.openStatus} />
                    </td>
                    <td className="py-2.5 px-4">
                      <ResponseStatusText status={r.responseStatus} />
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void onManualStatusChange(r, 'responded')}
                          title="Xác nhận đã phản hồi"
                          aria-label={`Xác nhận đã phản hồi cho ${r.fullName}`}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 rounded hover:bg-emerald-100"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Đã phản hồi
                        </button>
                        <button
                          type="button"
                          onClick={() => void onManualStatusChange(r, 'not_responded')}
                          title="Đặt lại chưa phản hồi"
                          aria-label={`Đặt chưa phản hồi cho ${r.fullName}`}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 bg-slate-100 rounded hover:bg-slate-200"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Chưa phản hồi
                        </button>
                      </div>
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
              Trang {safePage} / {totalPages}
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

      {/* History & Unlisted Entries */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <h3 className="text-sm font-semibold text-[#1E293B] inline-flex items-center gap-1.5">
            <History className="w-4 h-4 text-[#2563EB]" />
            Lịch sử các lần nhập file đối chiếu ({reconciliations.length})
          </h3>
          {reconciliations.length === 0 ? (
            <p className="text-xs text-slate-500">Chưa có lần nhập file đối chiếu nào.</p>
          ) : (
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {reconciliations.map((rec) => (
                <div
                  key={rec.id}
                  className="p-3 bg-slate-50 border border-slate-200 rounded text-xs space-y-1"
                >
                  <div className="flex justify-between font-medium text-[#1E293B]">
                    <span>{rec.fileName}</span>
                    <span className="tabular-nums text-slate-500">
                      {new Date(rec.createdAt).toLocaleString('vi-VN')}
                    </span>
                  </div>
                  <div className="text-slate-600 tabular-nums">
                    Tổng {rec.totalRows} dòng · Khớp: {rec.matchedCount} · Kiểm tra tay:{' '}
                    {rec.manualCheckCount} · Ngoài DS: {rec.unlistedCount} · Trùng:{' '}
                    {rec.duplicateCount}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <h3 className="text-sm font-semibold text-[#1E293B] inline-flex items-center gap-1.5">
            <UserCheck className="w-4 h-4 text-[#D97706]" />
            Phản hồi ngoài danh sách gửi hoặc trùng lặp (lần nhập gần nhất)
          </h3>
          {reconciliations[0]?.unlistedEntries?.length ? (
            <div className="overflow-x-auto max-h-60 border border-slate-200 rounded">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-3">Họ tên</th>
                    <th className="py-2 px-3">Email</th>
                    <th className="py-2 px-3">Phân loại</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {reconciliations[0].unlistedEntries.map((u, idx) => (
                    <tr key={idx}>
                      <td className="py-2 px-3 font-medium">{u.fullName}</td>
                      <td className="py-2 px-3 font-mono">{u.email || '—'}</td>
                      <td className="py-2 px-3">
                        <ResponseStatusText status={u.reason} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              Chưa ghi nhận phản hồi ngoài danh sách hoặc trùng lặp.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
