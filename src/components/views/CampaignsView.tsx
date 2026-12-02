import { useEffect, useMemo, useState } from 'react';
import {
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  AcademicYear,
  Campaign,
  CampaignStatus,
  DataScope,
  PermissionKey,
  PublicSenderAccount,
  Recipient,
  UserRole,
} from '../../types/survey';
import { CampaignStatusText } from '../StatusLabel';
import { DEFAULT_TEMPLATE_ROUND1, DEFAULT_TEMPLATE_ROUND2 } from '../../utils/seedData';
import { computeCampaignMetrics } from '../../utils/statistics';
import { formatEmailProviderLabel } from '../../utils/emailProviders';
import {
  canDeleteCampaign,
  canEditCampaign,
  canManageSenderEmailAccount,
} from '../../utils/permissions';

interface CampaignsViewProps {
  campaigns: Campaign[];
  academicYears: AcademicYear[];
  selectedAcademicYearId: string;
  selectedCampaignId: string;
  recipientsByCampaign: Record<string, Recipient[]>;
  senderAccounts?: PublicSenderAccount[];
  ownerUid: string;
  currentUserRole: UserRole;
  userPermissions?: PermissionKey[];
  userDepartment?: string;
  userDataScope?: DataScope;
  isAuthenticated: boolean;
  onSelectCampaign: (id: string) => void;
  onSaveCampaign: (campaign: Campaign, isNew: boolean) => Promise<void>;
  onDeleteCampaign: (campaignId: string) => Promise<void>;
  onNavigateTab: (menu: 'recipients' | 'email_tracking' | 'reconciliation') => void;
}

function generateCampaignCode(existing: Campaign[]): string {
  const year = new Date().getFullYear();
  const nextNum = existing.length + 1;
  return `KS-${year}-${String(nextNum).padStart(2, '0')}`;
}

