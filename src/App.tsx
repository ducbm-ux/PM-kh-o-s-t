import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  BarChart3,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Database,
  FolderKanban,
  Info,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MailCheck,
  Menu,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  UserCog,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ChangePasswordModal, LoginView } from './components/LoginView';
import { DashboardView } from './components/views/DashboardView';
import { CampaignsView } from './components/views/CampaignsView';
import { RecipientsView } from './components/views/RecipientsView';
import { ComposeSendView } from './components/views/ComposeSendView';
import { EmailTrackingView } from './components/views/EmailTrackingView';
import { ReconciliationView } from './components/views/ReconciliationView';
import { ReportsView } from './components/views/ReportsView';
import { SettingsView } from './components/views/SettingsView';
import { UserManagementView } from './components/views/admin/UserManagementView';
import { ServerDatabaseConfigView } from './components/views/admin/ServerDatabaseConfigView';
import { WorkerMonitoringView } from './components/views/admin/WorkerMonitoringView';
import { BackupRestoreView } from './components/views/admin/BackupRestoreView';
import {
  apiClient,
  apiRequest,
  setUnauthorizedHandler,
} from './lib/apiClient';
import type {
  AcademicYear,
  ActiveMenuKey,
  Campaign,
  EmailProviderType,
  EmailTemplateConfig,
  PublicSenderAccount,
  ReconciliationRecord,
  Recipient,
  ResponseStatus,
  SendLog,
  SystemConfig,
  UserProfile,
} from './types/survey';
import {
  canDeleteAcademicYear,
  filterCampaignsByAcademicYear,
  resolveDefaultAcademicYearId,
} from './utils/academicYears';
import { DEFAULT_SYSTEM_CONFIG } from './utils/seedData';
import {
  canAccessMenu,
  canDeleteAcademicYearByRole,
  canDeleteCampaign,
  canEditCampaign,
  canEditRecipients,
  canManageAcademicYears,
  canManageSenderEmailAccount,
  canManageSystemAndFirebaseConfig,
  canSetDefaultAcademicYear,
  hasAnyAdminPermission,
  isAdminSubMenu,
  isSettingsSubMenu,
  resolveAdminMenuOpen,
  resolveSettingsMenuOpen,
  type UserRoleContext,
} from './utils/permissions';

interface ToastState {
  id: number;
  type: 'success' | 'error' | 'info';
  message: string;
}

const MAIN_MENU_ITEMS: { key: ActiveMenuKey; label: string; icon: typeof LayoutDashboard }[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { key: 'compose_send', label: 'Soạn thảo và gửi email', icon: Send },
  { key: 'email_tracking', label: 'Theo dõi tình trạng email', icon: MailCheck },
  { key: 'reconciliation', label: 'Đối chiếu dữ liệu phản hồi', icon: ClipboardCheck },
  { key: 'reports', label: 'Báo cáo thống kê', icon: BarChart3 },
];

const SETTINGS_SUBMENU_ITEMS: { key: ActiveMenuKey; label: string; icon: typeof LayoutDashboard }[] = [
  { key: 'academic_years', label: 'Quản lý năm học', icon: CalendarRange },
  { key: 'campaigns', label: 'Quản lý kỳ lấy ý kiến', icon: FolderKanban },
  { key: 'recipients', label: 'Danh sách người nhận', icon: Users },
  { key: 'settings', label: 'Cấu hình hệ thống', icon: SlidersHorizontal },
];

const ADMIN_SUBMENU_ITEMS: { key: ActiveMenuKey; label: string; icon: typeof LayoutDashboard }[] = [
  { key: 'admin_users', label: 'Quản lý tài khoản & Phân quyền', icon: UserCog },
  { key: 'admin_server_db', label: 'Cấu hình Server & Database', icon: Database },
  { key: 'admin_worker', label: 'Giám sát hệ thống & Worker', icon: Activity },
  { key: 'admin_backup', label: 'Sao lưu & Phục hồi', icon: Archive },
];

