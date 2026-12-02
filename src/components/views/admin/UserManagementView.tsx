import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Edit3,
  History,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Unlock,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { apiClient } from '../../../lib/apiClient';
import type {
  AuditLog,
  Campaign,
  DataScope,
  PermissionKey,
  RoleDefinition,
  UserProfile,
} from '../../../types/survey';
import { ALL_PERMISSIONS } from '../../../utils/permissions';

interface UserManagementViewProps {
  currentUser: UserProfile;
  campaigns: Campaign[];
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

type AdminTab = 'users' | 'roles' | 'audit';

const DATA_SCOPE_LABEL: Record<DataScope, string> = {
  all: 'Toàn hệ thống',
  department: 'Theo đơn vị / khoa',
  own: 'Chỉ đợt được giao / tự tạo',
};

export function UserManagementView({
  currentUser,
  campaigns,
  onNotify,
}: UserManagementViewProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>('users');
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Create user modal state
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newDept, setNewDept] = useState('');
  const [newRoleId, setNewRoleId] = useState('role_staff');
  const [newDataScope, setNewDataScope] = useState<DataScope>('own');
  const [newPassword, setNewPassword] = useState('');
  const [newMustChangePassword, setNewMustChangePassword] = useState(true);
  const [newUseCustomPerms, setNewUseCustomPerms] = useState(false);
  const [newCustomPerms, setNewCustomPerms] = useState<PermissionKey[]>([]);
  const [newAssignedCampaignIds, setNewAssignedCampaignIds] = useState<string[]>([]);