export function CampaignsView({
  campaigns,
  academicYears,
  selectedAcademicYearId,
  selectedCampaignId,
  recipientsByCampaign,
  senderAccounts = [],
  ownerUid,
  currentUserRole,
  userPermissions,
  userDepartment,
  userDataScope,
  isAuthenticated,
  onSelectCampaign,
  onSaveCampaign,
  onDeleteCampaign,
  onNavigateTab,
}: CampaignsViewProps) {
  const roleCtx = useMemo(
    () => ({
      isAuthenticated,
      role: currentUserRole,
      uid: ownerUid,
      permissions: userPermissions,
      department: userDepartment,
      dataScope: userDataScope,
    }),
    [
      isAuthenticated,
      currentUserRole,
      ownerUid,
      userPermissions,
      userDepartment,
      userDataScope,
    ]
  );
  const canEditSenderAccount = canManageSenderEmailAccount(roleCtx);
  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState<string>(selectedAcademicYearId || 'all');
  const [audienceFilter, setAudienceFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [editing, setEditing] = useState<Campaign | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [detailCampaign, setDetailCampaign] = useState<Campaign | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Campaign | null>(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);

  // Sync default filter when active academic year changes from header/settings
  useEffect(() => {
    if (selectedAcademicYearId) {
      setYearFilter(selectedAcademicYearId);
    }
  }, [selectedAcademicYearId]);

  const audienceOptions = useMemo(() => {
    const set = new Set<string>();
    campaigns.forEach((c) => {
      if (c.targetAudience.trim()) set.add(c.targetAudience.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [campaigns]);

  const filtered = campaigns.filter((c) => {
    if (yearFilter !== 'all' && c.academicYearId !== yearFilter) return false;
    if (audienceFilter !== 'all' && c.targetAudience.trim() !== audienceFilter) return false;
    if (statusFilter !== 'all' && c.status !== statusFilter) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.code.toLowerCase().includes(q) ||
      c.name.toLowerCase().includes(q) ||
      c.targetAudience.toLowerCase().includes(q) ||
      (c.academicYearName || '').toLowerCase().includes(q)
    );
  });

  const resolveYearMeta = (yearId: string) => {
    const found = academicYears.find((y) => y.id === yearId);
    return {
      academicYearId: found?.id ?? yearId,
      academicYearName: found?.name ?? '',
    };
  };

  const openCreateModal = () => {
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const defaultYearId =
      (yearFilter !== 'all' ? yearFilter : selectedAcademicYearId) ||
      academicYears.find((y) => y.isDefault)?.id ||
      academicYears[0]?.id ||
      '';
    const yearMeta = resolveYearMeta(defaultYearId);

    setFormError('');
    setIsNew(true);
    setEditing({
      id: `ky_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      code: generateCampaignCode(campaigns),
      name: '',
      academicYearId: yearMeta.academicYearId,
      academicYearName: yearMeta.academicYearName,
      targetAudience: '',
      year: new Date().getFullYear(),
      startDate: today,
      endDate: nextMonth,
      purpose: '',
      surveyUrl: '',
      senderAccountEmail: '',
      status: 'draft',
      notes: '',
      ownerId: ownerUid,
      templateRound1: { ...DEFAULT_TEMPLATE_ROUND1 },
      templateRound2: { ...DEFAULT_TEMPLATE_ROUND2 },
      createdAt: now,
      updatedAt: now,
    });
  };

  const openEditModal = (c: Campaign) => {
    if (!canEditCampaign(roleCtx, c)) {
      return;
    }
    setFormError('');
    setIsNew(false);
    const fallbackYearId = c.academicYearId || selectedAcademicYearId || academicYears[0]?.id || '';
    const yearMeta = resolveYearMeta(fallbackYearId);
    setEditing({
      ...c,
      academicYearId: c.academicYearId || yearMeta.academicYearId,
      academicYearName: c.academicYearName || yearMeta.academicYearName,
      senderAccountEmail: c.senderAccountEmail || '',
    });
  };

  const handleDuplicate = async (c: Campaign) => {
    const now = new Date().toISOString();
    const copy: Campaign = {
      ...c,
      id: `ky_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      code: generateCampaignCode(campaigns),
      name: `${c.name} (Bản sao)`,
      status: 'draft',
      ownerId: ownerUid,
      createdAt: now,
      updatedAt: now,
    };
    await onSaveCampaign(copy, true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    if (!editing.name.trim()) {
      setFormError('Vui lòng nhập Tên kỳ lấy ý kiến phản hồi.');
      return;
    }
    if (academicYears.length > 0 && !editing.academicYearId) {
      setFormError('Vui lòng chọn Năm học áp dụng cho kỳ lấy ý kiến.');
      return;
    }
    if (!editing.targetAudience.trim()) {
      setFormError('Vui lòng nhập Đối tượng lấy ý kiến.');
      return;
    }
    if (editing.endDate < editing.startDate) {
      setFormError('Ngày kết thúc phải lớn hơn hoặc bằng ngày bắt đầu.');
      return;
    }
    setFormError('');
    setSaving(true);
    try {
      const yearMeta = resolveYearMeta(editing.academicYearId);
      await onSaveCampaign(
        {
          ...editing,
          academicYearId: yearMeta.academicYearId,
          academicYearName: yearMeta.academicYearName || editing.academicYearName,
        },
        isNew
      );
      setEditing(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Không thể lưu kỳ lấy ý kiến.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete) return;
    await onDeleteCampaign(confirmDelete.id);
    setConfirmDelete(null);
  };

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm theo mã kỳ, tên kỳ..."
              aria-label="Tìm kiếm kỳ lấy ý kiến"
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
            />
          </div>

          <select
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            aria-label="Lọc theo năm học"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
          >
            {academicYears.map((y) => (
              <option key={y.id} value={y.id}>
                Năm học {y.name}{y.isDefault ? ' (Mặc định)' : ''}
              </option>
            ))}
            <option value="all">Tất cả năm học</option>
          </select>

          <select
            value={audienceFilter}
            onChange={(e) => setAudienceFilter(e.target.value)}
            aria-label="Lọc theo đối tượng khảo sát"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB] max-w-[220px]"
          >
            <option value="all">Tất cả đối tượng</option>
            {audienceOptions.map((aud) => (
              <option key={aud} value={aud}>
                {aud}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Lọc theo trạng thái kỳ"
            className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
          >
            <option value="all">Tất cả trạng thái</option>
            <option value="draft">Nháp</option>
            <option value="active">Đang thực hiện</option>
            <option value="paused">Tạm dừng</option>
            <option value="completed">Đã kết thúc</option>
          </select>
        </div>

        <button
          type="button"
          onClick={openCreateModal}
          className="inline-flex items-center gap-2 px-4 py-2 bg-[#2563EB] text-white text-sm font-medium rounded-md hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          Thêm mới kỳ lấy ý kiến
        </button>
      </div>

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <th className="py-3 px-3 text-center w-12">STT</th>
                <th className="py-3 px-3">Mã kỳ</th>
                <th className="py-3 px-4">Tên kỳ lấy ý kiến</th>
                <th className="py-3 px-3">Năm học</th>
                <th className="py-3 px-4">Đối tượng</th>
                <th className="py-3 px-4">Thời gian</th>
                <th className="py-3 px-3 text-right">Người nhận / Phản hồi</th>
                <th className="py-3 px-3">Trạng thái</th>
                <th className="py-3 px-4 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-slate-500">
                    Chưa có kỳ lấy ý kiến nào phù hợp với bộ lọc năm học hiện tại.
                  </td>
                </tr>
              ) : (
                filtered.map((c, idx) => {
                  const list = recipientsByCampaign[c.id] ?? [];
                  const m = computeCampaignMetrics(list);
                  const isSelected = c.id === selectedCampaignId;
                  const yearLabel =
                    academicYears.find((y) => y.id === c.academicYearId)?.name ||
                    c.academicYearName ||
                    String(c.year);
                  return (
                    <tr
                      key={c.id}
                      className={`hover:bg-slate-50 transition-colors ${
                        isSelected ? 'bg-blue-50/40' : ''
                      }`}
                    >
                      <td className="py-3 px-3 text-center tabular-nums text-xs text-slate-500">
                        {idx + 1}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs font-semibold text-slate-700 whitespace-nowrap">
                        {c.code}
                      </td>
                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => onSelectCampaign(c.id)}
                          className="text-left font-medium text-[#1E293B] hover:text-[#2563EB] transition-colors"
                        >
                          {c.name}
                        </button>
                        {c.surveyUrl && (
                          <div className="text-xs text-slate-400 truncate max-w-xs mt-0.5">
                            {c.surveyUrl}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3 text-xs font-medium text-slate-700 whitespace-nowrap">
                        {yearLabel}
                      </td>
                      <td className="py-3 px-4 text-slate-600">{c.targetAudience}</td>
                      <td className="py-3 px-4 text-xs text-slate-600 whitespace-nowrap tabular-nums">
                        {c.startDate} → {c.endDate}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-xs whitespace-nowrap">
                        <span className="font-semibold text-[#1E293B]">{m.totalRecipients}</span>
                        <span className="text-slate-400 mx-1">/</span>
                        <span className="font-semibold text-[#0D9488]">
                          {m.respondedCount} ({m.responseRate}%)
                        </span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <CampaignStatusText status={c.status} />
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              onSelectCampaign(c.id);
                              setDetailCampaign(c);
                            }}
                            title="Xem chi tiết kỳ"
                            aria-label={`Xem chi tiết ${c.name}`}
                            className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            disabled={!canEditCampaign(roleCtx, c)}
                            onClick={() => openEditModal(c)}
                            title={
                              canEditCampaign(roleCtx, c)
                                ? 'Chỉnh sửa'
                                : 'Chỉ Quản trị viên hoặc người được phân quyền (kỳ chưa kết thúc) mới được chỉnh sửa'
                            }
                            aria-label={`Chỉnh sửa ${c.name}`}
                            className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-500"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDuplicate(c)}
                            title="Sao chép cho đợt tiếp theo"
                            aria-label={`Sao chép ${c.name}`}
                            className="p-1.5 text-slate-500 hover:text-[#0D9488] rounded hover:bg-slate-100"
                          >
                            <Copy className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            disabled={!canDeleteCampaign(roleCtx, c)}
                            onClick={() => {
                              if (canDeleteCampaign(roleCtx, c)) setConfirmDelete(c);
                            }}
                            title={
                              canDeleteCampaign(roleCtx, c)
                                ? 'Xóa kỳ'
                                : 'Chỉ Quản trị viên hoặc chủ sở hữu kỳ ở trạng thái Nháp mới được xóa'
                            }
                            aria-label={`Xóa ${c.name}`}
                            className="p-1.5 text-slate-500 hover:text-[#DC2626] rounded hover:bg-red-50 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-500"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Modal */}
      {editing && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="campaign-modal-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <h3 id="campaign-modal-title" className="text-lg font-semibold text-[#1E293B]">
              {isNew ? 'Thêm mới kỳ lấy ý kiến phản hồi' : 'Chỉnh sửa thông tin kỳ lấy ý kiến'}
            </h3>

            {!isNew && currentUserRole !== 'admin' && editing.status === 'completed' && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
                Kỳ lấy ý kiến đã ở trạng thái <strong>Đã kết thúc</strong>. Chỉ Quản trị viên mới có quyền chỉnh sửa kỳ đã khóa kết thúc.
              </div>
            )}

            {formError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded text-sm text-[#DC2626]">
                {formError}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="camp-code" className="block text-xs font-medium text-slate-700 mb-1">
                    Mã kỳ (Tự động sinh)
                  </label>
                  <input
                    id="camp-code"
                    type="text"
                    value={editing.code}
                    onChange={(e) => setEditing({ ...editing, code: e.target.value })}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="camp-name" className="block text-xs font-medium text-slate-700 mb-1">
                    Tên kỳ lấy ý kiến phản hồi *
                  </label>
                  <input
                    id="camp-name"
                    type="text"
                    required
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    placeholder="VD: Lấy ý kiến Sinh viên về chất lượng giảng dạy HK1"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="camp-academic-year" className="block text-xs font-medium text-slate-700 mb-1">
                    Năm học áp dụng *
                  </label>
                  <select
                    id="camp-academic-year"
                    value={editing.academicYearId}
                    onChange={(e) => {
                      const nextMeta = resolveYearMeta(e.target.value);
                      setEditing({
                        ...editing,
                        academicYearId: nextMeta.academicYearId,
                        academicYearName: nextMeta.academicYearName,
                      });
                    }}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    {academicYears.length === 0 && (
                      <option value="">Chưa cấu hình năm học</option>
                    )}
                    {academicYears.map((y) => (
                      <option key={y.id} value={y.id}>
                        {y.name}{y.isDefault ? ' (Mặc định)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="camp-audience" className="block text-xs font-medium text-slate-700 mb-1">
                    Đối tượng lấy ý kiến *
                  </label>
                  <input
                    id="camp-audience"
                    type="text"
                    required
                    value={editing.targetAudience}
                    onChange={(e) =>
                      setEditing({ ...editing, targetAudience: e.target.value })
                    }
                    placeholder="VD: Giảng viên, Sinh viên..."
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="camp-year" className="block text-xs font-medium text-slate-700 mb-1">
                    Năm thực hiện
                  </label>
                  <input
                    id="camp-year"
                    type="number"
                    min={2000}
                    max={2100}
                    value={editing.year}
                    onChange={(e) =>
                      setEditing({ ...editing, year: Number(e.target.value) || 2026 })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="camp-start" className="block text-xs font-medium text-slate-700 mb-1">
                    Ngày bắt đầu
                  </label>
                  <input
                    id="camp-start"
                    type="date"
                    value={editing.startDate}
                    onChange={(e) => setEditing({ ...editing, startDate: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="camp-end" className="block text-xs font-medium text-slate-700 mb-1">
                    Ngày kết thúc
                  </label>
                  <input
                    id="camp-end"
                    type="date"
                    value={editing.endDate}
                    onChange={(e) => setEditing({ ...editing, endDate: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="camp-status" className="block text-xs font-medium text-slate-700 mb-1">
                    Trạng thái
                  </label>
                  <select
                    id="camp-status"
                    value={editing.status}
                    onChange={(e) =>
                      setEditing({ ...editing, status: e.target.value as CampaignStatus })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="draft">Nháp</option>
                    <option value="active">Đang thực hiện</option>
                    <option value="paused">Tạm dừng</option>
                    <option value="completed">Đã kết thúc</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="camp-url" className="block text-xs font-medium text-slate-700 mb-1">
                    Link biểu mẫu khảo sát
                  </label>
                  <input
                    id="camp-url"
                    type="url"
                    value={editing.surveyUrl}
                    onChange={(e) => setEditing({ ...editing, surveyUrl: e.target.value })}
                    placeholder="https://forms.gle/..."
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="camp-sender-account" className="block text-xs font-medium text-slate-700 mb-1">
                    Tài khoản email gửi đi (tùy chọn)
                  </label>
                  {senderAccounts.length > 0 ? (
                    <select
                      id="camp-sender-account"
                      disabled={!canEditSenderAccount}
                      value={editing.senderAccountId || ''}
                      onChange={(e) => {
                        const acc = senderAccounts.find((a) => a.id === e.target.value);
                        setEditing({
                          ...editing,
                          senderAccountId: acc?.id || '',
                          senderProvider: acc?.authMode,
                          senderAccountEmail: acc?.email || '',
                        });
                      }}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white disabled:bg-slate-50 disabled:text-slate-500"
                    >
                      <option value="">-- Theo tài khoản mặc định hệ thống --</option>
                      {senderAccounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.displayName} ({acc.email}) · {formatEmailProviderLabel(acc.authMode)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="camp-sender-email"
                      type="email"
                      disabled={!canEditSenderAccount}
                      value={editing.senderAccountEmail || ''}
                      onChange={(e) =>
                        setEditing({ ...editing, senderAccountEmail: e.target.value })
                      }
                      placeholder="dbcl@hup.edu.vn"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
                    />
                  )}
                  {!canEditSenderAccount && (
                    <p className="text-[11px] text-amber-700 mt-1">
                      Chỉ Quản trị viên mới được phép thay đổi tài khoản email gửi đi.
                    </p>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="camp-purpose" className="block text-xs font-medium text-slate-700 mb-1">
                  Nội dung / Mục đích lấy ý kiến
                </label>
                <textarea
                  id="camp-purpose"
                  rows={2}
                  value={editing.purpose}
                  onChange={(e) => setEditing({ ...editing, purpose: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>

              <div>
                <label htmlFor="camp-notes" className="block text-xs font-medium text-slate-700 mb-1">
                  Ghi chú
                </label>
                <textarea
                  id="camp-notes"
                  rows={2}
                  value={editing.notes}
                  onChange={(e) => setEditing({ ...editing, notes: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  disabled={saving || (!isNew && currentUserRole !== 'admin' && editing.status === 'completed')}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
                >
                  {saving ? 'Đang lưu...' : isNew ? 'Tạo kỳ lấy ý kiến' : 'Lưu thay đổi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Detail Modal */}
      {detailCampaign && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="detail-modal-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="text-xs font-mono text-slate-500">
                  {detailCampaign.code} · Năm học{' '}
                  {academicYears.find((y) => y.id === detailCampaign.academicYearId)?.name ||
                    detailCampaign.academicYearName ||
                    detailCampaign.year}
                </div>
                <h3 id="detail-modal-title" className="text-lg font-semibold text-[#1E293B]">
                  {detailCampaign.name}
                </h3>
              </div>
              <CampaignStatusText status={detailCampaign.status} />
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm bg-slate-50 p-4 rounded-md border border-slate-200">
              <div>
                <span className="text-slate-500">Đối tượng:</span>{' '}
                <span className="font-medium">{detailCampaign.targetAudience}</span>
              </div>
              <div>
                <span className="text-slate-500">Thời gian:</span>{' '}
                <span className="font-medium tabular-nums">
                  {detailCampaign.startDate} → {detailCampaign.endDate}
                </span>
              </div>
              {detailCampaign.senderAccountEmail && (
                <div className="col-span-2">
                  <span className="text-slate-500">Email gửi đi:</span>{' '}
                  <span className="font-mono text-xs">{detailCampaign.senderAccountEmail}</span>
                </div>
              )}
              <div className="col-span-2">
                <span className="text-slate-500">Mục đích:</span>{' '}
                <span>{detailCampaign.purpose || 'Không có mô tả'}</span>
              </div>
              {detailCampaign.surveyUrl && (
                <div className="col-span-2 flex items-center gap-2">
                  <span className="text-slate-500">Biểu mẫu:</span>
                  <a
                    href={detailCampaign.surveyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[#2563EB] hover:underline inline-flex items-center gap-1 truncate"
                  >
                    {detailCampaign.surveyUrl}
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                </div>
              )}
            </div>

            {(() => {
              const m = computeCampaignMetrics(recipientsByCampaign[detailCampaign.id] ?? []);
              return (
                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="border border-slate-200 rounded p-3">
                    <div className="text-xs text-slate-500">Danh sách người nhận</div>
                    <div className="text-xl font-bold text-[#1E293B] tabular-nums mt-1">
                      {m.totalRecipients}
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded p-3">
                    <div className="text-xs text-slate-500">Đã gửi L1</div>
                    <div className="text-xl font-bold text-[#2563EB] tabular-nums mt-1">
                      {m.sentSuccess1} ({m.sendSuccessRate}%)
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded p-3">
                    <div className="text-xs text-slate-500">Đã phản hồi</div>
                    <div className="text-xl font-bold text-[#0D9488] tabular-nums mt-1">
                      {m.respondedCount} ({m.responseRate}%)
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDetailCampaign(null);
                    onNavigateTab('recipients');
                  }}
                  className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-700 rounded hover:bg-slate-200"
                >
                  Xem danh sách người nhận
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDetailCampaign(null);
                    onNavigateTab('email_tracking');
                  }}
                  className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-700 rounded hover:bg-slate-200"
                >
                  Xem lịch sử gửi email
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDetailCampaign(null);
                    onNavigateTab('reconciliation');
                  }}
                  className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-700 rounded hover:bg-slate-200"
                >
                  Xem kết quả phản hồi
                </button>
              </div>
              <button
                type="button"
                onClick={() => setDetailCampaign(null)}
                className="px-4 py-2 text-sm font-medium bg-[#1E293B] text-white rounded-md hover:bg-slate-800"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Delete Modal */}
      {confirmDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="del-camp-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <h3 id="del-camp-title" className="text-base font-semibold text-[#DC2626]">
              Xác nhận xóa kỳ lấy ý kiến
            </h3>
            <p className="text-sm text-slate-600">
              Bạn có chắc chắn muốn xóa kỳ <strong>{confirmDelete.name}</strong> ({confirmDelete.code})?
              {(recipientsByCampaign[confirmDelete.id]?.length ?? 0) > 0 && (
                <span className="block mt-2 text-[#D97706] font-medium">
                  Cảnh báo: Kỳ này hiện đang có {recipientsByCampaign[confirmDelete.id].length} người nhận và lịch sử liên quan. Toàn bộ dữ liệu thuộc kỳ sẽ bị xóa vĩnh viễn.
                </span>
              )}
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-4 py-2 text-sm font-medium text-white bg-[#DC2626] rounded-md hover:bg-red-700"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