function MainApp() {
  const [activeMenu, setActiveMenu] = useState<ActiveMenuKey>('dashboard');
  const [settingsMenuOpen, setSettingsMenuOpen] = useState<boolean>(() =>
    isSettingsSubMenu('dashboard')
  );
  const [adminMenuOpen, setAdminMenuOpen] = useState<boolean>(() =>
    isAdminSubMenu('dashboard')
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // On-Premise Auth state
  const [authChecking, setAuthChecking] = useState(true);
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [showChangePasswordModal, setShowChangePasswordModal] = useState(false);

  // Workspace state (Single Source of Truth from Internal DB)
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [academicYears, setAcademicYears] = useState<AcademicYear[]>([]);
  const [selectedAcademicYearId, setSelectedAcademicYearId] = useState<string>('');
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('');
  const [recipientsByCampaign, setRecipientsByCampaign] = useState<
    Record<string, Recipient[]>
  >({});
  const [sendLogsByCampaign, setSendLogsByCampaign] = useState<Record<string, SendLog[]>>(
    {}
  );
  const [reconciliationsByCampaign, setReconciliationsByCampaign] = useState<
    Record<string, ReconciliationRecord[]>
  >({});
  const [systemConfig, setSystemConfig] = useState<SystemConfig>(DEFAULT_SYSTEM_CONFIG);
  const [senderAccounts, setSenderAccounts] = useState<PublicSenderAccount[]>([]);
  const [emailRedirectUri, setEmailRedirectUri] = useState<string>('');
  const [emailEnvDefaults, setEmailEnvDefaults] = useState({
    microsoftTenantId: 'common',
    hasMicrosoftClientId: false,
    hasMicrosoftClientSecret: false,
  });

  const [toast, setToast] = useState<ToastState | null>(null);

  const notify = useCallback((type: ToastState['type'], message: string) => {
    const id = Date.now();
    setToast({ id, type, message });
    setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
    }, 6500);
  }, []);

  useEffect(() => {
    setSettingsMenuOpen((prev) => resolveSettingsMenuOpen(prev, activeMenu));
    setAdminMenuOpen((prev) => resolveAdminMenuOpen(prev, activeMenu));
  }, [activeMenu]);

  const roleCtx: UserRoleContext = useMemo(
    () => ({
      isAuthenticated: Boolean(currentUser && !currentUser.mustChangePassword),
      role: currentUser?.role ?? 'staff',
      uid: currentUser?.uid ?? '',
      department: currentUser?.department,
      dataScope: currentUser?.dataScope,
      permissions: currentUser?.permissions,
    }),
    [currentUser]
  );

  // Keep active menu valid for the current user's permissions
  const visibleMainItems = useMemo(
    () => MAIN_MENU_ITEMS.filter((item) => canAccessMenu(roleCtx, item.key)),
    [roleCtx]
  );
  const visibleSettingsItems = useMemo(
    () => SETTINGS_SUBMENU_ITEMS.filter((item) => canAccessMenu(roleCtx, item.key)),
    [roleCtx]
  );
  const visibleAdminItems = useMemo(
    () => ADMIN_SUBMENU_ITEMS.filter((item) => canAccessMenu(roleCtx, item.key)),
    [roleCtx]
  );

  useEffect(() => {
    if (!currentUser || currentUser.mustChangePassword) return;
    if (!canAccessMenu(roleCtx, activeMenu)) {
      const firstAllowed =
        visibleMainItems[0]?.key ??
        visibleSettingsItems[0]?.key ??
        visibleAdminItems[0]?.key ??
        'dashboard';
      setActiveMenu(firstAllowed);
    }
  }, [
    currentUser,
    roleCtx,
    activeMenu,
    visibleMainItems,
    visibleSettingsItems,
    visibleAdminItems,
  ]);

  // Register global 401 unauthorized handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCurrentUser(null);
      notify('info', 'Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.');
    });
    return () => setUnauthorizedHandler(null);
  }, [notify]);

  // Check bootstrap status and existing HttpOnly cookie session on mount without triggering 401 console errors
  useEffect(() => {
    let active = true;
    const initAuth = async () => {
      setAuthChecking(true);
      try {
        const bootRes = await apiClient.getBootstrapStatus();
        if (!active) return;
        setNeedsBootstrap(bootRes.needsBootstrap);
        setCurrentUser(bootRes.authenticated ? bootRes.user : null);
      } catch {
        if (active) setCurrentUser(null);
      } finally {
        if (active) setAuthChecking(false);
      }
    };
    void initAuth();
    return () => {
      active = false;
    };
  }, []);

  // Show OAuth callback status message if present in URL
  useEffect(() => {
    if (!currentUser) return;
    const params = new URLSearchParams(window.location.search);
    const oauthSuccess = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    if (oauthSuccess || oauthError) {
      if (oauthSuccess) {
        notify('success', oauthSuccess);
        setActiveMenu('settings');
      } else if (oauthError) {
        notify('error', oauthError);
        setActiveMenu('settings');
      }
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [currentUser, notify]);

  const refreshSenderAccounts = useCallback(async () => {
    try {
      const data = await apiClient.listEmailAccounts();
      setSenderAccounts(data.accounts);
      setEmailRedirectUri(data.redirectUri);
      setEmailEnvDefaults(data.envDefaults);
    } catch {
      // User may not have settings:system or transient error; ignore cleanly
    }
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    if (!currentUser || currentUser.mustChangePassword) return;
    setDataLoading(true);
    setDataError(null);
    try {
      const [yearsRes, campaignsRes, sysCfgRes, emailAccRes] = await Promise.all([
        apiClient.listAcademicYears(),
        apiClient.listCampaigns(),
        apiClient.getSystemConfig(),
        apiClient.listEmailAccounts().catch(() => null),
      ]);

      setAcademicYears(yearsRes.academicYears);
      setSelectedAcademicYearId((prev) => {
        if (prev && yearsRes.academicYears.some((y) => y.id === prev)) return prev;
        return resolveDefaultAcademicYearId(yearsRes.academicYears);
      });

      setCampaigns(campaignsRes.campaigns);
      setRecipientsByCampaign(campaignsRes.recipientsByCampaign);
      setSystemConfig(sysCfgRes.systemConfig);
      if (emailAccRes) {
        setSenderAccounts(emailAccRes.accounts);
        setEmailRedirectUri(emailAccRes.redirectUri);
        setEmailEnvDefaults(emailAccRes.envDefaults);
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Không thể tải dữ liệu từ máy chủ nội bộ.';
      setDataError(msg);
      notify('error', msg);
    } finally {
      setDataLoading(false);
    }
  }, [currentUser, notify]);

  useEffect(() => {
    if (currentUser && !currentUser.mustChangePassword) {
      void loadWorkspaceData();
    } else {
      setAcademicYears([]);
      setCampaigns([]);
      setRecipientsByCampaign({});
      setSendLogsByCampaign({});
      setReconciliationsByCampaign({});
      setSenderAccounts([]);
    }
  }, [currentUser, loadWorkspaceData]);

  const campaignsInYear = useMemo(
    () => filterCampaignsByAcademicYear(campaigns, selectedAcademicYearId),
    [campaigns, selectedAcademicYearId]
  );

  useEffect(() => {
    if (campaignsInYear.length === 0) {
      if (selectedCampaignId !== '') setSelectedCampaignId('');
      return;
    }
    if (!campaignsInYear.some((c) => c.id === selectedCampaignId)) {
      setSelectedCampaignId(campaignsInYear[0].id);
    }
  }, [campaignsInYear, selectedCampaignId]);

  const loadCampaignSubcollections = useCallback(async (campaignId: string) => {
    if (!campaignId) return;
    try {
      const sub = await apiClient.getCampaignSubcollections(campaignId);
      setRecipientsByCampaign((prev) => ({ ...prev, [campaignId]: sub.recipients }));
      setSendLogsByCampaign((prev) => ({ ...prev, [campaignId]: sub.sendLogs }));
      setReconciliationsByCampaign((prev) => ({
        ...prev,
        [campaignId]: sub.reconciliations,
      }));
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Không tải được chi tiết kỳ lấy ý kiến.'
      );
    }
  }, [notify]);

  useEffect(() => {
    if (currentUser && !currentUser.mustChangePassword && selectedCampaignId) {
      void loadCampaignSubcollections(selectedCampaignId);
    }
  }, [currentUser, selectedCampaignId, loadCampaignSubcollections]);

  const reloadCurrentCampaignData = useCallback(async () => {
    if (selectedCampaignId) {
      await loadCampaignSubcollections(selectedCampaignId);
    }
    await refreshSenderAccounts();
  }, [selectedCampaignId, loadCampaignSubcollections, refreshSenderAccounts]);

  const selectedAcademicYear = useMemo(
    () => academicYears.find((y) => y.id === selectedAcademicYearId) ?? null,
    [academicYears, selectedAcademicYearId]
  );

  const selectedCampaign = useMemo(
    () => campaignsInYear.find((c) => c.id === selectedCampaignId) ?? null,
    [campaignsInYear, selectedCampaignId]
  );

  const activeRecipients = recipientsByCampaign[selectedCampaignId] ?? [];
  const activeSendLogs = sendLogsByCampaign[selectedCampaignId] ?? [];
  const activeReconciliations = reconciliationsByCampaign[selectedCampaignId] ?? [];
  const isAuthenticated = Boolean(currentUser && !currentUser.mustChangePassword);
  const currentOwnerUid = currentUser?.uid ?? '';
  const currentUserRole = currentUser?.role ?? 'staff';

  const handleAuthenticated = (user: UserProfile) => {
    setNeedsBootstrap(false);
    setCurrentUser(user);
    if (!user.mustChangePassword) {
      notify('success', `Xin chào ${user.displayName} (${user.roleName}).`);
    }
  };

  const handleLogout = async () => {
    await apiClient.logout();
    setCurrentUser(null);
    setShowChangePasswordModal(false);
    setActiveMenu('dashboard');
    notify('info', 'Đã đăng xuất khỏi hệ thống.');
  };

  const handleSelectCampaign = (campaignId: string) => {
    const target = campaigns.find((c) => c.id === campaignId);
    if (target && target.academicYearId && target.academicYearId !== selectedAcademicYearId) {
      setSelectedAcademicYearId(target.academicYearId);
    }
    setSelectedCampaignId(campaignId);
  };

  // Academic Year CRUD Handlers
  const handleSaveAcademicYear = async (year: AcademicYear, isNew: boolean) => {
    if (!canManageAcademicYears(roleCtx)) {
      const msg = 'Bạn không có quyền quản lý năm học.';
      notify('error', msg);
      throw new Error(msg);
    }
    try {
      const res = await apiClient.saveAcademicYear(year);
      if (year.isDefault) {
        const defRes = await apiClient.setDefaultAcademicYear(year.id);
        setAcademicYears(defRes.academicYears);
      } else {
        setAcademicYears(res.academicYears);
      }
      if (isNew) {
        setSelectedAcademicYearId(year.id);
      }
      notify(
        'success',
        isNew ? `Đã tạo năm học ${year.name}.` : `Đã cập nhật năm học ${year.name}.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi lưu năm học.';
      notify('error', msg);
      throw new Error(msg);
    }
  };

  const handleSetDefaultAcademicYear = async (yearId: string) => {
    if (!canSetDefaultAcademicYear(roleCtx)) {
      notify('error', 'Bạn không có quyền thay đổi năm học mặc định.');
      return;
    }
    try {
      const res = await apiClient.setDefaultAcademicYear(yearId);
      setAcademicYears(res.academicYears);
      setSelectedAcademicYearId(yearId);
      const yr = res.academicYears.find((y) => y.id === yearId);
      notify('success', `Đã đặt năm học ${yr?.name ?? ''} làm mặc định.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không đặt được năm học mặc định.');
    }
  };

  const handleDeleteAcademicYear = async (yearId: string) => {
    if (!canDeleteAcademicYearByRole(roleCtx)) {
      notify('error', 'Bạn không có quyền xóa năm học.');
      return;
    }
    const check = canDeleteAcademicYear(yearId, campaigns);
    if (!check.allowed) {
      notify('error', check.reason || 'Không thể xóa năm học đang có kỳ lấy ý kiến.');
      return;
    }
    try {
      const res = await apiClient.deleteAcademicYear(yearId);
      setAcademicYears(res.academicYears);
      if (selectedAcademicYearId === yearId) {
        setSelectedAcademicYearId(resolveDefaultAcademicYearId(res.academicYears));
      }
      notify('success', 'Đã xóa năm học.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không thể xóa năm học.');
    }
  };

  // Campaign & Recipient Handlers
  const handleSaveCampaign = async (campaign: Campaign, isNew: boolean) => {
    const existingCampaign = campaigns.find((c) => c.id === campaign.id);
    if (!isNew && existingCampaign && !canEditCampaign(roleCtx, existingCampaign)) {
      const msg = 'Bạn không có quyền chỉnh sửa kỳ lấy ý kiến này.';
      notify('error', msg);
      throw new Error(msg);
    }
    const sanitizedCampaign: Campaign = canManageSenderEmailAccount(roleCtx)
      ? campaign
      : {
          ...campaign,
          senderProvider: isNew ? undefined : existingCampaign?.senderProvider,
          senderAccountId: isNew ? '' : existingCampaign?.senderAccountId ?? '',
          senderAccountEmail: isNew ? '' : existingCampaign?.senderAccountEmail ?? '',
        };
    try {
      const res = await apiClient.saveCampaign(sanitizedCampaign);
      setCampaigns((prev) =>
        isNew
          ? [res.campaign, ...prev]
          : prev.map((c) => (c.id === res.campaign.id ? res.campaign : c))
      );
      if (isNew) {
        setRecipientsByCampaign((prev) => ({
          ...prev,
          [res.campaign.id]: prev[res.campaign.id] ?? [],
        }));
      }
      if (res.campaign.academicYearId) {
        setSelectedAcademicYearId(res.campaign.academicYearId);
      }
      setSelectedCampaignId(res.campaign.id);
      notify(
        'success',
        isNew
          ? `Đã tạo kỳ lấy ý kiến ${res.campaign.code}.`
          : `Đã cập nhật kỳ ${res.campaign.code}.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không lưu được kỳ lấy ý kiến.';
      notify('error', msg);
      throw new Error(msg);
    }
  };

  const handleDeleteCampaign = async (campaignId: string) => {
    const target = campaigns.find((c) => c.id === campaignId);
    if (target && !canDeleteCampaign(roleCtx, target)) {
      notify('error', 'Chỉ Quản trị viên hoặc chủ sở hữu kỳ ở trạng thái Nháp mới được xóa.');
      return;
    }
    try {
      await apiClient.deleteCampaign(campaignId);
      const nextCampaigns = campaigns.filter((c) => c.id !== campaignId);
      setCampaigns(nextCampaigns);
      setRecipientsByCampaign((prev) => {
        const next = { ...prev };
        delete next[campaignId];
        return next;
      });
      if (selectedCampaignId === campaignId) {
        const nextInYear = filterCampaignsByAcademicYear(nextCampaigns, selectedAcademicYearId);
        setSelectedCampaignId(nextInYear[0]?.id ?? '');
      }
      notify('success', 'Đã xóa kỳ lấy ý kiến.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không xóa được kỳ lấy ý kiến.');
    }
  };

  const handleAddRecipients = async (items: Recipient[]) => {
    if (!selectedCampaign) return;
    if (!canEditRecipients(roleCtx, selectedCampaign)) {
      notify('error', 'Bạn không có quyền chỉnh sửa danh sách người nhận của kỳ này.');
      return;
    }
    try {
      const res = await apiClient.upsertRecipientsBatch(selectedCampaign.id, items);
      setRecipientsByCampaign((prev) => ({
        ...prev,
        [selectedCampaign.id]: res.recipients,
      }));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không thể lưu danh sách người nhận.');
    }
  };

  const handleUpdateRecipient = async (recipient: Recipient) => {
    if (!selectedCampaign) return;
    if (!canEditRecipients(roleCtx, selectedCampaign)) {
      notify('error', 'Bạn không có quyền cập nhật người nhận của kỳ này.');
      return;
    }
    try {
      const res = await apiClient.upsertRecipientsBatch(selectedCampaign.id, [recipient]);
      setRecipientsByCampaign((prev) => ({
        ...prev,
        [selectedCampaign.id]: res.recipients,
      }));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không thể cập nhật người nhận.');
    }
  };

  const handleDeleteRecipient = async (recipientId: string) => {
    if (!selectedCampaign) return;
    if (!canEditRecipients(roleCtx, selectedCampaign)) {
      notify('error', 'Bạn không có quyền xóa người nhận của kỳ này.');
      return;
    }
    try {
      await apiClient.deleteRecipient(selectedCampaign.id, recipientId);
      setRecipientsByCampaign((prev) => ({
        ...prev,
        [selectedCampaign.id]: (prev[selectedCampaign.id] ?? []).filter(
          (r) => r.id !== recipientId
        ),
      }));
      notify('success', 'Đã xóa người nhận khỏi danh sách.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không thể xóa người nhận.');
    }
  };

  const handleSaveCampaignTemplate = async (
    round: 1 | 2,
    template: EmailTemplateConfig
  ) => {
    if (!selectedCampaign) return;
    const updated: Campaign = {
      ...selectedCampaign,
      templateRound1: round === 1 ? template : selectedCampaign.templateRound1,
      templateRound2: round === 2 ? template : selectedCampaign.templateRound2,
      updatedAt: new Date().toISOString(),
    };
    await handleSaveCampaign(updated, false);
  };

  const handleUpdateCampaignSender = async (
    senderProvider: EmailProviderType,
    senderAccountId: string,
    senderAccountEmail: string
  ) => {
    if (!selectedCampaign) return;
    if (!canManageSenderEmailAccount(roleCtx)) {
      notify('error', 'Bạn không có quyền thay đổi tài khoản gửi email của kỳ lấy ý kiến.');
      return;
    }
    const updated: Campaign = {
      ...selectedCampaign,
      senderProvider,
      senderAccountId,
      senderAccountEmail,
      updatedAt: new Date().toISOString(),
    };
    await handleSaveCampaign(updated, false);
  };

  const handleSyncTrackingEvents = async () => {
    if (!selectedCampaign) return;
    try {
      const data = await apiRequest<{
        events: { recipientId: string; openedAt?: string; openCount: number }[];
      }>(`/api/track/campaign/${encodeURIComponent(selectedCampaign.id)}`);

      const openedMap = new Map<string, string>();
      for (const ev of data.events) {
        if (ev.openCount > 0 && ev.openedAt) {
          openedMap.set(ev.recipientId, ev.openedAt);
        }
      }
      const changed: Recipient[] = [];
      for (const r of activeRecipients) {
        const openedAt = openedMap.get(r.id);
        if (openedAt && r.openStatus !== 'opened') {
          changed.push({
            ...r,
            openStatus: 'opened',
            openedAt,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      if (changed.length > 0) {
        const res = await apiClient.upsertRecipientsBatch(selectedCampaign.id, changed);
        setRecipientsByCampaign((prev) => ({
          ...prev,
          [selectedCampaign.id]: res.recipients,
        }));
        notify('success', `Đã cập nhật ${changed.length} lượt mở email mới.`);
      } else {
        await loadCampaignSubcollections(selectedCampaign.id);
        notify('info', 'Không có lượt mở email mới nào thêm từ máy chủ.');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Lỗi đồng bộ lượt mở email.');
    }
  };

  const handleApplyReconciliation = async (
    updatedRecipients: Recipient[],
    record: ReconciliationRecord
  ) => {
    if (!selectedCampaign) return;
    try {
      const [recBatchRes, reconRes] = await Promise.all([
        apiClient.upsertRecipientsBatch(selectedCampaign.id, updatedRecipients),
        apiClient.addReconciliation(selectedCampaign.id, record),
      ]);
      setRecipientsByCampaign((prev) => ({
        ...prev,
        [selectedCampaign.id]: recBatchRes.recipients,
      }));
      setReconciliationsByCampaign((prev) => ({
        ...prev,
        [selectedCampaign.id]: reconRes.reconciliations,
      }));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Lỗi lưu kết quả đối chiếu.');
    }
  };

  const handleManualResponseChange = async (
    recipient: Recipient,
    newStatus: ResponseStatus
  ) => {
    if (!selectedCampaign) return;
    const wasReminded =
      recipient.reminderStatus === 'sent' ||
      recipient.reminderStatus === 'not_responded_after' ||
      recipient.reminderStatus === 'responded_after';

    const updated: Recipient = {
      ...recipient,
      responseStatus: newStatus,
      manualVerified: true,
      respondedAt:
        newStatus === 'responded'
          ? recipient.respondedAt || new Date().toISOString()
          : undefined,
      reminderStatus:
        newStatus === 'responded' && wasReminded
          ? 'responded_after'
          : newStatus === 'not_responded' && wasReminded
          ? 'not_responded_after'
          : recipient.reminderStatus,
      updatedAt: new Date().toISOString(),
    };
    await handleUpdateRecipient(updated);
    notify(
      'success',
      `Đã xác nhận trạng thái của ${recipient.fullName}: ${
        newStatus === 'responded' ? 'Đã phản hồi' : 'Chưa phản hồi'
      }.`
    );
  };

  const handleSaveSystemConfig = async (cfg: SystemConfig) => {
    if (!canManageSystemAndFirebaseConfig(roleCtx)) {
      const msg = 'Bạn không có quyền thay đổi cấu hình hệ thống.';
      notify('error', msg);
      throw new Error(msg);
    }
    try {
      const res = await apiClient.saveSystemConfig(cfg);
      setSystemConfig(res.systemConfig);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi lưu cấu hình hệ thống.';
      notify('error', msg);
      throw new Error(msg);
    }
  };

  // Loading auth gate
  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-6">
        <div className="bg-white border border-slate-200 rounded-xl px-8 py-6 text-center space-y-2 shadow-sm">
          <div className="w-8 h-8 rounded-full border-2 border-[#2563EB] border-t-transparent animate-spin mx-auto" />
          <div className="text-sm font-semibold text-[#1E293B]">
            Đang kết nối máy chủ nội bộ...
          </div>
          <div className="text-xs text-slate-500">
            Kiểm tra phiên làm việc và cấu hình cơ sở dữ liệu
          </div>
        </div>
      </div>
    );
  }

  // Mandatory Login / First-Run Bootstrap Gate
  if (!currentUser) {
    return (
      <LoginView
        needsBootstrap={needsBootstrap}
        organizationName={systemConfig.organizationName}
        departmentName={systemConfig.departmentName}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  // Mandatory Forced Change Password Gate
  if (currentUser.mustChangePassword) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-4">
        <ChangePasswordModal
          forced={true}
          onSuccess={(updatedUser) => {
            setCurrentUser(updatedUser);
            notify('success', 'Đã đổi mật khẩu thành công.');
          }}
          onClose={() => void handleLogout()}
        />
      </div>
    );
  }

  const hasActiveSettingsChild = isSettingsSubMenu(activeMenu);
  const hasActiveAdminChild = isAdminSubMenu(activeMenu);
  const showAdminSection = hasAnyAdminPermission(roleCtx) && visibleAdminItems.length > 0;

  const currentMenuLabel =
    MAIN_MENU_ITEMS.find((m) => m.key === activeMenu)?.label ??
    SETTINGS_SUBMENU_ITEMS.find((m) => m.key === activeMenu)?.label ??
    ADMIN_SUBMENU_ITEMS.find((m) => m.key === activeMenu)?.label ??
    'Dashboard';

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#1E293B] flex">
      {/* Mobile Drawer Overlay */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/40 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Left Sidebar Navigation */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-white border-r border-slate-200 flex flex-col transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {systemConfig.logoDataUrl ? (
              <img
                src={systemConfig.logoDataUrl}
                alt="Logo"
                className="h-8 w-8 object-contain shrink-0"
              />
            ) : (
              <div className="h-8 w-8 rounded bg-[#2563EB] text-white flex items-center justify-center font-bold text-xs shrink-0">
                ĐBCL
              </div>
            )}
            <div className="min-w-0">
              <div className="text-sm font-bold text-[#1E293B] truncate">
                Khảo Sát Phản Hồi
              </div>
              <div className="text-[11px] text-slate-500 truncate">
                {systemConfig.departmentName}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Đóng menu"
            className="lg:hidden p-1.5 text-slate-500 hover:text-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav aria-label="Menu chính" className="flex-1 p-3 space-y-1 overflow-y-auto">
          {visibleMainItems.map((item) => {
            const Icon = item.icon;
            const active = activeMenu === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setActiveMenu(item.key);
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-md transition-colors text-left whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-[#2563EB]'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-[#1E293B]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}

          {/* Expandable Settings Parent Menu */}
          {visibleSettingsItems.length > 0 && (
            <div className="pt-1">
              <button
                type="button"
                aria-expanded={settingsMenuOpen}
                aria-controls="sidebar-settings-submenu"
                onClick={() => setSettingsMenuOpen((prev) => !prev)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-md transition-colors text-left whitespace-nowrap ${
                  hasActiveSettingsChild
                    ? 'bg-slate-100 text-[#1E293B]'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-[#1E293B]'
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Settings
                    className={`w-4 h-4 shrink-0 ${
                      hasActiveSettingsChild ? 'text-[#2563EB]' : ''
                    }`}
                  />
                  <span className="truncate">Cài đặt</span>
                </span>
                {settingsMenuOpen ? (
                  <ChevronDown className="w-4 h-4 shrink-0 text-slate-400" />
                ) : (
                  <ChevronRight className="w-4 h-4 shrink-0 text-slate-400" />
                )}
              </button>

              {settingsMenuOpen && (
                <div
                  id="sidebar-settings-submenu"
                  className="mt-1 ml-3 pl-3 border-l border-slate-200 space-y-0.5"
                >
                  {visibleSettingsItems.map((sub) => {
                    const SubIcon = sub.icon;
                    const subActive = activeMenu === sub.key;
                    return (
                      <button
                        key={sub.key}
                        type="button"
                        onClick={() => {
                          setActiveMenu(sub.key);
                          setMobileNavOpen(false);
                        }}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-[13px] font-medium rounded-md transition-colors text-left whitespace-nowrap ${
                          subActive
                            ? 'bg-blue-50 text-[#2563EB]'
                            : 'text-slate-600 hover:bg-slate-50 hover:text-[#1E293B]'
                        }`}
                      >
                        <SubIcon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{sub.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Expandable System Admin Parent Menu */}
          {showAdminSection && (
            <div className="pt-1">
              <button
                type="button"
                aria-expanded={adminMenuOpen}
                aria-controls="sidebar-admin-submenu"
                onClick={() => setAdminMenuOpen((prev) => !prev)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-md transition-colors text-left whitespace-nowrap ${
                  hasActiveAdminChild
                    ? 'bg-slate-100 text-[#1E293B]'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-[#1E293B]'
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <ShieldCheck
                    className={`w-4 h-4 shrink-0 ${
                      hasActiveAdminChild ? 'text-[#2563EB]' : ''
                    }`}
                  />
                  <span className="truncate">Quản trị hệ thống</span>
                </span>
                {adminMenuOpen ? (
                  <ChevronDown className="w-4 h-4 shrink-0 text-slate-400" />
                ) : (
                  <ChevronRight className="w-4 h-4 shrink-0 text-slate-400" />
                )}
              </button>

              {adminMenuOpen && (
                <div
                  id="sidebar-admin-submenu"
                  className="mt-1 ml-3 pl-3 border-l border-slate-200 space-y-0.5"
                >
                  {visibleAdminItems.map((sub) => {
                    const SubIcon = sub.icon;
                    const subActive = activeMenu === sub.key;
                    return (
                      <button
                        key={sub.key}
                        type="button"
                        onClick={() => {
                          setActiveMenu(sub.key);
                          setMobileNavOpen(false);
                        }}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-[13px] font-medium rounded-md transition-colors text-left whitespace-nowrap ${
                          subActive
                            ? 'bg-blue-50 text-[#2563EB]'
                            : 'text-slate-600 hover:bg-slate-50 hover:text-[#1E293B]'
                        }`}
                      >
                        <SubIcon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{sub.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1">
          <div className="font-medium text-slate-700 truncate">
            {systemConfig.organizationName}
          </div>
          <div className="text-[#0D9488] font-medium">Máy chủ nội bộ (On-Premise)</div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Header Bar */}
        <header className="h-16 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-3 shrink-0 sticky top-0 z-30">
          {/* Zone 1: Menu button + Page Title */}
          <div className="flex items-center gap-2.5 min-w-0 max-w-[230px] xl:max-w-[270px]">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Mở menu điều hướng"
              className="lg:hidden p-2 text-slate-600 hover:bg-slate-100 rounded-md shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1
              title={currentMenuLabel}
              className="text-base font-semibold text-[#1E293B] truncate"
            >
              {currentMenuLabel}
            </h1>
          </div>

          {/* Zone 2: Active Academic Year + Campaign Switcher */}
          <div className="hidden md:flex items-center gap-2 min-w-0">
            <label
              htmlFor="header-year-switcher"
              className="text-xs text-slate-500 whitespace-nowrap"
            >
              Năm học:
            </label>
            <select
              id="header-year-switcher"
              value={selectedAcademicYearId}
              onChange={(e) => setSelectedAcademicYearId(e.target.value)}
              className="px-2 py-1.5 text-xs font-medium bg-slate-50 border border-slate-300 rounded-md text-[#1E293B] max-w-[130px]"
            >
              {academicYears.length === 0 && <option value="">Chưa có năm học</option>}
              {academicYears.map((y) => (
                <option key={y.id} value={y.id}>
                  {y.name}{y.isDefault ? ' ★' : ''}
                </option>
              ))}
            </select>

            <label
              htmlFor="header-campaign-switcher"
              className="text-xs text-slate-500 whitespace-nowrap ml-1"
            >
              Kỳ:
            </label>
            <select
              id="header-campaign-switcher"
              value={selectedCampaignId}
              onChange={(e) => setSelectedCampaignId(e.target.value)}
              className="px-2 py-1.5 text-xs font-medium bg-slate-50 border border-slate-300 rounded-md text-[#1E293B] max-w-[180px] xl:max-w-[210px] truncate"
            >
              {campaignsInYear.length === 0 && (
                <option value="">Chưa có kỳ trong năm học</option>
              )}
              {campaignsInYear.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} · {c.name}
                </option>
              ))}
            </select>
          </div>

          {/* Zone 3: Authenticated User Actions */}
          <div className="flex items-center gap-2 shrink-0">
            <div className="hidden xl:block text-right max-w-[175px]">
              <div
                title={currentUser.displayName}
                className="text-xs font-semibold text-[#1E293B] truncate"
              >
                {currentUser.displayName}
              </div>
              <div
                title={`${currentUser.roleName} · ${currentUser.username}`}
                className="text-[11px] text-slate-500 truncate"
              >
                {currentUser.roleName} · {currentUser.username}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowChangePasswordModal(true)}
              aria-label="Đổi mật khẩu"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">Đổi mật khẩu</span>
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Đăng xuất"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              Đăng xuất
            </button>
          </div>
        </header>

        {/* Voluntary Change Password Modal */}
        {showChangePasswordModal && (
          <ChangePasswordModal
            forced={false}
            onSuccess={(updatedUser) => {
              setCurrentUser(updatedUser);
              setShowChangePasswordModal(false);
              notify('success', 'Đã cập nhật mật khẩu đăng nhập.');
            }}
            onClose={() => setShowChangePasswordModal(false)}
          />
        )}

        {/* Toast Banner */}
        {toast && (
          <div className="fixed bottom-5 right-5 z-50 max-w-md">
            <div
              role="status"
              className={`px-4 py-3 rounded-lg border shadow-md flex items-start gap-2.5 text-sm bg-white ${
                toast.type === 'success'
                  ? 'border-teal-300 text-[#0D9488]'
                  : toast.type === 'error'
                  ? 'border-red-300 text-[#DC2626]'
                  : 'border-blue-300 text-[#2563EB]'
              }`}
            >
              {toast.type === 'success' && <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />}
              {toast.type === 'error' && <XCircle className="w-4 h-4 shrink-0 mt-0.5" />}
              {toast.type === 'info' && <Info className="w-4 h-4 shrink-0 mt-0.5" />}
              <span className="text-[#1E293B] text-xs leading-relaxed break-words">
                {toast.message}
              </span>
            </div>
          </div>
        )}

        {/* Active View Content */}
        <main className="flex-1 p-4 lg:p-6 max-w-[1440px] w-full mx-auto">
          {/* Mobile Academic Year & Campaign Switchers */}
          <div className="md:hidden mb-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="mobile-year-switcher"
                className="block text-xs font-medium text-slate-600 mb-1"
              >
                Năm học đang làm việc
              </label>
              <select
                id="mobile-year-switcher"
                value={selectedAcademicYearId}
                onChange={(e) => setSelectedAcademicYearId(e.target.value)}
                className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-md text-[#1E293B]"
              >
                {academicYears.length === 0 && <option value="">Chưa có năm học</option>}
                {academicYears.map((y) => (
                  <option key={y.id} value={y.id}>
                    Năm học {y.name}{y.isDefault ? ' (Mặc định)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="mobile-campaign-switcher"
                className="block text-xs font-medium text-slate-600 mb-1"
              >
                Kỳ lấy ý kiến đang chọn
              </label>
              <select
                id="mobile-campaign-switcher"
                value={selectedCampaignId}
                onChange={(e) => setSelectedCampaignId(e.target.value)}
                className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-md text-[#1E293B]"
              >
                {campaignsInYear.length === 0 && (
                  <option value="">Chưa có kỳ trong năm học</option>
                )}
                {campaignsInYear.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} · {c.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {dataError && (
            <div className="mb-5 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-xs text-[#DC2626] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{dataError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadWorkspaceData()}
                className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-red-200 rounded text-xs font-medium hover:bg-red-50 shrink-0"
              >
                <RefreshCw className="w-3 h-3" />
                Thử lại
              </button>
            </div>
          )}

          {dataLoading && campaigns.length === 0 && (
            <div className="mb-5 px-4 py-3 bg-white border border-slate-200 rounded-lg text-xs text-slate-600">
              Đang tải dữ liệu từ cơ sở dữ liệu nội bộ...
            </div>
          )}

          {activeMenu === 'dashboard' && (
            <DashboardView
              campaigns={campaignsInYear}
              selectedAcademicYear={selectedAcademicYear}
              selectedCampaign={selectedCampaign}
              onSelectCampaign={setSelectedCampaignId}
              recipients={activeRecipients}
              recipientsByCampaign={recipientsByCampaign}
            />
          )}

          {activeMenu === 'campaigns' && (
            <CampaignsView
              campaigns={campaigns}
              academicYears={academicYears}
              selectedAcademicYearId={selectedAcademicYearId}
              selectedCampaignId={selectedCampaignId}
              recipientsByCampaign={recipientsByCampaign}
              senderAccounts={senderAccounts}
              ownerUid={currentOwnerUid}
              currentUserRole={currentUserRole}
              userPermissions={currentUser.permissions}
              userDepartment={currentUser.department}
              userDataScope={currentUser.dataScope}
              isAuthenticated={isAuthenticated}
              onSelectCampaign={handleSelectCampaign}
              onSaveCampaign={handleSaveCampaign}
              onDeleteCampaign={handleDeleteCampaign}
              onNavigateTab={(menu) => setActiveMenu(menu)}
            />
          )}

          {activeMenu === 'recipients' && (
            <RecipientsView
              campaign={selectedCampaign}
              recipients={activeRecipients}
              ownerUid={currentOwnerUid}
              canModify={canEditRecipients(roleCtx, selectedCampaign)}
              onAddRecipients={handleAddRecipients}
              onUpdateRecipient={handleUpdateRecipient}
              onDeleteRecipient={handleDeleteRecipient}
              onNotify={notify}
            />
          )}

          {activeMenu === 'compose_send' && (
            <ComposeSendView
              campaign={selectedCampaign}
              recipients={activeRecipients}
              systemConfig={systemConfig}
              isAuthenticated={isAuthenticated}
              currentUserRole={currentUserRole}
              userPermissions={currentUser.permissions}
              userEmail={currentUser.email}
              gmailAccessToken={null}
              senderAccounts={senderAccounts}
              onSaveCampaignTemplates={handleSaveCampaignTemplate}
              onUpdateCampaignSender={handleUpdateCampaignSender}
              onRefreshSenderAccounts={refreshSenderAccounts}
              onReloadCampaignData={reloadCurrentCampaignData}
              onNavigateToSettings={() => setActiveMenu('settings')}
              onNavigateToTracking={() => setActiveMenu('email_tracking')}
              onNotify={notify}
            />
          )}

          {activeMenu === 'email_tracking' && (
            <EmailTrackingView
              campaign={selectedCampaign}
              recipients={activeRecipients}
              sendLogs={activeSendLogs}
              onSyncTrackingEvents={handleSyncTrackingEvents}
              onReloadCampaignData={reloadCurrentCampaignData}
              onNotify={notify}
            />
          )}

          {activeMenu === 'reconciliation' && (
            <ReconciliationView
              campaign={selectedCampaign}
              recipients={activeRecipients}
              reconciliations={activeReconciliations}
              ownerUid={currentOwnerUid}
              actorEmail={currentUser.email}
              onApplyReconciliation={handleApplyReconciliation}
              onManualStatusChange={handleManualResponseChange}
              onNotify={notify}
            />
          )}

          {activeMenu === 'reports' && (
            <ReportsView
              campaigns={campaignsInYear}
              selectedAcademicYear={selectedAcademicYear}
              campaign={selectedCampaign}
              recipients={activeRecipients}
              recipientsByCampaign={recipientsByCampaign}
              systemConfig={systemConfig}
              onNotify={notify}
            />
          )}

          {(activeMenu === 'academic_years' || activeMenu === 'settings') && (
            <SettingsView
              viewMode={activeMenu === 'academic_years' ? 'academic_years' : 'system_config'}
              systemConfig={systemConfig}
              academicYears={academicYears}
              selectedAcademicYearId={selectedAcademicYearId}
              campaigns={campaigns}
              currentUserRole={currentUserRole}
              userPermissions={currentUser.permissions}
              isAuthenticated={isAuthenticated}
              ownerUid={currentOwnerUid}
              onSelectAcademicYear={setSelectedAcademicYearId}
              onSaveAcademicYear={handleSaveAcademicYear}
              onSetDefaultAcademicYear={handleSetDefaultAcademicYear}
              onDeleteAcademicYear={handleDeleteAcademicYear}
              onNavigateToCampaigns={() => setActiveMenu('campaigns')}
              onNavigateAdminMenu={(menu) => setActiveMenu(menu)}
              onSaveSystemConfig={handleSaveSystemConfig}
              senderAccounts={senderAccounts}
              emailRedirectUri={emailRedirectUri}
              emailEnvDefaults={emailEnvDefaults}
              userEmail={currentUser.email}
              gmailConnected={false}
              gmailAccessToken={null}
              onRefreshSenderAccounts={refreshSenderAccounts}
              onNotify={notify}
            />
          )}

          {activeMenu === 'admin_users' && (
            <UserManagementView
              currentUser={currentUser}
              campaigns={campaigns}
              onNotify={notify}
            />
          )}

          {activeMenu === 'admin_server_db' && (
            <ServerDatabaseConfigView onNotify={notify} />
          )}

          {activeMenu === 'admin_worker' && (
            <WorkerMonitoringView onNotify={notify} />
          )}

          {activeMenu === 'admin_backup' && (
            <BackupRestoreView
              onDataRestored={loadWorkspaceData}
              onNotify={notify}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MainApp />
    </ErrorBoundary>
  );
}
