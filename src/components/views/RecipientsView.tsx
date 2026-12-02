import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import type { Campaign, ColumnMapping, Recipient } from '../../types/survey';
import {
  downloadRecipientSampleExcel,
  exportErrorRowsExcel,
  parseExcelWorkbook,
  type ParsedWorkbookData,
} from '../../utils/exportReports';
import {
  autoMapColumns,
  isValidEmailAddress,
  normalizeEmail,
  validateAndNormalizeRecipients,
} from '../../utils/validation';
import { ResponseStatusText, SendStatusText } from '../StatusLabel';

interface RecipientsViewProps {
  campaign: Campaign | null;
  recipients: Recipient[];
  ownerUid: string;
  canModify: boolean;
  onAddRecipients: (items: Recipient[]) => Promise<void>;
  onUpdateRecipient: (recipient: Recipient) => Promise<void>;
  onDeleteRecipient: (recipientId: string) => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const PAGE_SIZE = 12;

export function RecipientsView({
  campaign,
  recipients,
  ownerUid,
  canModify,
  onAddRecipients,
  onUpdateRecipient,
  onDeleteRecipient,
  onNotify,
}: RecipientsViewProps) {
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [page, setPage] = useState(1);

  // Excel import state
  const [workbook, setWorkbook] = useState<ParsedWorkbookData | null>(null);
  const [selectedSheet, setSelectedSheet] = useState('');
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [importing, setImporting] = useState(false);

  // Manual add/edit state
  const [editing, setEditing] = useState<Recipient | null>(null);
  const [isNewManual, setIsNewManual] = useState(false);
  const [manualError, setManualError] = useState('');

  const groups = useMemo(() => {
    const s = new Set<string>();
    recipients.forEach((r) => {
      if (r.group) s.add(r.group);
    });
    return Array.from(s);
  }, [recipients]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return recipients.filter((r) => {
      if (groupFilter !== 'all' && r.group !== groupFilter) return false;
      if (!q) return true;
      return (
        r.fullName.toLowerCase().includes(q) ||
        r.email.toLowerCase().includes(q) ||
        r.department.toLowerCase().includes(q)
      );
    });
  }, [recipients, search, groupFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const activeSheetData = workbook && selectedSheet ? workbook.sheets[selectedSheet] : null;
  const validationPreview = useMemo(() => {
    if (!activeSheetData) return null;
    return validateAndNormalizeRecipients(activeSheetData.rows, mapping, recipients);
  }, [activeSheetData, mapping, recipients]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = await parseExcelWorkbook(file);
      if (parsed.sheetNames.length === 0) {
        onNotify('error', 'File Excel không có sheet dữ liệu nào.');
        return;
      }
      const firstSheet = parsed.sheetNames[0];
      setWorkbook(parsed);
      setSelectedSheet(firstSheet);
      setMapping(autoMapColumns(parsed.sheets[firstSheet]?.headers ?? []));
    } catch (err) {
      onNotify(
        'error',
        `Không đọc được file Excel: ${err instanceof Error ? err.message : 'Lỗi định dạng'}`
      );
    }
  };

  const handleSheetChange = (sheetName: string) => {
    setSelectedSheet(sheetName);
    if (workbook) {
      setMapping(autoMapColumns(workbook.sheets[sheetName]?.headers ?? []));
    }
  };

  const handleConfirmImport = async () => {
    if (!campaign || !validationPreview) return;
    if (validationPreview.validRows.length === 0) {
      onNotify('error', 'Không có bản ghi hợp lệ nào để nhập vào hệ thống.');
      return;
    }
    setImporting(true);
    try {
      const now = new Date().toISOString();
      const baseStt = recipients.length;
      const newItems: Recipient[] = validationPreview.validRows.map((row, idx) => ({
        id: `rec_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        campaignId: campaign.id,
        ownerId: ownerUid,
        stt: baseStt + idx + 1,
        fullName: row.fullName,
        email: row.email,
        isValidEmail: true,
        department: row.department,
        group: row.group,
        notes: row.notes,
        sendStatus1: 'unsent',
        openStatus: 'unknown',
        responseStatus: 'not_responded',
        reminderStatus: 'not_due',
        createdAt: now,
        updatedAt: now,
      }));
      await onAddRecipients(newItems);
      onNotify(
        'success',
        `Đã nhập ${newItems.length} người nhận hợp lệ vào kỳ ${campaign.code} (giữ nguyên toàn bộ lịch sử gửi hiện có).`
      );
      setWorkbook(null);
    } finally {
      setImporting(false);
    }
  };

  const openManualAdd = () => {
    if (!campaign) return;
    const now = new Date().toISOString();
    setManualError('');
    setIsNewManual(true);
    setEditing({
      id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      campaignId: campaign.id,
      ownerId: ownerUid,
      stt: recipients.length + 1,
      fullName: '',
      email: '',
      isValidEmail: true,
      department: '',
      group: '',
      notes: '',
      sendStatus1: 'unsent',
      openStatus: 'unknown',
      responseStatus: 'not_responded',
      reminderStatus: 'not_due',
      createdAt: now,
      updatedAt: now,
    });
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const fullName = editing.fullName.trim();
    const email = normalizeEmail(editing.email);
    if (!fullName) {
      setManualError('Vui lòng nhập Họ và tên người nhận.');
      return;
    }
    if (!isValidEmailAddress(email)) {
      setManualError('Địa chỉ email không đúng định dạng.');
      return;
    }
    const dup = recipients.find(
      (r) => r.id !== editing.id && normalizeEmail(r.email) === email
    );
    if (dup) {
      setManualError('Email này đã tồn tại trong danh sách của kỳ hiện tại.');
      return;
    }
    const updated: Recipient = {
      ...editing,
      fullName,
      email,
      isValidEmail: true,
      updatedAt: new Date().toISOString(),
    };
    if (isNewManual) {
      await onAddRecipients([updated]);
      onNotify('success', `Đã thêm người nhận ${fullName}.`);
    } else {
      await onUpdateRecipient(updated);
      onNotify('success', `Đã cập nhật thông tin ${fullName}.`);
    }
    setEditing(null);
  };

  if (!campaign) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-slate-500">
        Vui lòng tạo hoặc chọn một kỳ lấy ý kiến phản hồi trước khi quản lý danh sách người nhận.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Import & Actions Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1E293B]">
            Danh sách người nhận — {campaign.code}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Hỗ trợ file Excel (.xlsx, .xls, .csv). Nhập bổ sung không làm mất lịch sử gửi email đã có.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={downloadRecipientSampleExcel}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Tải file Excel mẫu
          </button>

          <label
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#0D9488] rounded-md whitespace-nowrap ${
              canModify ? 'hover:bg-teal-700 cursor-pointer' : 'opacity-50 cursor-not-allowed'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            Nhập từ Excel (.xlsx, .xls, .csv)
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              disabled={!canModify}
              onChange={handleFileChange}
              className="hidden"
            />
          </label>

          <button
            type="button"
            disabled={!canModify}
            onClick={openManualAdd}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Thêm thủ công
          </button>
        </div>
      </div>

      {!canModify && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
          Bạn chỉ có quyền xem danh sách người nhận của kỳ này (do kỳ thuộc người khác hoặc đã kết thúc).
        </div>
      )}

      {/* Excel Mapping & Preview Panel */}
      {workbook && activeSheetData && validationPreview && (
        <div className="bg-white border border-blue-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <FileSpreadsheet className="w-5 h-5 text-[#0D9488]" />
              <div>
                <h3 className="text-sm font-semibold text-[#1E293B]">
                  Xem trước &amp; Ánh xạ cột Excel: {workbook.fileName}
                </h3>
                <p className="text-xs text-slate-500">
                  Chọn sheet và kiểm tra ánh xạ cột trước khi xác nhận nhập dữ liệu
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="excel-sheet-select" className="text-xs font-medium text-slate-600">
                Sheet dữ liệu:
              </label>
              <select
                id="excel-sheet-select"
                value={selectedSheet}
                onChange={(e) => handleSheetChange(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                {workbook.sheetNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Column mapping */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {(
              [
                ['stt', 'STT'],
                ['fullName', 'Họ và tên *'],
                ['email', 'Email *'],
                ['department', 'Đơn vị'],
                ['group', 'Nhóm đối tượng'],
                ['notes', 'Ghi chú'],
              ] as [keyof ColumnMapping, string][]
            ).map(([key, label]) => (
              <div key={key}>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {label}
                </label>
                <select
                  value={mapping[key] ?? ''}
                  onChange={(e) =>
                    setMapping({ ...mapping, [key]: e.target.value || undefined })
                  }
                  className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded bg-white"
                >
                  <option value="">-- Không ánh xạ --</option>
                  {activeSheetData.headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>

          {/* Validation Summary */}
          <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 p-3 rounded border border-slate-200 text-xs">
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#0D9488] tabular-nums">
                <CheckCircle2 className="w-4 h-4" />
                Hợp lệ: {validationPreview.validRows.length}
              </span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#DC2626] tabular-nums">
                <AlertTriangle className="w-4 h-4" />
                Không hợp lệ: {validationPreview.invalidRows.length}
              </span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#D97706] tabular-nums">
                Trùng lặp: {validationPreview.duplicateRows.length}
              </span>
            </div>

            {(validationPreview.invalidRows.length > 0 ||
              validationPreview.duplicateRows.length > 0) && (
              <button
                type="button"
                onClick={() =>
                  exportErrorRowsExcel(
                    validationPreview.invalidRows,
                    validationPreview.duplicateRows,
                    campaign.code
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#DC2626] bg-white border border-red-200 rounded hover:bg-red-50"
              >
                <Download className="w-3.5 h-3.5" />
                Tải file Excel dòng lỗi
              </button>
            )}
          </div>

          {/* Preview Table (First 10 rows) */}
          <div className="overflow-x-auto border border-slate-200 rounded">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Dòng</th>
                  <th className="py-2 px-3">Họ và tên</th>
                  <th className="py-2 px-3">Email</th>
                  <th className="py-2 px-3">Đơn vị</th>
                  <th className="py-2 px-3">Nhóm</th>
                  <th className="py-2 px-3">Kiểm tra</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {validationPreview.allPreviewRows.slice(0, 10).map((row) => (
                  <tr key={row.rowIndex}>
                    <td className="py-2 px-3 tabular-nums text-slate-500">{row.rowIndex}</td>
                    <td className="py-2 px-3 font-medium">{row.fullName || '—'}</td>
                    <td className="py-2 px-3 font-mono">{row.email || '—'}</td>
                    <td className="py-2 px-3">{row.department || '—'}</td>
                    <td className="py-2 px-3">{row.group || '—'}</td>
                    <td className="py-2 px-3">
                      {row.status === 'valid' ? (
                        <span className="text-[#0D9488] font-medium">Hợp lệ</span>
                      ) : (
                        <span className="text-[#DC2626] font-medium">{row.errorReason}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setWorkbook(null)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Đóng xem trước
            </button>
            <button
              type="button"
              disabled={importing || validationPreview.validRows.length === 0}
              onClick={handleConfirmImport}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {importing
                ? 'Đang nhập...'
                : `Xác nhận nhập ${validationPreview.validRows.length} người nhận hợp lệ`}
            </button>
          </div>
        </div>
      )}

      {/* Search & Filter */}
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
              placeholder="Tìm theo họ tên, email hoặc đơn vị..."
              aria-label="Tìm kiếm người nhận"
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md"
            />
          </div>
          <select
            value={groupFilter}
            onChange={(e) => {
              setGroupFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Lọc theo nhóm đối tượng"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
          >
            <option value="all">Tất cả nhóm đối tượng</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </div>
        <div className="text-xs text-slate-500 tabular-nums">
          Tổng số: <strong className="text-[#1E293B]">{filtered.length}</strong> người nhận
        </div>
      </div>

      {/* Recipients Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <th className="py-3 px-4">STT</th>
                <th className="py-3 px-4">Họ và tên</th>
                <th className="py-3 px-4">Email</th>
                <th className="py-3 px-4">Đơn vị</th>
                <th className="py-3 px-4">Nhóm đối tượng</th>
                <th className="py-3 px-4">Gửi L1</th>
                <th className="py-3 px-4">Phản hồi</th>
                <th className="py-3 px-4 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {paged.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-500">
                    Chưa có người nhận nào trong danh sách. Vui lòng nhập file Excel hoặc thêm thủ công.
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
                    <td className="py-2.5 px-4 text-slate-600">{r.department || '—'}</td>
                    <td className="py-2.5 px-4 text-slate-600">{r.group || '—'}</td>
                    <td className="py-2.5 px-4">
                      <SendStatusText status={r.sendStatus1} />
                    </td>
                    <td className="py-2.5 px-4">
                      <ResponseStatusText status={r.responseStatus} />
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!canModify}
                          onClick={() => {
                            if (!canModify) return;
                            setManualError('');
                            setIsNewManual(false);
                            setEditing({ ...r });
                          }}
                          aria-label={`Sửa ${r.fullName}`}
                          className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100 disabled:opacity-35 disabled:cursor-not-allowed"
                        >
                          <Edit3 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          disabled={!canModify}
                          onClick={() => {
                            if (canModify) void onDeleteRecipient(r.id);
                          }}
                          aria-label={`Xóa ${r.fullName}`}
                          className="p-1.5 text-slate-500 hover:text-[#DC2626] rounded hover:bg-red-50 disabled:opacity-35 disabled:cursor-not-allowed"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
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

      {/* Manual Add/Edit Modal */}
      {editing && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-rec-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full p-6 space-y-4">
            <h3 id="manual-rec-title" className="text-base font-semibold text-[#1E293B]">
              {isNewManual ? 'Thêm người nhận mới' : 'Chỉnh sửa thông tin người nhận'}
            </h3>
            {manualError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-[#DC2626]">
                {manualError}
              </div>
            )}
            <form onSubmit={handleSaveManual} className="space-y-3">
              <div>
                <label htmlFor="rec-name" className="block text-xs font-medium text-slate-700 mb-1">
                  Họ và tên *
                </label>
                <input
                  id="rec-name"
                  type="text"
                  required
                  value={editing.fullName}
                  onChange={(e) => setEditing({ ...editing, fullName: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label htmlFor="rec-email" className="block text-xs font-medium text-slate-700 mb-1">
                  Email *
                </label>
                <input
                  id="rec-email"
                  type="email"
                  required
                  value={editing.email}
                  onChange={(e) => setEditing({ ...editing, email: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="rec-dept" className="block text-xs font-medium text-slate-700 mb-1">
                    Đơn vị công tác
                  </label>
                  <input
                    id="rec-dept"
                    type="text"
                    value={editing.department}
                    onChange={(e) => setEditing({ ...editing, department: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="rec-group" className="block text-xs font-medium text-slate-700 mb-1">
                    Nhóm đối tượng
                  </label>
                  <input
                    id="rec-group"
                    type="text"
                    value={editing.group}
                    onChange={(e) => setEditing({ ...editing, group: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="rec-notes" className="block text-xs font-medium text-slate-700 mb-1">
                  Ghi chú
                </label>
                <input
                  id="rec-notes"
                  type="text"
                  value={editing.notes}
                  onChange={(e) => setEditing({ ...editing, notes: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="px-4 py-2 text-sm text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
                >
                  Lưu thông tin
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
