import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarRange,
  Database,
  Edit3,
  FolderKanban,
  HardDrive,
  Image as ImageIcon,
  Plus,
  Save,
  Search,
  Server,
  Star,
  Trash2,
} from 'lucide-react';
import type {
  AcademicYear,
  AcademicYearStatus,
  ActiveMenuKey,
  Campaign,
  PermissionKey,
  PublicSenderAccount,
  SystemConfig,
  UserRole,
} from '../../types/survey';
import { EmailAccountsManager } from '../EmailAccountsManager';
import {
  canDeleteAcademicYear,
  validateAcademicYearInput,
} from '../../utils/academicYears';

import {
  canDeleteAcademicYearByRole,
  canManageAcademicYears,
  canManageSystemAndFirebaseConfig,
  canSetDefaultAcademicYear,
  hasPermission,
} from '../../utils/permissions';

interface SettingsViewProps {
  viewMode: 'academic_years' | 'system_config';
  systemConfig: SystemConfig;
  academicYears: AcademicYear[];
  selectedAcademicYearId: string;
  campaigns: Campaign[];
  currentUserRole: UserRole;
  userPermissions?: PermissionKey[];
  isAuthenticated: boolean;
  ownerUid: string;
  onSelectAcademicYear: (yearId: string) => void;
  onSaveAcademicYear: (year: AcademicYear, isNew: boolean) => Promise<void>;
  onSetDefaultAcademicYear: (yearId: string) => Promise<void>;
  onDeleteAcademicYear: (yearId: string) => Promise<void>;
  onNavigateToCampaigns: () => void;
  onNavigateAdminMenu?: (menu: ActiveMenuKey) => void;
  onSaveSystemConfig: (cfg: SystemConfig) => Promise<void>;
  senderAccounts: PublicSenderAccount[];
  emailRedirectUri: string;
  emailEnvDefaults: {
    microsoftTenantId: string;
    hasMicrosoftClientId: boolean;
    hasMicrosoftClientSecret: boolean;
  };
  userEmail: string;
  gmailConnected: boolean;
  gmailAccessToken: string | null;
  onConnectGmail?: () => Promise<void>;
  onRefreshSenderAccounts: () => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const YEAR_STATUS_LABEL: Record<AcademicYearStatus, { text: string; cls: string }> = {
  active: { text: 'Đang hoạt động', cls: 'text-[#0D9488] font-medium' },
  ended: { text: 'Đã kết thúc', cls: 'text-slate-600 font-medium' },
  locked: { text: 'Đã khóa dữ liệu', cls: 'text-[#D97706] font-medium' },
};

export function SettingsView({
  viewMode,
  systemConfig,
  academicYears,
  selectedAcademicYearId,
  campaigns,
  currentUserRole,
  userPermissions,
  isAuthenticated,
  ownerUid,
  onSelectAcademicYear,
  onSaveAcademicYear,
  onSetDefaultAcademicYear,
  onDeleteAcademicYear,
  onNavigateToCampaigns,
  onNavigateAdminMenu,
  onSaveSystemConfig,
  senderAccounts,
  emailRedirectUri,
  emailEnvDefaults,
  userEmail,
  gmailConnected,
  gmailAccessToken,
  onConnectGmail,
  onRefreshSenderAccounts,
  onNotify,
}: SettingsViewProps) {
  const [form, setForm] = useState<SystemConfig>(systemConfig);
  const [saving, setSaving] = useState(false);

  // Academic Year Management State
  const [yearSearch, setYearSearch] = useState('');
  const [yearStatusFilter, setYearStatusFilter] = useState<string>('all');
  const [editingYear, setEditingYear] = useState<AcademicYear | null>(null);
  const [isNewYear, setIsNewYear] = useState(false);
  const [yearFormError, setYearFormError] = useState('');
  const [savingYear, setSavingYear] = useState(false);
  const [inspectYear, setInspectYear] = useState<AcademicYear | null>(null);
  const [deleteYearModal, setDeleteYearModal] = useState<{
    year: AcademicYear;
    blockedReason?: string;
    dependentCampaigns: Campaign[];
  } | null>(null);

  const roleCtx = useMemo(
    () => ({
      isAuthenticated,
      role: currentUserRole,
      uid: ownerUid,
      permissions: userPermissions,
    }),
    [isAuthenticated, currentUserRole, ownerUid, userPermissions]
  );
  const canEditYears = canManageAcademicYears(roleCtx);
  const canSetDefaultYear = canSetDefaultAcademicYear(roleCtx);
  const canDeleteYears = canDeleteAcademicYearByRole(roleCtx);
  const canEditAdminSettings = canManageSystemAndFirebaseConfig(roleCtx);
  const canOpenServerDb = hasPermission(roleCtx, 'admin:server_db');
  const canOpenBackup = hasPermission(roleCtx, 'admin:backup');

  useEffect(() => {
    setForm(systemConfig);
  }, [systemConfig]);

  const filteredYears = useMemo(() => {
    const q = yearSearch.trim().toLowerCase();
    return academicYears.filter((y) => {
      if (yearStatusFilter !== 'all' && y.status !== yearStatusFilter) return false;
      if (!q) return true;
      return (
        y.code.toLowerCase().includes(q) ||
        y.name.toLowerCase().includes(q) ||
        (y.notes || '').toLowerCase().includes(q)
      );
    });
  }, [academicYears, yearSearch, yearStatusFilter]);

  const openCreateYearModal = () => {
    const now = new Date().toISOString();
    const curYear = new Date().getFullYear();
    setYearFormError('');
    setIsNewYear(true);
    setEditingYear({
      id: `ny_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      code: `NH-${curYear}-${curYear + 1}`,
      name: `${curYear}–${curYear + 1}`,
      startDate: `${curYear}-09-01`,
      endDate: `${curYear + 1}-06-30`,
      status: 'active',
      isDefault: academicYears.length === 0,
      notes: '',
      ownerId: ownerUid,
      createdAt: now,
      updatedAt: now,
    });
  };

  const openEditYearModal = (y: AcademicYear) => {
    setYearFormError('');
    setIsNewYear(false);
    setEditingYear({ ...y });
  };

  const handleYearSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingYear) return;
    const errMsg = validateAcademicYearInput(editingYear, academicYears);
    if (errMsg) {
      setYearFormError(errMsg);
      return;
    }
    setYearFormError('');
    setSavingYear(true);
    try {
      await onSaveAcademicYear(editingYear, isNewYear);
      setEditingYear(null);
    } catch (err) {
      setYearFormError(err instanceof Error ? err.message : 'Không thể lưu năm học.');
    } finally {
      setSavingYear(false);
    }
  };

  const requestDeleteYear = (y: AcademicYear) => {
    const check = canDeleteAcademicYear(y.id, campaigns);
    const dependentCampaigns = campaigns.filter((c) => c.academicYearId === y.id);
    setDeleteYearModal({
      year: y,
      blockedReason: check.allowed ? undefined : check.reason,
      dependentCampaigns,
    });
  };

  const confirmDeleteYear = async () => {
    if (!deleteYearModal || deleteYearModal.blockedReason) return;
    await onDeleteAcademicYear(deleteYearModal.year.id);
    setDeleteYearModal(null);
  };

  const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 150_000) {
      onNotify('error', 'Ảnh logo vượt quá 150KB. Vui lòng chọn ảnh nhẹ hơn.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setForm((prev) => ({ ...prev, logoDataUrl: reader.result as string }));
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveSystemConfig({ ...form, updatedAt: new Date().toISOString() });
      onNotify('success', 'Đã lưu cấu hình hệ thống.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lưu cấu hình thất bại.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">

      {/* VIEW MODE 1: QUẢN LÝ NĂM HỌC */}
      {viewMode === 'academic_years' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-[#1E293B]">
                  Quản lý năm học &amp; Kỳ mặc định khi khởi động
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Dữ liệu kỳ lấy ý kiến và báo cáo thống kê được phân tách độc lập theo từng năm học. Khi mở hệ thống, ứng dụng luôn tự chọn năm học mặc định.
                </p>
              </div>
              <button
                type="button"
                disabled={!canEditYears}
                onClick={openCreateYearModal}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                Thêm năm học mới
              </button>
            </div>

            {!canEditYears && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
                Bạn đang đăng nhập với vai trò <strong>Người sử dụng</strong>. Chỉ Quản trị viên mới có quyền thêm, sửa, xóa hoặc đổi năm học mặc định.
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[220px] max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={yearSearch}
                  onChange={(e) => setYearSearch(e.target.value)}
                  placeholder="Tìm theo mã hoặc tên năm học..."
                  aria-label="Tìm kiếm năm học"
                  className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </div>
              <select
                value={yearStatusFilter}
                onChange={(e) => setYearStatusFilter(e.target.value)}
                aria-label="Lọc trạng thái năm học"
                className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                <option value="all">Tất cả trạng thái</option>
                <option value="active">Đang hoạt động</option>
                <option value="ended">Đã kết thúc</option>
                <option value="locked">Đã khóa dữ liệu</option>
              </select>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                    <th className="py-3 px-3 text-center w-12">STT</th>
                    <th className="py-3 px-3">Mã năm học</th>
                    <th className="py-3 px-4">Tên năm học</th>
                    <th className="py-3 px-4">Thời gian áp dụng</th>
                    <th className="py-3 px-3 text-right">Số kỳ khảo sát</th>
                    <th className="py-3 px-3">Trạng thái</th>
                    <th className="py-3 px-4 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredYears.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500 text-sm">
                        Chưa có năm học nào phù hợp với điều kiện tìm kiếm.
                      </td>
                    </tr>
                  ) : (
                    filteredYears.map((y, idx) => {
                      const campaignCount = campaigns.filter(
                        (c) => c.academicYearId === y.id
                      ).length;
                      const isCurrent = y.id === selectedAcademicYearId;
                      const st = YEAR_STATUS_LABEL[y.status] ?? YEAR_STATUS_LABEL.active;

                      return (
                        <tr
                          key={y.id}
                          className={isCurrent ? 'bg-blue-50/40' : 'hover:bg-slate-50'}
                        >
                          <td className="py-3 px-3 text-center tabular-nums text-xs text-slate-500">
                            {idx + 1}
                          </td>
                          <td className="py-3 px-3 font-mono text-xs font-semibold text-slate-700 whitespace-nowrap">
                            {y.code}
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-semibold text-[#1E293B]">{y.name}</div>
                            <div className="text-[11px] text-slate-500 space-x-2">
                              {y.isDefault && (
                                <span className="text-[#2563EB] font-semibold">
                                  Năm học mặc định
                                </span>
                              )}
                              {isCurrent && (
                                <span className="text-[#0D9488] font-medium">
                                  · Đang chọn làm việc
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                            {y.startDate} → {y.endDate}
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums font-medium">
                            <button
                              type="button"
                              onClick={() => setInspectYear(y)}
                              className="text-[#2563EB] hover:underline"
                            >
                              {campaignCount} kỳ
                            </button>
                          </td>
                          <td className="py-3 px-3 text-xs whitespace-nowrap">
                            <span className={st.cls}>{st.text}</span>
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center justify-end gap-1.5">
                              {!isCurrent && (
                                <button
                                  type="button"
                                  onClick={() => onSelectAcademicYear(y.id)}
                                  className="px-2.5 py-1 text-xs font-medium text-[#2563EB] border border-blue-200 rounded hover:bg-blue-50 whitespace-nowrap"
                                >
                                  Chuyển sang
                                </button>
                              )}
                              {!y.isDefault && canSetDefaultYear && (
                                <button
                                  type="button"
                                  onClick={() => void onSetDefaultAcademicYear(y.id)}
                                  title="Đặt làm năm học mặc định khi mở hệ thống"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap"
                                >
                                  <Star className="w-3.5 h-3.5 text-[#D97706]" />
                                  Mặc định
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setInspectYear(y)}
                                title="Xem danh sách kỳ thuộc năm học"
                                aria-label={`Xem kỳ thuộc ${y.name}`}
                                className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100"
                              >
                                <FolderKanban className="w-4 h-4" />
                              </button>
                              {canEditYears && (
                                <button
                                  type="button"
                                  onClick={() => openEditYearModal(y)}
                                  title="Chỉnh sửa năm học"
                                  aria-label={`Sửa năm học ${y.name}`}
                                  className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100"
                                >
                                  <Edit3 className="w-4 h-4" />
                                </button>
                              )}
                              {canDeleteYears && (
                                <button
                                  type="button"
                                  onClick={() => requestDeleteYear(y)}
                                  title="Xóa năm học"
                                  aria-label={`Xóa năm học ${y.name}`}
                                  className="p-1.5 text-slate-500 hover:text-[#DC2626] rounded hover:bg-red-50"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              )}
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
        </div>
      )}

      {/* SYSTEM CONFIG */}
      {viewMode === 'system_config' && (
        <div className="space-y-6">
          {!canEditAdminSettings && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
              Bạn không có quyền chỉnh sửa cấu hình tài khoản gửi email hoặc thông số hệ thống. Vui lòng liên hệ Quản trị viên để được cấp quyền tương ứng.
            </div>
          )}

          {/* Multi-provider Email Account Configuration (Gmail, Google Workspace, Outlook & Microsoft 365) */}
          <EmailAccountsManager
            accounts={senderAccounts}
            redirectUri={emailRedirectUri}
            envDefaults={emailEnvDefaults}
            canEditAdminSettings={canEditAdminSettings}
            isAuthenticated={isAuthenticated}
            gmailConnected={gmailConnected}
            userEmail={userEmail}
            gmailAccessToken={gmailAccessToken}
            onConnectGmail={onConnectGmail}
            onRefreshAccounts={onRefreshSenderAccounts}
            onNotify={onNotify}
          />

          <form
            onSubmit={handleSave}
            className="bg-white border border-slate-200 rounded-lg p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-[#1E293B]">
                Cấu hình đơn vị &amp; Thời gian lưu trữ dữ liệu
              </h2>
              <button
                type="submit"
                disabled={saving || !canEditAdminSettings}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {saving ? 'Đang lưu...' : 'Lưu cấu hình'}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label htmlFor="sys-org" className="block text-xs font-medium text-slate-700 mb-1">
                  Tên cơ quan / Trường đại học
                </label>
                <input
                  id="sys-org"
                  type="text"
                  required
                  disabled={!canEditAdminSettings}
                  value={form.organizationName}
                  onChange={(e) => setForm({ ...form, organizationName: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
                />
              </div>
              <div>
                <label htmlFor="sys-dept" className="block text-xs font-medium text-slate-700 mb-1">
                  Tên đơn vị chủ quản (ĐBCL)
                </label>
                <input
                  id="sys-dept"
                  type="text"
                  disabled={!canEditAdminSettings}
                  value={form.departmentName}
                  onChange={(e) => setForm({ ...form, departmentName: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
                />
              </div>
              <div>
                <label htmlFor="sys-ret" className="block text-xs font-medium text-slate-700 mb-1">
                  Thời gian lưu trữ dữ liệu (ngày)
                </label>
                <input
                  id="sys-ret"
                  type="number"
                  min={30}
                  max={3650}
                  disabled={!canEditAdminSettings}
                  value={form.retentionDays}
                  onChange={(e) =>
                    setForm({ ...form, retentionDays: Number(e.target.value) || 365 })
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md tabular-nums disabled:bg-slate-50 disabled:text-slate-500"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-2">
              {form.logoDataUrl ? (
                <img
                  src={form.logoDataUrl}
                  alt="Logo đơn vị"
                  className="h-12 w-auto border border-slate-200 rounded p-1 bg-white"
                />
              ) : (
                <div className="h-12 px-4 border border-dashed border-slate-300 rounded flex items-center text-xs text-slate-400">
                  Chưa tải logo
                </div>
              )}
              <label
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md ${
                  canEditAdminSettings
                    ? 'cursor-pointer hover:bg-slate-50'
                    : 'opacity-50 cursor-not-allowed'
                }`}
              >
                <ImageIcon className="w-4 h-4" />
                Tải lên logo đơn vị (≤ 150KB)
                <input
                  type="file"
                  accept="image/*"
                  disabled={!canEditAdminSettings}
                  onChange={handleLogoUpload}
                  className="hidden"
                />
              </label>
            </div>
          </form>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Database className="w-5 h-5 text-[#0D9488]" />
                <h3 className="text-sm font-semibold text-[#1E293B]">
                  Lưu trữ tập trung trên máy chủ nội bộ
                </h3>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                Toàn bộ năm học, kỳ lấy ý kiến, danh sách người nhận, hàng đợi gửi email nền và nhật ký kiểm toán được lưu trữ tập trung tại cơ sở dữ liệu máy chủ nội bộ (SQLite / PostgreSQL / MySQL).
              </p>
              {canOpenServerDb && onNavigateAdminMenu && (
                <button
                  type="button"
                  onClick={() => onNavigateAdminMenu('admin_server_db')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-[#2563EB] bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100"
                >
                  <Server className="w-4 h-4" />
                  Mở Cấu hình Server &amp; Database
                </button>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <div className="flex items-center gap-2">
                <HardDrive className="w-5 h-5 text-[#2563EB]" />
                <h3 className="text-sm font-semibold text-[#1E293B]">
                  Sao lưu &amp; Phục hồi cơ sở dữ liệu
                </h3>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                Quản trị viên có thể tạo bản sao lưu máy chủ định kỳ, tải tệp JSON về máy hoặc kiểm tra tính hợp lệ và phục hồi lại toàn bộ dữ liệu từ mục Quản trị hệ thống.
              </p>
              {canOpenBackup && onNavigateAdminMenu && (
                <button
                  type="button"
                  onClick={() => onNavigateAdminMenu('admin_backup')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-[#0D9488] bg-teal-50 border border-teal-200 rounded-md hover:bg-teal-100"
                >
                  <HardDrive className="w-4 h-4" />
                  Mở Sao lưu &amp; Phục hồi hệ thống
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal: Add / Edit Academic Year */}
      {editingYear && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="year-modal-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-lg w-full p-6 space-y-4">
            <h3 id="year-modal-title" className="text-lg font-semibold text-[#1E293B]">
              {isNewYear ? 'Thêm năm học mới' : 'Chỉnh sửa thông tin năm học'}
            </h3>

            {yearFormError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded text-sm text-[#DC2626]">
                {yearFormError}
              </div>
            )}

            <form onSubmit={handleYearSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="ny-code" className="block text-xs font-medium text-slate-700 mb-1">
                    Mã năm học *
                  </label>
                  <input
                    id="ny-code"
                    type="text"
                    required
                    value={editingYear.code}
                    onChange={(e) => setEditingYear({ ...editingYear, code: e.target.value })}
                    placeholder="VD: NH-2026-2027"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="ny-name" className="block text-xs font-medium text-slate-700 mb-1">
                    Tên năm học *
                  </label>
                  <input
                    id="ny-name"
                    type="text"
                    required
                    value={editingYear.name}
                    onChange={(e) => setEditingYear({ ...editingYear, name: e.target.value })}
                    placeholder="VD: 2026–2027"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="ny-start" className="block text-xs font-medium text-slate-700 mb-1">
                    Ngày bắt đầu *
                  </label>
                  <input
                    id="ny-start"
                    type="date"
                    required
                    value={editingYear.startDate}
                    onChange={(e) =>
                      setEditingYear({ ...editingYear, startDate: e.target.value })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="ny-end" className="block text-xs font-medium text-slate-700 mb-1">
                    Ngày kết thúc *
                  </label>
                  <input
                    id="ny-end"
                    type="date"
                    required
                    value={editingYear.endDate}
                    onChange={(e) =>
                      setEditingYear({ ...editingYear, endDate: e.target.value })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="ny-status" className="block text-xs font-medium text-slate-700 mb-1">
                    Trạng thái
                  </label>
                  <select
                    id="ny-status"
                    value={editingYear.status}
                    onChange={(e) =>
                      setEditingYear({
                        ...editingYear,
                        status: e.target.value as AcademicYearStatus,
                      })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="active">Đang hoạt động</option>
                    <option value="ended">Đã kết thúc</option>
                    <option value="locked">Đã khóa dữ liệu</option>
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="ny-notes" className="block text-xs font-medium text-slate-700 mb-1">
                  Ghi chú
                </label>
                <textarea
                  id="ny-notes"
                  rows={2}
                  value={editingYear.notes}
                  onChange={(e) => setEditingYear({ ...editingYear, notes: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  disabled={!canSetDefaultYear}
                  checked={editingYear.isDefault}
                  onChange={(e) =>
                    setEditingYear({ ...editingYear, isDefault: e.target.checked })
                  }
                />
                Đặt làm năm học mặc định khi mở hệ thống
              </label>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingYear(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  disabled={savingYear}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
                >
                  {savingYear ? 'Đang lưu...' : isNewYear ? 'Tạo năm học' : 'Lưu thay đổi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Inspect Campaigns in Academic Year */}
      {inspectYear && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="inspect-year-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-xl w-full p-6 space-y-4">
            <h3 id="inspect-year-title" className="text-base font-semibold text-[#1E293B]">
              Các kỳ lấy ý kiến thuộc năm học {inspectYear.name} ({inspectYear.code})
            </h3>
            {(() => {
              const list = campaigns.filter((c) => c.academicYearId === inspectYear.id);
              if (list.length === 0) {
                return (
                  <p className="text-sm text-slate-500">
                    Chưa có kỳ lấy ý kiến nào thuộc năm học này.
                  </p>
                );
              }
              return (
                <div className="max-h-64 overflow-y-auto border border-slate-200 rounded divide-y divide-slate-100 text-xs">
                  {list.map((c, idx) => (
                    <div key={c.id} className="p-3 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold text-[#1E293B]">
                          {idx + 1}. {c.name}
                        </div>
                        <div className="text-slate-500 mt-0.5">
                          {c.code} · {c.targetAudience} · {c.startDate} → {c.endDate}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  onSelectAcademicYear(inspectYear.id);
                  setInspectYear(null);
                  onNavigateToCampaigns();
                }}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
              >
                Mở trong Quản lý kỳ lấy ý kiến
              </button>
              <button
                type="button"
                onClick={() => setInspectYear(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Delete Academic Year (with Guard against dependent campaigns) */}
      {deleteYearModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="del-year-title"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" />
              <div>
                <h3 id="del-year-title" className="text-base font-semibold text-[#DC2626]">
                  {deleteYearModal.blockedReason
                    ? 'Không thể xóa năm học'
                    : 'Xác nhận xóa năm học'}
                </h3>
                {deleteYearModal.blockedReason ? (
                  <div className="text-xs text-slate-600 mt-1.5 space-y-2">
                    <p>{deleteYearModal.blockedReason}</p>
                    <ul className="list-disc pl-4 space-y-1 text-slate-700">
                      {deleteYearModal.dependentCampaigns.slice(0, 5).map((c) => (
                        <li key={c.id}>
                          <strong>{c.code}</strong>: {c.name}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-sm text-slate-600 mt-1">
                    Bạn có chắc chắn muốn xóa năm học{' '}
                    <strong>{deleteYearModal.year.name}</strong> ({deleteYearModal.year.code})?
                  </p>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteYearModal(null)}
                className="px-4 py-2 text-sm text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Đóng
              </button>
              {!deleteYearModal.blockedReason && (
                <button
                  type="button"
                  onClick={() => void confirmDeleteYear()}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#DC2626] rounded-md hover:bg-red-700"
                >
                  Xác nhận xóa
                </button>
              )}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
