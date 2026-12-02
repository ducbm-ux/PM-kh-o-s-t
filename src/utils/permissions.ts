import type {
  ActiveMenuKey,
  Campaign,
  DataScope,
  PermissionKey,
  RoleDefinition,
  UserRole,
} from '../types/survey';

export const SETTINGS_SUBMENU_KEYS: readonly ActiveMenuKey[] = [
  'academic_years',
  'campaigns',
  'recipients',
  'settings',
];

export const ADMIN_SUBMENU_KEYS: readonly ActiveMenuKey[] = [
  'admin_users',
  'admin_server_db',
  'admin_worker',
  'admin_backup',
];

export function isSettingsSubMenu(menu: ActiveMenuKey): boolean {
  return SETTINGS_SUBMENU_KEYS.includes(menu);
}

export function isAdminSubMenu(menu: ActiveMenuKey): boolean {
  return ADMIN_SUBMENU_KEYS.includes(menu);
}

export function resolveSettingsMenuOpen(
  currentOpen: boolean,
  activeMenu: ActiveMenuKey
): boolean {
  if (isSettingsSubMenu(activeMenu)) {
    return true;
  }
  return currentOpen;
}

export function resolveAdminMenuOpen(
  currentOpen: boolean,
  activeMenu: ActiveMenuKey
): boolean {
  if (isAdminSubMenu(activeMenu)) {
    return true;
  }
  return currentOpen;
}

export interface PermissionMeta {
  key: PermissionKey;
  label: string;
  group: 'Gửi email lấy ý kiến phản hồi' | 'Cài đặt' | 'Quản trị hệ thống';
}

export const ALL_PERMISSIONS: PermissionMeta[] = [
  { key: 'email:view', label: 'Xem Dashboard và tổng quan đợt khảo sát', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:recipients', label: 'Nhập và quản lý danh sách người nhận', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:compose', label: 'Soạn thảo mẫu email và xem trước', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:send', label: 'Khởi tạo và điều khiển gửi email hàng loạt', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:track', label: 'Theo dõi trạng thái gửi và mở email', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:reconcile', label: 'Đối chiếu dữ liệu phản hồi từ Excel', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:remind', label: 'Lọc chưa phản hồi và gửi email nhắc lần 2', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'email:reports', label: 'Xem và xuất báo cáo thống kê', group: 'Gửi email lấy ý kiến phản hồi' },
  { key: 'settings:years', label: 'Quản lý năm học và kỳ mặc định', group: 'Cài đặt' },
  { key: 'settings:campaigns', label: 'Tạo, sửa và quản lý kỳ lấy ý kiến', group: 'Cài đặt' },
  { key: 'settings:recipients', label: 'Quản lý danh sách người nhận trong Cài đặt', group: 'Cài đặt' },
  { key: 'settings:system', label: 'Cấu hình tài khoản gửi email và thiết lập chung', group: 'Cài đặt' },
  { key: 'admin:users', label: 'Quản lý tài khoản người dùng nội bộ', group: 'Quản trị hệ thống' },
  { key: 'admin:roles', label: 'Quản lý vai trò và phân quyền truy cập', group: 'Quản trị hệ thống' },
  { key: 'admin:server_db', label: 'Cấu hình Server, tên miền và Cơ sở dữ liệu', group: 'Quản trị hệ thống' },
  { key: 'admin:worker', label: 'Giám sát Background Worker và hàng đợi email', group: 'Quản trị hệ thống' },
  { key: 'admin:backup', label: 'Sao lưu và phục hồi cơ sở dữ liệu', group: 'Quản trị hệ thống' },
  { key: 'admin:audit', label: 'Xem nhật ký truy cập và thao tác hệ thống', group: 'Quản trị hệ thống' },
];

export const DEFAULT_ROLE_DEFINITIONS: RoleDefinition[] = [
  {
    id: 'role_admin',
    code: 'admin',
    name: 'Quản trị viên hệ thống (Admin)',
    description: 'Toàn quyền quản trị hệ thống, server/DB, worker, phân quyền, sao lưu và vận hành khảo sát.',
    defaultScope: 'all',
    permissions: ALL_PERMISSIONS.map((p) => p.key),
    isSystem: true,
  },
  {
    id: 'role_manager',
    code: 'manager',
    name: 'Quản lý Đảm bảo chất lượng',
    description: 'Quản lý kỳ lấy ý kiến, danh sách người nhận, soạn/gửi email, đối chiếu và báo cáo.',
    defaultScope: 'department',
    permissions: [
      'email:view',
      'email:recipients',
      'email:compose',
      'email:send',
      'email:track',
      'email:reconcile',
      'email:remind',
      'email:reports',
      'settings:campaigns',
      'settings:recipients',
    ],
    isSystem: true,
  },
  {
    id: 'role_staff',
    code: 'staff',
    name: 'Chuyên viên thực hiện khảo sát',
    description: 'Thực hiện các đợt khảo sát được phân công hoặc tự tạo trong phạm vi dữ liệu được cấp.',
    defaultScope: 'own',
    permissions: [
      'email:view',
      'email:recipients',
      'email:compose',
      'email:send',
      'email:track',
      'email:reconcile',
      'email:remind',
      'email:reports',
    ],
    isSystem: true,
  },
];

export interface UserRoleContext {
  isAuthenticated: boolean;
  role: UserRole;
  uid: string;
  department?: string;
  dataScope?: DataScope;
  permissions?: readonly PermissionKey[];
}