  // Edit user modal state
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editDept, setEditDept] = useState('');
  const [editRoleId, setEditRoleId] = useState('role_staff');
  const [editDataScope, setEditDataScope] = useState<DataScope>('own');
  const [editUseCustomPerms, setEditUseCustomPerms] = useState(false);
  const [editCustomPerms, setEditCustomPerms] = useState<PermissionKey[]>([]);
  const [editAssignedCampaignIds, setEditAssignedCampaignIds] = useState<string[]>([]);

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<UserProfile | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetMustChange, setResetMustChange] = useState(true);

  // Role editor state
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [roleCode, setRoleCode] = useState('');
  const [roleName, setRoleName] = useState('');
  const [roleDesc, setRoleDesc] = useState('');
  const [roleScope, setRoleScope] = useState<DataScope>('department');
  const [rolePerms, setRolePerms] = useState<PermissionKey[]>([]);

  const [submitting, setSubmitting] = useState(false);

  const canManageUsers =
    currentUser.role === 'admin' || currentUser.permissions.includes('admin:users');
  const canManageRoles =
    currentUser.role === 'admin' || currentUser.permissions.includes('admin:roles');
  const canViewAudit =
    currentUser.role === 'admin' || currentUser.permissions.includes('admin:audit');

  const loadData = async () => {
    setLoading(true);
    try {
      const promises: Promise<void>[] = [];
      if (canManageUsers) {
        promises.push(
          apiClient.listUsersAndRoles().then((res) => {
            setUsers(res.users);
            setRoles(res.roles);
          })
        );
      }
      if (canViewAudit) {
        promises.push(
          apiClient.listAuditLogs(150).then((res) => {
            setAuditLogs(res.logs);
          })
        );
      }
      await Promise.all(promises);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không tải được dữ liệu quản trị tài khoản.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.username.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.department.toLowerCase().includes(q) ||
        u.roleName.toLowerCase().includes(q)
    );
  }, [users, search]);

  const permissionGroups = useMemo(() => {
    const groups: {
      title: string;
      items: typeof ALL_PERMISSIONS;
    }[] = [
      {
        title: 'Gửi email lấy ý kiến phản hồi',
        items: ALL_PERMISSIONS.filter((p) => p.group === 'Gửi email lấy ý kiến phản hồi'),
      },
      {
        title: 'Cài đặt',
        items: ALL_PERMISSIONS.filter((p) => p.group === 'Cài đặt'),
      },
      {
        title: 'Quản trị hệ thống',
        items: ALL_PERMISSIONS.filter((p) => p.group === 'Quản trị hệ thống'),
      },
    ];
    return groups;
  }, []);

  const openCreateModal = () => {
    const defaultRole = roles.find((r) => r.id === 'role_staff') || roles[0];
    setNewUsername('');
    setNewFullName('');
    setNewEmail('');
    setNewDept('');
    setNewRoleId(defaultRole?.id || 'role_staff');
    setNewDataScope(defaultRole?.defaultScope || 'own');
    setNewPassword('');
    setNewMustChangePassword(true);
    setNewUseCustomPerms(false);
    setNewCustomPerms(defaultRole?.permissions || []);
    setNewAssignedCampaignIds([]);
    setShowCreateUser(true);
  };

  const openEditModal = (u: UserProfile) => {
    const matchedRole = roles.find((r) => r.id === u.roleId);
    const hasCustom =
      matchedRole &&
      JSON.stringify([...u.permissions].sort()) !==
        JSON.stringify([...matchedRole.permissions].sort());
    setEditingUser(u);
    setEditFullName(u.displayName);
    setEditEmail(u.email);
    setEditDept(u.department || '');
    setEditRoleId(u.roleId);
    setEditDataScope(u.dataScope);
    setEditUseCustomPerms(Boolean(hasCustom));
    setEditCustomPerms([...u.permissions]);
    setEditAssignedCampaignIds(u.assignedCampaignIds || []);
  };

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await apiClient.createUser({
        username: newUsername.trim(),
        fullName: newFullName.trim(),
        email: newEmail.trim(),
        department: newDept.trim(),
        roleId: newRoleId,
        dataScope: newDataScope,
        customPermissions: newUseCustomPerms ? newCustomPerms : null,
        assignedCampaignIds: newAssignedCampaignIds,
        password: newPassword,
        mustChangePassword: newMustChangePassword,
      });
      setShowCreateUser(false);
      onNotify('success', `Đã tạo tài khoản ${newUsername.trim()}.`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể tạo tài khoản.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setSubmitting(true);
    try {
      await apiClient.updateUser(editingUser.uid, {
        fullName: editFullName.trim(),
        email: editEmail.trim(),
        department: editDept.trim(),
        roleId: editRoleId,
        dataScope: editDataScope,
        customPermissions: editUseCustomPerms ? editCustomPerms : null,
        assignedCampaignIds: editAssignedCampaignIds,
      });
      setEditingUser(null);
      onNotify('success', `Đã cập nhật phân quyền tài khoản ${editingUser.username}.`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi cập nhật tài khoản.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setSubmitting(true);
    try {
      await apiClient.resetUserPassword(resetTarget.uid, resetPassword, resetMustChange);
      setResetTarget(null);
      setResetPassword('');
      onNotify('success', `Đã đặt lại mật khẩu cho ${resetTarget.username}.`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể đặt lại mật khẩu.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleLock = async (u: UserProfile) => {
    try {
      const res = await apiClient.toggleUserLock(u.uid);
      onNotify(
        'success',
        res.user.status === 'locked'
          ? `Đã khóa tài khoản ${u.username}.`
          : `Đã mở khóa tài khoản ${u.username}.`
      );
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể thay đổi trạng thái khóa.');
    }
  };

  const selectRoleForEdit = (role: RoleDefinition | null) => {
    if (role) {
      setEditingRoleId(role.id);
      setRoleCode(role.code);
      setRoleName(role.name);
      setRoleDesc(role.description);
      setRoleScope(role.defaultScope);
      setRolePerms([...role.permissions]);
    } else {
      setEditingRoleId('new');
      setRoleCode('');
      setRoleName('');
      setRoleDesc('');
      setRoleScope('department');
      setRolePerms(['email:view']);
    }
  };

  const handleSaveRole = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await apiClient.upsertRole({
        id: editingRoleId && editingRoleId !== 'new' ? editingRoleId : undefined,
        code: roleCode.trim().toLowerCase(),
        name: roleName.trim(),
        description: roleDesc.trim(),
        defaultScope: roleScope,
        permissions: rolePerms,
      });
      setRoles(res.roles);
      setEditingRoleId(null);
      onNotify('success', `Đã lưu vai trò "${res.role.name}".`);
      await loadData();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể lưu vai trò.');
    } finally {
      setSubmitting(false);
    }
  };

  const togglePerm = (
    list: PermissionKey[],
    setter: (next: PermissionKey[]) => void,
    key: PermissionKey
  ) => {
    setter(list.includes(key) ? list.filter((p) => p !== key) : [...list, key]);
  };

  return (
    <div className="space-y-6">
      {/* Header & Tabs */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1E293B]">
            Quản lý tài khoản & Phân quyền truy cập (RBAC)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Quản lý tài khoản đăng nhập nội bộ, nhóm vai trò và ma trận phân quyền chi tiết đến từng chức năng và phạm vi dữ liệu.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          {canManageUsers && (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Tạo tài khoản mới
            </button>
          )}
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex items-center gap-1 border-b border-slate-200">
        {canManageUsers && (
          <button
            type="button"
            onClick={() => setActiveTab('users')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors ${
              activeTab === 'users'
                ? 'border-[#2563EB] text-[#2563EB]'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Tài khoản người dùng ({users.length})
          </button>
        )}
        {canManageRoles && (
          <button
            type="button"
            onClick={() => setActiveTab('roles')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors ${
              activeTab === 'roles'
                ? 'border-[#2563EB] text-[#2563EB]'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <Shield className="w-3.5 h-3.5" />
            Vai trò & Ma trận quyền ({roles.length})
          </button>
        )}
        {canViewAudit && (
          <button
            type="button"
            onClick={() => setActiveTab('audit')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors ${
              activeTab === 'audit'
                ? 'border-[#2563EB] text-[#2563EB]'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            Nhật ký truy cập & thao tác ({auditLogs.length})
          </button>
        )}
      </div>

      {/* USERS TAB */}
      {activeTab === 'users' && canManageUsers && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm tên đăng nhập, họ tên, đơn vị..."
                className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div className="text-xs text-slate-500">
              Hiển thị <strong>{filteredUsers.length}</strong> / {users.length} tài khoản
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                  <th className="py-3 px-4">Tên đăng nhập</th>
                  <th className="py-3 px-4">Họ và tên / Email</th>
                  <th className="py-3 px-4">Đơn vị</th>
                  <th className="py-3 px-4">Vai trò & Phạm vi</th>
                  <th className="py-3 px-4">Trạng thái</th>
                  <th className="py-3 px-4">Đăng nhập gần nhất</th>
                  <th className="py-3 px-4 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredUsers.map((u) => (
                  <tr key={u.uid} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-semibold text-[#1E293B]">
                      {u.username}
                      {u.uid === currentUser.uid && (
                        <span className="ml-1.5 text-[11px] text-[#2563EB] font-normal">(Bạn)</span>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#1E293B]">{u.displayName}</div>
                      <div className="text-[11px] text-slate-500">{u.email}</div>
                    </td>
                    <td className="py-3 px-4 text-slate-600">{u.department || '—'}</td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#1E293B]">{u.roleName}</div>
                      <div className="text-[11px] text-slate-500">
                        {DATA_SCOPE_LABEL[u.dataScope]} · {u.permissions.length} quyền
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      {u.status === 'active' ? (
                        <span className="inline-flex items-center gap-1 text-[#0D9488] font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Hoạt động
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[#DC2626] font-medium">
                          <Lock className="w-3.5 h-3.5" />
                          Đã khóa
                        </span>
                      )}
                      {u.mustChangePassword && (
                        <div className="text-[11px] text-[#D97706]">Chờ đổi mật khẩu</div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-500">
                      {u.lastLoginAt
                        ? new Date(u.lastLoginAt).toLocaleString('vi-VN')
                        : 'Chưa đăng nhập'}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-1">
                      <button
                        type="button"
                        onClick={() => openEditModal(u)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#2563EB] border border-blue-200 rounded hover:bg-blue-50"
                      >
                        <Edit3 className="w-3 h-3" />
                        Phân quyền
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setResetTarget(u);
                          setResetPassword('');
                          setResetMustChange(true);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50"
                      >
                        <KeyRound className="w-3 h-3" />
                        Đặt MK
                      </button>
                      {u.uid !== currentUser.uid && (
                        <button
                          type="button"
                          onClick={() => void handleToggleLock(u)}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border rounded ${
                            u.status === 'active'
                              ? 'text-[#DC2626] border-red-200 hover:bg-red-50'
                              : 'text-[#0D9488] border-teal-200 hover:bg-teal-50'
                          }`}
                        >
                          {u.status === 'active' ? (
                            <>
                              <Lock className="w-3 h-3" />
                              Khóa
                            </>
                          ) : (
                            <>
                              <Unlock className="w-3 h-3" />
                              Mở khóa
                            </>
                          )}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {filteredUsers.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      Không có tài khoản nào phù hợp.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ROLES & MATRIX TAB */}
      {activeTab === 'roles' && canManageRoles && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[#1E293B]">Danh sách vai trò</h3>
              <button
                type="button"
                onClick={() => selectRoleForEdit(null)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
              >
                <Plus className="w-3.5 h-3.5" />
                Thêm vai trò
              </button>
            </div>
            <div className="space-y-2.5">
              {roles.map((r) => (
                <div
                  key={r.id}
                  className={`p-3 rounded-lg border transition-colors ${
                    editingRoleId === r.id
                      ? 'border-[#2563EB] bg-blue-50/40'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-[#1E293B]">{r.name}</div>
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Mã: <code>{r.code}</code> · Phạm vi: {DATA_SCOPE_LABEL[r.defaultScope]}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => selectRoleForEdit(r)}
                      className="text-xs font-medium text-[#2563EB] hover:underline shrink-0"
                    >
                      Chỉnh sửa quyền
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-600 mt-1.5">{r.description}</p>
                  <div className="mt-2 text-[11px] font-medium text-[#0D9488]">
                    {r.permissions.length} / {ALL_PERMISSIONS.length} quyền được cấp
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
            {!editingRoleId ? (
              <div className="py-16 text-center text-xs text-slate-500">
                Chọn một vai trò bên trái để cấu hình ma trận phân quyền chi tiết, hoặc nhấn <strong>Thêm vai trò</strong> để tạo nhóm quyền mới.
              </div>
            ) : (
              <form onSubmit={handleSaveRole} className="space-y-4">
                <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                  <h3 className="text-sm font-semibold text-[#1E293B]">
                    {editingRoleId === 'new' ? 'Tạo vai trò mới' : `Cấu hình quyền: ${roleName}`}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setEditingRoleId(null)}
                    className="text-xs text-slate-500 hover:text-slate-800"
                  >
                    Đóng
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Mã vai trò (code)
                    </label>
                    <input
                      type="text"
                      value={roleCode}
                      onChange={(e) => setRoleCode(e.target.value)}
                      required
                      disabled={editingRoleId === 'role_admin' || editingRoleId === 'role_manager' || editingRoleId === 'role_staff'}
                      className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md disabled:bg-slate-100"
                      placeholder="vd: qa_reviewer"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Phạm vi dữ liệu mặc định
                    </label>
                    <select
                      value={roleScope}
                      onChange={(e) => setRoleScope(e.target.value as DataScope)}
                      className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
                    >
                      <option value="all">Toàn hệ thống</option>
                      <option value="department">Theo đơn vị / khoa</option>
                      <option value="own">Chỉ đợt được giao / tự tạo</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tên vai trò hiển thị
                  </label>
                  <input
                    type="text"
                    value={roleName}
                    onChange={(e) => setRoleName(e.target.value)}
                    required
                    className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Mô tả</label>
                  <input
                    type="text"
                    value={roleDesc}
                    onChange={(e) => setRoleDesc(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md"
                  />
                </div>

                <div className="space-y-3 pt-1">
                  <div className="text-xs font-semibold text-[#1E293B]">
                    Ma trận quyền theo module ({rolePerms.length} quyền)
                  </div>
                  {permissionGroups.map((g) => (
                    <div key={g.title} className="border border-slate-200 rounded-md p-3">
                      <div className="text-xs font-semibold text-slate-700 mb-2">{g.title}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {g.items.map((p) => (
                          <label
                            key={p.key}
                            className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={rolePerms.includes(p.key)}
                              onChange={() => togglePerm(rolePerms, setRolePerms, p.key)}
                              className="mt-0.5 rounded border-slate-300"
                            />
                            <span>
                              <span className="block font-medium">{p.label}</span>
                              <span className="text-[10px] text-slate-400">{p.key}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setEditingRoleId(null)}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
                  >
                    {submitting ? 'Đang lưu...' : 'Lưu vai trò & quyền'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* AUDIT LOG TAB */}
      {activeTab === 'audit' && canViewAudit && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Nhật ký đăng nhập & thao tác hệ thống (150 bản ghi gần nhất)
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
                  <th className="py-2.5 px-4">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 whitespace-nowrap text-slate-500">
                      {new Date(log.createdAt).toLocaleString('vi-VN')}
                    </td>
                    <td className="py-2.5 px-4">
                      <span className="font-medium text-[#1E293B]">
                        {log.actorUsername || log.actorEmail || log.actorUid}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-[#2563EB]">
                      {log.action}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">
                      {log.targetType}: {log.targetId}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">{log.details}</td>
                    <td className="py-2.5 px-4 text-slate-400 font-mono text-[11px]">
                      {log.ipAddress || '—'}
                    </td>
                  </tr>
                ))}
                {auditLogs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      Chưa có nhật ký nào.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* CREATE USER MODAL */}
      {showCreateUser && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 mb-4">
              <h3 className="text-base font-semibold text-[#1E293B]">Tạo tài khoản nội bộ mới</h3>
              <button
                type="button"
                onClick={() => setShowCreateUser(false)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateUser} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tên đăng nhập *
                  </label>
                  <input
                    type="text"
                    required
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    placeholder="vd: ngoc.nt"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Họ và tên *
                  </label>
                  <input
                    type="text"
                    required
                    value={newFullName}
                    onChange={(e) => setNewFullName(e.target.value)}
                    placeholder="Nguyễn Thị Ngọc"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Email công vụ *
                  </label>
                  <input
                    type="email"
                    required
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="ngoc.nt@university.edu.vn"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Đơn vị / Khoa / Phòng
                  </label>
                  <input
                    type="text"
                    value={newDept}
                    onChange={(e) => setNewDept(e.target.value)}
                    placeholder="Phòng Đảm bảo chất lượng"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Vai trò *</label>
                  <select
                    value={newRoleId}
                    onChange={(e) => {
                      const rId = e.target.value;
                      setNewRoleId(rId);
                      const role = roles.find((r) => r.id === rId);
                      if (role) {
                        setNewDataScope(role.defaultScope);
                        if (!newUseCustomPerms) setNewCustomPerms(role.permissions);
                      }
                    }}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
                  >
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Phạm vi dữ liệu *
                  </label>
                  <select
                    value={newDataScope}
                    onChange={(e) => setNewDataScope(e.target.value as DataScope)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
                  >
                    <option value="all">Toàn hệ thống</option>
                    <option value="department">Theo đơn vị / khoa</option>
                    <option value="own">Chỉ đợt được giao / tự tạo</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Mật khẩu khởi tạo (tối thiểu 8 ký tự) *
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-700 pb-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newMustChangePassword}
                    onChange={(e) => setNewMustChangePassword(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên
                </label>
              </div>

              {campaigns.length > 0 && newDataScope === 'own' && (
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-xs font-medium text-slate-700 mb-2">
                    Phân công kỳ lấy ý kiến (tùy chọn)
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-32 overflow-y-auto">
                    {campaigns.map((c) => (
                      <label key={c.id} className="flex items-center gap-2 text-xs text-slate-700">
                        <input
                          type="checkbox"
                          checked={newAssignedCampaignIds.includes(c.id)}
                          onChange={() =>
                            setNewAssignedCampaignIds((prev) =>
                              prev.includes(c.id)
                                ? prev.filter((id) => id !== c.id)
                                : [...prev, c.id]
                            )
                          }
                        />
                        <span className="truncate">
                          {c.code} · {c.name}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="border border-slate-200 rounded-md p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newUseCustomPerms}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setNewUseCustomPerms(checked);
                      if (checked) {
                        const r = roles.find((item) => item.id === newRoleId);
                        setNewCustomPerms(r ? [...r.permissions] : []);
                      }
                    }}
                  />
                  Tùy chỉnh quyền chi tiết riêng cho tài khoản này (ghi đè vai trò)
                </label>
                {newUseCustomPerms && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-2 max-h-44 overflow-y-auto border-t border-slate-100">
                    {ALL_PERMISSIONS.map((p) => (
                      <label key={p.key} className="flex items-start gap-2 text-[11px] text-slate-700">
                        <input
                          type="checkbox"
                          checked={newCustomPerms.includes(p.key)}
                          onChange={() => togglePerm(newCustomPerms, setNewCustomPerms, p.key)}
                          className="mt-0.5"
                        />
                        <span>{p.label}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateUser(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
                >
                  {submitting ? 'Đang tạo...' : 'Tạo tài khoản'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* EDIT USER MODAL */}
      {editingUser && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 mb-4">
              <h3 className="text-base font-semibold text-[#1E293B]">
                Cập nhật tài khoản: {editingUser.username}
              </h3>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleUpdateUser} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Họ và tên</label>
                  <input
                    type="text"
                    required
                    value={editFullName}
                    onChange={(e) => setEditFullName(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Email</label>
                  <input
                    type="email"
                    required
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Đơn vị</label>
                  <input
                    type="text"
                    value={editDept}
                    onChange={(e) => setEditDept(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Vai trò</label>
                  <select
                    value={editRoleId}
                    onChange={(e) => {
                      const rId = e.target.value;
                      setEditRoleId(rId);
                      const role = roles.find((r) => r.id === rId);
                      if (role && !editUseCustomPerms) {
                        setEditCustomPerms([...role.permissions]);
                        setEditDataScope(role.defaultScope);
                      }
                    }}
                    disabled={editingUser.uid === currentUser.uid}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white disabled:bg-slate-100"
                  >
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Phạm vi</label>
                  <select
                    value={editDataScope}
                    onChange={(e) => setEditDataScope(e.target.value as DataScope)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
                  >
                    <option value="all">Toàn hệ thống</option>
                    <option value="department">Theo đơn vị / khoa</option>
                    <option value="own">Chỉ đợt được giao / tự tạo</option>
                  </select>
                </div>
              </div>

              {campaigns.length > 0 && (
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-xs font-medium text-slate-700 mb-2">
                    Kỳ lấy ý kiến được phân công trực tiếp
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-32 overflow-y-auto">
                    {campaigns.map((c) => (
                      <label key={c.id} className="flex items-center gap-2 text-xs text-slate-700">
                        <input
                          type="checkbox"
                          checked={editAssignedCampaignIds.includes(c.id)}
                          onChange={() =>
                            setEditAssignedCampaignIds((prev) =>
                              prev.includes(c.id)
                                ? prev.filter((id) => id !== c.id)
                                : [...prev, c.id]
                            )
                          }
                        />
                        <span className="truncate">
                          {c.code} · {c.name}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="border border-slate-200 rounded-md p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editUseCustomPerms}
                    onChange={(e) => setEditUseCustomPerms(e.target.checked)}
                  />
                  Tùy chỉnh danh sách quyền riêng cho tài khoản này
                </label>
                {editUseCustomPerms && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-2 max-h-48 overflow-y-auto border-t border-slate-100">
                    {ALL_PERMISSIONS.map((p) => (
                      <label key={p.key} className="flex items-start gap-2 text-[11px] text-slate-700">
                        <input
                          type="checkbox"
                          checked={editCustomPerms.includes(p.key)}
                          onChange={() => togglePerm(editCustomPerms, setEditCustomPerms, p.key)}
                          className="mt-0.5"
                        />
                        <span>{p.label}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
                >
                  {submitting ? 'Đang lưu...' : 'Lưu phân quyền'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* RESET PASSWORD MODAL */}
      {resetTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 mb-4">
              <h3 className="text-base font-semibold text-[#1E293B]">
                Đặt lại mật khẩu: {resetTarget.username}
              </h3>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleResetPassword} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mật khẩu mới (tối thiểu 8 ký tự)
                </label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={resetPassword}
                  onChange={(e) => setResetPassword(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={resetMustChange}
                  onChange={(e) => setResetMustChange(e.target.checked)}
                />
                Bắt buộc người dùng đổi mật khẩu sau khi đăng nhập lại
              </label>
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded p-2.5">
                Thao tác này sẽ thu hồi toàn bộ phiên đăng nhập đang hoạt động của tài khoản {resetTarget.username}.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60"
                >
                  {submitting ? 'Đang xử lý...' : 'Xác nhận đặt lại'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