export function isAdminContext(ctx: UserRoleContext): boolean {
  return ctx.isAuthenticated && ctx.role === 'admin';
}

export function hasPermission(ctx: UserRoleContext, permission: PermissionKey): boolean {
  if (!ctx.isAuthenticated) return false;
  if (ctx.role === 'admin') return true;
  if (Array.isArray(ctx.permissions)) {
    return ctx.permissions.includes(permission);
  }
  return false;
}

export function hasAnyAdminPermission(ctx: UserRoleContext): boolean {
  return (
    hasPermission(ctx, 'admin:users') ||
    hasPermission(ctx, 'admin:roles') ||
    hasPermission(ctx, 'admin:server_db') ||
    hasPermission(ctx, 'admin:worker') ||
    hasPermission(ctx, 'admin:backup') ||
    hasPermission(ctx, 'admin:audit')
  );
}

export function canAccessMenu(ctx: UserRoleContext, menu: ActiveMenuKey): boolean {
  if (!ctx.isAuthenticated) return false;
  if (ctx.role === 'admin') return true;
  switch (menu) {
    case 'dashboard':
      return hasPermission(ctx, 'email:view');
    case 'compose_send':
      return (
        hasPermission(ctx, 'email:compose') ||
        hasPermission(ctx, 'email:send') ||
        hasPermission(ctx, 'email:remind')
      );
    case 'email_tracking':
      return hasPermission(ctx, 'email:track') || hasPermission(ctx, 'email:send');
    case 'reconciliation':
      return hasPermission(ctx, 'email:reconcile');
    case 'reports':
      return hasPermission(ctx, 'email:reports');
    case 'academic_years':
      return hasPermission(ctx, 'settings:years');
    case 'campaigns':
      return hasPermission(ctx, 'settings:campaigns');
    case 'recipients':
      return hasPermission(ctx, 'settings:recipients') || hasPermission(ctx, 'email:recipients');
    case 'settings':
      return hasPermission(ctx, 'settings:system');
    case 'admin_users':
      return hasPermission(ctx, 'admin:users') || hasPermission(ctx, 'admin:roles');
    case 'admin_server_db':
      return hasPermission(ctx, 'admin:server_db');
    case 'admin_worker':
      return hasPermission(ctx, 'admin:worker');
    case 'admin_backup':
      return hasPermission(ctx, 'admin:backup');
  }
}

export function canManageAcademicYears(ctx: UserRoleContext): boolean {
  return isAdminContext(ctx) || hasPermission(ctx, 'settings:years');
}

export function canSetDefaultAcademicYear(ctx: UserRoleContext): boolean {
  return isAdminContext(ctx) || hasPermission(ctx, 'settings:years');
}

export function canDeleteAcademicYearByRole(ctx: UserRoleContext): boolean {
  return isAdminContext(ctx) || hasPermission(ctx, 'settings:years');
}

export function canManageSystemAndFirebaseConfig(ctx: UserRoleContext): boolean {
  return isAdminContext(ctx) || hasPermission(ctx, 'settings:system');
}

export function canManageSenderEmailAccount(ctx: UserRoleContext): boolean {
  return isAdminContext(ctx) || hasPermission(ctx, 'settings:system');
}

export function isCampaignAuthorized(
  ctx: UserRoleContext,
  campaign: Pick<Campaign, 'ownerId' | 'collaboratorUids' | 'department'> | null | undefined
): boolean {
  if (!ctx.isAuthenticated || !campaign) return false;
  if (isAdminContext(ctx) || ctx.dataScope === 'all') return true;
  if (
    ctx.dataScope === 'department' &&
    ctx.department &&
    campaign.department &&
    ctx.department.trim().toLowerCase() === campaign.department.trim().toLowerCase()
  ) {
    return true;
  }
  return (
    campaign.ownerId === ctx.uid ||
    (Array.isArray(campaign.collaboratorUids) &&
      campaign.collaboratorUids.includes(ctx.uid))
  );
}

export function canEditCampaign(
  ctx: UserRoleContext,
  campaign: Pick<Campaign, 'ownerId' | 'collaboratorUids' | 'status' | 'department'> | null | undefined
): boolean {
  if (!ctx.isAuthenticated || !campaign) return false;
  if (isAdminContext(ctx)) return true;
  if (ctx.permissions && !ctx.permissions.includes('settings:campaigns') && !ctx.permissions.includes('email:compose')) {
    return false;
  }
  return isCampaignAuthorized(ctx, campaign) && campaign.status !== 'completed';
}

export function canDeleteCampaign(
  ctx: UserRoleContext,
  campaign: Pick<Campaign, 'ownerId' | 'status'> | null | undefined
): boolean {
  if (!ctx.isAuthenticated || !campaign) return false;
  if (isAdminContext(ctx)) return true;
  return campaign.ownerId === ctx.uid && campaign.status === 'draft';
}

export function canEditRecipients(
  ctx: UserRoleContext,
  campaign: Pick<Campaign, 'ownerId' | 'collaboratorUids' | 'status' | 'department'> | null | undefined
): boolean {
  if (!ctx.isAuthenticated || !campaign) return false;
  if (isAdminContext(ctx)) return true;
  if (ctx.permissions && !ctx.permissions.includes('email:recipients') && !ctx.permissions.includes('settings:recipients')) {
    return false;
  }
  return isCampaignAuthorized(ctx, campaign) && campaign.status !== 'completed';
}
