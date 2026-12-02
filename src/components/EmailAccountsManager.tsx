import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Edit3,
  ExternalLink,
  Gauge,
  KeyRound,
  Mail,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  Unplug,
} from 'lucide-react';
import type {
  EmailProviderType,
  PublicSenderAccount,
  SenderProviderFamily,
  SenderProviderSubtype,
} from '../types/survey';
import {
  DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS,
  OUTLOOK_LEAST_PRIVILEGE_SCOPES,
  formatEmailProviderLabel,
  getConnectionStatusMeta,
} from '../utils/emailProviders';
import { ADMIN_QUOTA_DISCLAIMER } from '../utils/orchestrator';
import { apiClient } from '../lib/apiClient';

interface EmailAccountsManagerProps {
  accounts: PublicSenderAccount[];
  redirectUri: string;
  envDefaults: {
    microsoftTenantId: string;
    hasMicrosoftClientId: boolean;
    hasMicrosoftClientSecret: boolean;
  };
  canEditAdminSettings: boolean;
  isAuthenticated: boolean;
  gmailConnected: boolean;
  userEmail: string;
  gmailAccessToken: string | null;
  onConnectGmail?: () => Promise<void>;
  onRefreshAccounts: () => Promise<void>;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

interface AccountFormState {
  id?: string;
  provider: SenderProviderFamily;
  providerSubtype: SenderProviderSubtype;
  authMode: EmailProviderType;
  displayName: string;
  email: string;
  isDefault: boolean;
  isActive: boolean;
  priorityOrder: number;
  maxPerCampaign: number;
  dailyLimit: number;
  emailsPerBatch: number;
  emailDelaySec: number;
  batchCooldownSec: number;
  accountSwitchDelaySec: number;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  hasClientSecret: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPassword: string;
  hasSmtpPassword: boolean;
}

const createEmptyForm = (
  provider: SenderProviderFamily,
  defaultTenantId = 'common',
  nextPriority = 1
): AccountFormState => ({
  provider,
  providerSubtype: provider === 'outlook' ? 'microsoft_365' : 'gmail',
  authMode: provider === 'outlook' ? 'outlook_graph' : 'smtp',
  displayName:
    provider === 'outlook'
      ? 'Phòng Đảm bảo chất lượng (Microsoft 365)'
      : 'Phòng Đảm bảo chất lượng (Gmail / SMTP)',
  email: '',
  isDefault: false,
  isActive: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.isActive,
  priorityOrder: nextPriority,
  maxPerCampaign: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.maxPerCampaign,
  dailyLimit: provider === 'outlook' ? 1000 : DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.dailyLimit,
  emailsPerBatch: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.emailsPerBatch,
  emailDelaySec: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.emailDelaySec,
  batchCooldownSec: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.batchCooldownSec,
  accountSwitchDelaySec: DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.accountSwitchDelaySec,
  tenantId: defaultTenantId || 'common',
  clientId: '',
  clientSecret: '',
  hasClientSecret: false,
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  smtpSecure: true,
  smtpUser: '',
  smtpPassword: '',
  hasSmtpPassword: false,
});

export function EmailAccountsManager({
  accounts,
  redirectUri,
  envDefaults,
  canEditAdminSettings,
  isAuthenticated,
  gmailConnected,
  userEmail,
  gmailAccessToken,
  onConnectGmail,
  onRefreshAccounts,
  onNotify,
}: EmailAccountsManagerProps) {
  const [selectedProviderTab, setSelectedProviderTab] = useState<SenderProviderFamily>('outlook');
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<AccountFormState>(() =>
    createEmptyForm('outlook', envDefaults.microsoftTenantId, accounts.length + 1)
  );
  const [saving, setSaving] = useState(false);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [confirmDeleteAcc, setConfirmDeleteAcc] = useState<PublicSenderAccount | null>(null);

  const effectiveRedirectUri =
    redirectUri ||
    (typeof window !== 'undefined'
      ? `${window.location.origin}/api/oauth/microsoft/callback`
      : '');

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      const isTrustedOrigin =
        origin === window.location.origin ||
        origin.includes('.run.app') ||
        origin.startsWith('http://localhost');
      if (!isTrustedOrigin) return;
      const data = event.data as {
        type?: string;
        ok?: boolean;
        accountId?: string;
        email?: string;
        error?: string;
        message?: string;
      } | null;
      if (!data || data.type !== 'MICROSOFT_OAUTH_RESULT') return;
      setBusyAccountId(null);
      void onRefreshAccounts();
      if (data.ok) {
        onNotify(
          'success',
          data.message || `Đã kết nối tài khoản Microsoft ${data.email || ''}.`
        );
      } else {
        onNotify(
          'error',
          data.error || 'Kết nối tài khoản Microsoft không thành công.'
        );
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onNotify, onRefreshAccounts]);

  const openNewAccountForm = (provider: SenderProviderFamily) => {
    setSelectedProviderTab(provider);
    setForm(createEmptyForm(provider, envDefaults.microsoftTenantId, accounts.length + 1));
    setFormOpen(true);
  };

  const openEditAccountForm = (acc: PublicSenderAccount) => {
    setSelectedProviderTab(acc.provider);
    setForm({
      id: acc.id,
      provider: acc.provider,
      providerSubtype:
        acc.providerSubtype || (acc.provider === 'outlook' ? 'outlook' : 'gmail'),
      authMode: acc.authMode,
      displayName: acc.displayName,
      email: acc.email,
      isDefault: acc.isDefault,
      isActive: acc.isActive ?? true,
      priorityOrder: acc.priorityOrder ?? 1,
      maxPerCampaign: acc.maxPerCampaign ?? 200,
      dailyLimit: acc.dailyLimit ?? 500,
      emailsPerBatch: acc.emailsPerBatch ?? 10,
      emailDelaySec: acc.emailDelaySec ?? 2,
      batchCooldownSec: acc.batchCooldownSec ?? 15,
      accountSwitchDelaySec: acc.accountSwitchDelaySec ?? 3,
      tenantId: acc.tenantId || envDefaults.microsoftTenantId || 'common',
      clientId: acc.clientId || '',
      clientSecret: '',
      hasClientSecret: Boolean(acc.hasClientSecret),
      smtpHost: acc.smtpHost || 'smtp.gmail.com',
      smtpPort: acc.smtpPort || 465,
      smtpSecure: acc.smtpSecure ?? true,
      smtpUser: acc.smtpUser || '',
      smtpPassword: '',
      hasSmtpPassword: Boolean(acc.hasSmtpPassword),
    });
    setFormOpen(true);
  };

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditAdminSettings) {
      onNotify('error', 'Bạn không có quyền thay đổi cấu hình tài khoản gửi email.');
      return;
    }

    setSaving(true);
    try {
      const res = await apiClient.saveEmailAccount({
        id: form.id,
        provider: form.provider,
        providerSubtype: form.providerSubtype,
        authMode: form.provider === 'outlook' ? 'outlook_graph' : form.authMode,
        displayName: form.displayName,
        email: form.email,
        isDefault: form.isDefault,
        isActive: form.isActive,
        priorityOrder: form.priorityOrder,
        maxPerCampaign: form.maxPerCampaign,
        dailyLimit: form.dailyLimit,
        emailsPerBatch: form.emailsPerBatch,
        emailDelaySec: form.emailDelaySec,
        batchCooldownSec: form.batchCooldownSec,
        accountSwitchDelaySec: form.accountSwitchDelaySec,
        tenantId: form.tenantId,
        clientId: form.clientId,
        clientSecret: form.clientSecret || undefined,
        smtpHost: form.smtpHost,
        smtpPort: form.smtpPort,
        smtpSecure: form.smtpSecure,
        smtpUser: form.smtpUser,
        smtpPassword: form.smtpPassword || undefined,
      });
      onNotify('success', res.message || 'Đã lưu tài khoản gửi email.');
      setFormOpen(false);
      await onRefreshAccounts();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Lỗi kết nối máy chủ khi lưu tài khoản.'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleConnectMicrosoft = async (accountId: string) => {
    if (!canEditAdminSettings) return;
    setBusyAccountId(accountId);
    try {
      const data = await apiClient.startMicrosoftOAuth(accountId);
      const width = 560;
      const height = 680;
      const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2);
      const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2);
      const popup = window.open(
        data.authUrl,
        'microsoft_oauth_connect',
        `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`
      );
      if (!popup) {
        setBusyAccountId(null);
        onNotify(
          'error',
          'Trình duyệt đã chặn cửa sổ bật lên (Popup). Vui lòng cho phép popup cho trang web này để đăng nhập Microsoft.'
        );
        return;
      }
      await onRefreshAccounts();
    } catch (err) {
      setBusyAccountId(null);
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Lỗi khi mở đăng nhập Microsoft.'
      );
    }
  };

  const handleTestAccount = async (acc: PublicSenderAccount) => {
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.testEmailAccount(acc.id, gmailAccessToken);
      await onRefreshAccounts();
      if (data.ok) {
        onNotify('success', data.message);
      } else {
        onNotify('error', data.message || 'Kiểm tra kết nối thất bại.');
      }
    } catch (err) {
      await onRefreshAccounts();
      onNotify('error', err instanceof Error ? err.message : 'Kiểm tra kết nối thất bại.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleToggleActive = async (acc: PublicSenderAccount) => {
    if (!canEditAdminSettings) return;
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.toggleEmailAccountActive(acc.id, !acc.isActive);
      onNotify('info', data.message);
      await onRefreshAccounts();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể thay đổi trạng thái sử dụng.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const handlePriorityChange = async (acc: PublicSenderAccount, nextOrder: number) => {
    if (!canEditAdminSettings || !Number.isInteger(nextOrder) || nextOrder < 1) return;
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.updateEmailAccountPriority(acc.id, nextOrder);
      onNotify('success', data.message);
      await onRefreshAccounts();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể cập nhật thứ tự ưu tiên.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleDisconnectAccount = async (acc: PublicSenderAccount) => {
    if (!canEditAdminSettings) return;
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.disconnectEmailAccount(acc.id);
      onNotify('info', data.message || 'Đã ngắt kết nối tài khoản.');
      await onRefreshAccounts();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể ngắt kết nối.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleSetDefault = async (acc: PublicSenderAccount) => {
    if (!canEditAdminSettings) return;
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.setDefaultEmailAccount(acc.id);
      onNotify('success', data.message);
      await onRefreshAccounts();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể đặt tài khoản mặc định.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const executeDeleteAccount = async (acc: PublicSenderAccount) => {
    if (!canEditAdminSettings) return;
    setBusyAccountId(acc.id);
    try {
      const data = await apiClient.deleteEmailAccount(acc.id);
      onNotify('success', data.message);
      setConfirmDeleteAcc(null);
      await onRefreshAccounts();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể xóa tài khoản.');
    } finally {
      setBusyAccountId(null);
    }
  };

  const copyRedirectUri = async () => {
    if (!effectiveRedirectUri) return;
    try {
      await navigator.clipboard.writeText(effectiveRedirectUri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 2000);
    } catch {
      onNotify('info', `Redirect URI: ${effectiveRedirectUri}`);
    }
  };

  const sortedAccounts = [...accounts].sort(
    (a, b) => (a.priorityOrder || 999) - (b.priorityOrder || 999)
  );

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <div className="flex items-start sm:items-center gap-2">
            <Mail className="w-5 h-5 text-[#2563EB] shrink-0 mt-0.5 sm:mt-0" />
            <h2 className="text-base font-semibold text-[#1E293B]">
              Quản lý nhiều tài khoản gửi email &amp; Tham số điều phối
            </h2>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Hỗ trợ nhiều tài khoản đồng thời từ <strong>Gmail</strong>, <strong>Google Workspace</strong>,{' '}
            <strong>Outlook</strong> và <strong>Microsoft 365</strong> với hạn mức ngày, giới hạn mỗi lần gửi, độ trễ và thứ tự ưu tiên điều phối.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={!canEditAdminSettings}
            onClick={() => openNewAccountForm('outlook')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            Thêm Outlook / Microsoft 365
          </button>
          <button
            type="button"
            disabled={!canEditAdminSettings}
            onClick={() => openNewAccountForm('gmail')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            Thêm Gmail / Workspace / SMTP
          </button>
        </div>
      </div>

      {/* Quota & Throttling Disclaimer */}
      <div className="p-3 bg-amber-50 border border-amber-200 rounded-md flex items-start gap-2 text-xs text-amber-900">
        <Gauge className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
        <span>{ADMIN_QUOTA_DISCLAIMER}</span>
      </div>

      {/* Configured Accounts Cards */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Danh sách tài khoản gửi email ({sortedAccounts.length})
          </h3>
          {isAuthenticated && (
            <span className="text-[11px] text-slate-500 inline-flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-[#0D9488]" />
              Client Secret, App Password &amp; Token được mã hóa AES-256-GCM trên máy chủ
            </span>
          )}
        </div>

        {sortedAccounts.length === 0 ? (
          <div className="p-5 bg-slate-50 border border-dashed border-slate-300 rounded-md text-xs text-slate-600 space-y-2">
            <div>
              Chưa có tài khoản gửi email nào được cấu hình trên máy chủ nội bộ.
              {gmailConnected && userEmail
                ? ` Hiện có phiên Gmail OAuth từ tài khoản ${userEmail}.`
                : ''}
            </div>
            <div>
              Nhấn <strong>Thêm Outlook / Microsoft 365</strong> hoặc{' '}
              <strong>Thêm Gmail / Workspace / SMTP</strong> để thiết lập tài khoản gửi email.
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {sortedAccounts.map((acc) => {
              const effectiveStatus =
                acc.authMode === 'gmail_oauth' && gmailConnected ? 'connected' : acc.status;
              const statusMeta = getConnectionStatusMeta(effectiveStatus);
              const isBusy = busyAccountId === acc.id;
              const dailyPct =
                acc.dailyLimit > 0
                  ? Math.min(100, Math.round((acc.sentToday / acc.dailyLimit) * 100))
                  : 0;
              const isRateLimited =
                acc.rateLimitedUntil && Date.parse(acc.rateLimitedUntil) > Date.now();

              return (
                <div
                  key={acc.id}
                  className={`border rounded-lg p-4 space-y-3 ${
                    acc.isActive
                      ? 'border-slate-200 bg-white'
                      : 'border-slate-200 bg-slate-50/70 opacity-85'
                  }`}
                >
                  <div className="flex flex-col xl:flex-row xl:items-start justify-between gap-4">
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 text-[11px] font-bold bg-slate-800 text-white rounded tabular-nums">
                          Ưu tiên #{acc.priorityOrder}
                        </span>
                        <span className="text-sm font-semibold text-[#1E293B]">
                          {acc.displayName}
                        </span>
                        <span className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded">
                          {formatEmailProviderLabel(acc.authMode, acc.providerSubtype)}
                        </span>
                        <span
                          className={`px-2 py-0.5 text-[11px] font-medium border rounded ${statusMeta.badgeClass}`}
                        >
                          {statusMeta.label}
                        </span>
                        <span
                          className={`px-2 py-0.5 text-[11px] font-medium border rounded ${
                            acc.isActive
                              ? 'bg-emerald-50 text-[#0D9488] border-emerald-200'
                              : 'bg-slate-200 text-slate-700 border-slate-300'
                          }`}
                        >
                          {acc.isActive ? 'Đang hoạt động' : 'Tạm dừng'}
                        </span>
                        {acc.isDefault && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold bg-amber-50 text-[#D97706] border border-amber-200 rounded">
                            <Star className="w-3 h-3" />
                            Mặc định
                          </span>
                        )}
                      </div>

                      <div className="text-xs text-slate-600 font-mono">
                        {acc.email}
                        {acc.provider === 'outlook' && acc.tenantId ? (
                          <span className="text-slate-400 font-sans ml-2">
                            · Tenant: {acc.tenantId}
                            {acc.hasClientSecret ? ' · Đã lưu Client Secret' : ''}
                          </span>
                        ) : null}
                        {acc.authMode === 'smtp' && acc.smtpHost ? (
                          <span className="text-slate-400 font-sans ml-2">
                            · {acc.smtpHost}:{acc.smtpPort}
                          </span>
                        ) : null}
                      </div>

                      {/* Quota & Dispatch Metrics Row */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1.5 text-xs">
                        <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                          <div className="text-[11px] text-slate-500">Hạn mức ngày</div>
                          <div className="font-semibold text-[#1E293B] tabular-nums mt-0.5">
                            {acc.sentToday} / {acc.dailyLimit} đã gửi
                          </div>
                          <div className="w-full h-1.5 bg-slate-200 rounded mt-1 overflow-hidden">
                            <div
                              className={`h-full ${
                                dailyPct >= 95
                                  ? 'bg-[#DC2626]'
                                  : dailyPct >= 75
                                  ? 'bg-[#D97706]'
                                  : 'bg-[#0D9488]'
                              }`}
                              style={{ width: `${dailyPct}%` }}
                            />
                          </div>
                          <div className="text-[11px] text-[#0D9488] font-medium mt-0.5 tabular-nums">
                            Còn lại hôm nay: {acc.remainingToday}
                          </div>
                        </div>

                        <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                          <div className="text-[11px] text-slate-500">Tối đa 1 lần gửi</div>
                          <div className="font-semibold text-[#1E293B] tabular-nums mt-0.5">
                            {acc.maxPerCampaign} email / đợt
                          </div>
                          <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                            {acc.emailsPerBatch} email / batch
                          </div>
                        </div>

                        <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                          <div className="text-[11px] text-slate-500">Độ trễ điều phối</div>
                          <div className="font-semibold text-[#1E293B] tabular-nums mt-0.5">
                            {acc.emailDelaySec}s / email
                          </div>
                          <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                            Nghỉ {acc.batchCooldownSec}s sau mỗi batch
                          </div>
                        </div>

                        <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                          <div className="text-[11px] text-slate-500">Thứ tự ưu tiên</div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <input
                              type="number"
                              min={1}
                              max={999}
                              disabled={!canEditAdminSettings || isBusy}
                              value={acc.priorityOrder}
                              onChange={(e) =>
                                void handlePriorityChange(acc, Number(e.target.value))
                              }
                              aria-label={`Thứ tự ưu tiên của ${acc.email}`}
                              className="w-16 px-2 py-0.5 text-xs font-semibold border border-slate-300 rounded bg-white tabular-nums"
                            />
                            <span className="text-[11px] text-slate-500">
                              Chuyển TK: {acc.accountSwitchDelaySec}s
                            </span>
                          </div>
                        </div>
                      </div>

                      {isRateLimited && (
                        <div className="text-xs text-[#D97706] flex items-start gap-1.5 pt-0.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>
                            Đang tạm nghỉ do nhà cung cấp giới hạn đến{' '}
                            {new Date(acc.rateLimitedUntil!).toLocaleTimeString('vi-VN')}.{' '}
                            {acc.lastRateLimitError || ''}
                          </span>
                        </div>
                      )}

                      {acc.lastError && (
                        <div className="text-xs text-[#DC2626] flex items-start gap-1.5 pt-0.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>{acc.lastError}</span>
                        </div>
                      )}
                    </div>

                    {/* Action Buttons */}
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {acc.provider === 'outlook' ? (
                        <>
                          <button
                            type="button"
                            disabled={!canEditAdminSettings || isBusy}
                            onClick={() => void handleConnectMicrosoft(acc.id)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] rounded hover:bg-blue-700 disabled:opacity-50"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            {acc.status === 'connected'
                              ? 'Kết nối lại Microsoft'
                              : 'Kết nối tài khoản Microsoft'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTestAccount(acc)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                            Kiểm tra kết nối
                          </button>
                          {acc.status !== 'disconnected' && (
                            <button
                              type="button"
                              disabled={!canEditAdminSettings || isBusy}
                              onClick={() => void handleDisconnectAccount(acc)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#D97706] border border-amber-300 rounded hover:bg-amber-50 disabled:opacity-50"
                            >
                              <Unplug className="w-3.5 h-3.5" />
                              Ngắt kết nối
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          {acc.authMode === 'gmail_oauth' && onConnectGmail && (
                            <button
                              type="button"
                              disabled={!canEditAdminSettings || isBusy}
                              onClick={() => void onConnectGmail()}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] rounded hover:bg-blue-700 disabled:opacity-50"
                            >
                              Kết nối Gmail OAuth
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTestAccount(acc)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                            Kiểm tra kết nối
                          </button>
                        </>
                      )}

                      {canEditAdminSettings && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleToggleActive(acc)}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded ${
                            acc.isActive
                              ? 'text-slate-700 border-slate-300 hover:bg-slate-50'
                              : 'text-[#0D9488] border-teal-300 hover:bg-teal-50'
                          }`}
                        >
                          {acc.isActive ? (
                            <>
                              <PauseCircle className="w-3.5 h-3.5 text-[#D97706]" />
                              Tạm dừng
                            </>
                          ) : (
                            <>
                              <PlayCircle className="w-3.5 h-3.5 text-[#0D9488]" />
                              Kích hoạt
                            </>
                          )}
                        </button>
                      )}

                      {!acc.isDefault && canEditAdminSettings && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleSetDefault(acc)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50"
                        >
                          <Star className="w-3.5 h-3.5 text-[#D97706]" />
                          Mặc định
                        </button>
                      )}

                      {canEditAdminSettings && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openEditAccountForm(acc)}
                            aria-label={`Sửa tài khoản ${acc.email}`}
                            className="p-1.5 text-slate-500 hover:text-[#2563EB] rounded hover:bg-slate-100"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteAcc(acc)}
                            aria-label={`Xóa tài khoản ${acc.email}`}
                            className="p-1.5 text-slate-500 hover:text-[#DC2626] rounded hover:bg-red-50"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add / Edit Account Form */}
      {formOpen && canEditAdminSettings && (
        <form
          onSubmit={handleSaveAccount}
          className="border border-blue-200 bg-blue-50/30 rounded-lg p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#1E293B]">
              {form.id ? 'Cập nhật tài khoản gửi email' : 'Thêm tài khoản gửi email mới'}
            </h3>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setSelectedProviderTab('outlook');
                  setForm((prev) => ({
                    ...prev,
                    provider: 'outlook',
                    providerSubtype:
                      prev.providerSubtype === 'outlook' ? 'outlook' : 'microsoft_365',
                    authMode: 'outlook_graph',
                  }));
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md ${
                  selectedProviderTab === 'outlook'
                    ? 'bg-[#2563EB] text-white'
                    : 'bg-white text-slate-700 border border-slate-300'
                }`}
              >
                Outlook / Microsoft 365
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedProviderTab('gmail');
                  setForm((prev) => ({
                    ...prev,
                    provider: 'gmail',
                    providerSubtype:
                      prev.providerSubtype === 'google_workspace' ? 'google_workspace' : 'gmail',
                    authMode: prev.authMode === 'gmail_oauth' ? 'gmail_oauth' : 'smtp',
                  }));
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md ${
                  selectedProviderTab === 'gmail'
                    ? 'bg-[#2563EB] text-white'
                    : 'bg-white text-slate-700 border border-slate-300'
                }`}
              >
                Gmail / Google Workspace
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="acc-display-name" className="block text-xs font-medium text-slate-700 mb-1">
                Tên tài khoản gửi email *
              </label>
              <input
                id="acc-display-name"
                type="text"
                required
                value={form.displayName}
                onChange={(e) => setForm({ ...form, displayName: e.target.value })}
                placeholder="VD: Phòng ĐBCL - Microsoft 365"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              />
            </div>

            <div>
              <label htmlFor="acc-email" className="block text-xs font-medium text-slate-700 mb-1">
                {form.provider === 'outlook'
                  ? 'Địa chỉ email Outlook / M365 *'
                  : 'Địa chỉ email Gmail / Workspace *'}
              </label>
              <input
                id="acc-email"
                type="email"
                required
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                placeholder={
                  form.provider === 'outlook' ? 'dbcl@university.edu.vn' : 'dbcl@gmail.com'
                }
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white font-mono"
              />
            </div>

            <div>
              <label htmlFor="acc-subtype" className="block text-xs font-medium text-slate-700 mb-1">
                Phân loại nhà cung cấp
              </label>
              <select
                id="acc-subtype"
                value={form.providerSubtype}
                onChange={(e) =>
                  setForm({ ...form, providerSubtype: e.target.value as SenderProviderSubtype })
                }
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                {form.provider === 'outlook' ? (
                  <>
                    <option value="microsoft_365">Microsoft 365 (Tổ chức / Trường ĐH)</option>
                    <option value="outlook">Outlook cá nhân / Live</option>
                  </>
                ) : (
                  <>
                    <option value="gmail">Gmail cá nhân</option>
                    <option value="google_workspace">Google Workspace (Tên miền trường)</option>
                  </>
                )}
              </select>
            </div>
          </div>

          {/* Operational Quota & Throttling Parameters */}
          <div className="p-4 bg-white border border-slate-200 rounded-md space-y-3">
            <div className="text-xs font-semibold text-[#1E293B]">
              Thông số hạn mức &amp; Điều phối gửi email
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Hạn mức / ngày
                </label>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={form.dailyLimit}
                  onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) || 500 })}
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Tối đa 1 lần gửi
                </label>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={form.maxPerCampaign}
                  onChange={(e) =>
                    setForm({ ...form, maxPerCampaign: Number(e.target.value) || 200 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Số email / đợt (Batch)
                </label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={form.emailsPerBatch}
                  onChange={(e) =>
                    setForm({ ...form, emailsPerBatch: Number(e.target.value) || 10 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Nghỉ giữa 2 thư (s)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  step="0.5"
                  value={form.emailDelaySec}
                  onChange={(e) =>
                    setForm({ ...form, emailDelaySec: Number(e.target.value) || 0 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Nghỉ sau 1 đợt (s)
                </label>
                <input
                  type="number"
                  min={0}
                  max={7200}
                  value={form.batchCooldownSec}
                  onChange={(e) =>
                    setForm({ ...form, batchCooldownSec: Number(e.target.value) || 0 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Đổi tài khoản (s)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  value={form.accountSwitchDelaySec}
                  onChange={(e) =>
                    setForm({ ...form, accountSwitchDelaySec: Number(e.target.value) || 0 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Thứ tự ưu tiên
                </label>
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={form.priorityOrder}
                  onChange={(e) =>
                    setForm({ ...form, priorityOrder: Number(e.target.value) || 1 })
                  }
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded tabular-nums"
                />
              </div>
            </div>
          </div>

          {form.provider === 'outlook' ? (
            <div className="space-y-4 p-4 bg-white border border-slate-200 rounded-md">
              <div className="text-xs text-slate-600 leading-relaxed">
                <strong>Xác thực Microsoft OAuth 2.0 &amp; Graph API:</strong> Ứng dụng sử dụng luồng ủy quyền OAuth 2.0 chuẩn (không nhập mật khẩu Outlook trực tiếp). Thông số <strong>Client Secret</strong> được mã hóa AES-256-GCM tại máy chủ nội bộ.
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="ms-tenant-id" className="block text-xs font-medium text-slate-700 mb-1">
                    Microsoft Tenant ID
                  </label>
                  <input
                    id="ms-tenant-id"
                    type="text"
                    value={form.tenantId}
                    onChange={(e) => setForm({ ...form, tenantId: e.target.value })}
                    placeholder="common hoặc Tenant GUID"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md font-mono"
                  />
                </div>

                <div>
                  <label htmlFor="ms-client-id" className="block text-xs font-medium text-slate-700 mb-1">
                    Microsoft Client ID *
                  </label>
                  <input
                    id="ms-client-id"
                    type="text"
                    required={!envDefaults.hasMicrosoftClientId}
                    value={form.clientId}
                    onChange={(e) => setForm({ ...form, clientId: e.target.value })}
                    placeholder={
                      envDefaults.hasMicrosoftClientId
                        ? 'Dùng biến môi trường hoặc nhập riêng'
                        : 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md font-mono"
                  />
                </div>

                <div>
                  <label htmlFor="ms-client-secret" className="block text-xs font-medium text-slate-700 mb-1">
                    Microsoft Client Secret{' '}
                    {form.hasClientSecret
                      ? '(Đã lưu trên server)'
                      : envDefaults.hasMicrosoftClientSecret
                      ? '(Có mặc định trên server)'
                      : '*'}
                  </label>
                  <input
                    id="ms-client-secret"
                    type="password"
                    value={form.clientSecret}
                    onChange={(e) => setForm({ ...form, clientSecret: e.target.value })}
                    placeholder={
                      form.hasClientSecret
                        ? '•••••••• (để trống nếu giữ nguyên)'
                        : 'Nhập Client Secret Value'
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4 p-4 bg-white border border-slate-200 rounded-md">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Phương thức kết nối Gmail / Google Workspace
                </label>
                <select
                  value={form.authMode}
                  onChange={(e) =>
                    setForm({ ...form, authMode: e.target.value as EmailProviderType })
                  }
                  className="w-full sm:w-96 px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="smtp">Máy chủ SMTP (App Password / TLS — Khuyên dùng cho Worker nền)</option>
                  <option value="gmail_oauth">Gmail API (Google OAuth 2.0)</option>
                </select>
              </div>

              {form.authMode === 'smtp' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Máy chủ SMTP
                    </label>
                    <input
                      type="text"
                      value={form.smtpHost}
                      onChange={(e) => setForm({ ...form, smtpHost: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Cổng
                    </label>
                    <input
                      type="number"
                      value={form.smtpPort}
                      onChange={(e) =>
                        setForm({ ...form, smtpPort: Number(e.target.value) || 465 })
                      }
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md tabular-nums"
                    />
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={form.smtpSecure}
                        onChange={(e) => setForm({ ...form, smtpSecure: e.target.checked })}
                      />
                      SSL/TLS
                    </label>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Tài khoản SMTP
                    </label>
                    <input
                      type="text"
                      value={form.smtpUser}
                      onChange={(e) => setForm({ ...form, smtpUser: e.target.value })}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Mật khẩu ứng dụng {form.hasSmtpPassword ? '(Đã lưu trên server)' : ''}
                    </label>
                    <input
                      type="password"
                      value={form.smtpPassword}
                      onChange={(e) => setForm({ ...form, smtpPassword: e.target.value })}
                      placeholder={
                        form.hasSmtpPassword
                          ? '•••••••• (để trống nếu giữ nguyên)'
                          : 'Nhập App Password'
                      }
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                />
                Kích hoạt tài khoản trong điều phối
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  onChange={(e) => setForm({ ...form, isDefault: e.target.checked })}
                />
                Đặt làm tài khoản gửi mặc định
              </label>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy bỏ
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? 'Đang lưu...' : form.id ? 'Lưu thay đổi' : 'Lưu tài khoản'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Microsoft OAuth Least-Privilege Scopes, Redirect URI & On-Premise Security Box */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-slate-100">
        <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-xs text-slate-600">
          <div className="font-semibold text-[#1E293B] flex items-center gap-1.5">
            <KeyRound className="w-4 h-4 text-[#2563EB]" />
            Quyền tối thiểu Microsoft OAuth 2.0 &amp; Redirect URI
          </div>
          <div>
            Ứng dụng chỉ yêu cầu các quyền tối thiểu sau trên Microsoft Graph:{' '}
            <code className="font-mono text-[#1E293B] bg-white px-1.5 py-0.5 border border-slate-200 rounded">
              {OUTLOOK_LEAST_PRIVILEGE_SCOPES.join(', ')}
            </code>
          </div>
          <div className="pt-1">
            <div className="font-medium text-slate-700 mb-1">
              Redirect URI cần khai báo trong Microsoft Entra ID (Web):
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded font-mono text-[11px] text-[#1E293B] truncate">
                {effectiveRedirectUri}
              </code>
              <button
                type="button"
                onClick={() => void copyRedirectUri()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded text-[11px] font-medium hover:bg-slate-100 shrink-0"
              >
                {copiedUri ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#0D9488]" />
                    Đã chép
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Sao chép
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-xs text-slate-600 leading-relaxed">
          <div className="font-semibold text-[#1E293B] flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-[#0D9488]" />
            Lưu trữ bảo mật nội bộ &amp; Bảo toàn lịch sử gửi
          </div>
          <p>
            <strong>Mã hóa AES-256-GCM:</strong> Toàn bộ mật khẩu ứng dụng SMTP, Microsoft Client Secret, Access/Refresh Token được mã hóa và lưu cục bộ trên máy chủ nội bộ, không xuất ra trình duyệt hay file sao lưu JSON.
          </p>
          <p>
            <strong>Bảo toàn lịch sử khi xóa tài khoản:</strong> Khi gỡ một tài khoản khỏi danh sách gửi, thông tin thống kê, nhật ký gửi email và báo cáo đối chiếu trước đó vẫn được giữ nguyên để tra cứu.
          </p>
        </div>
      </div>

      {/* Confirm Delete Modal */}
      {confirmDeleteAcc && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-5 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" />
              <div>
                <h4 className="text-sm font-semibold text-[#1E293B]">
                  Gỡ tài khoản gửi email khỏi danh sách sử dụng?
                </h4>
                <p className="text-xs text-slate-600 mt-1">
                  Tài khoản <strong className="font-mono">{confirmDeleteAcc.email}</strong> sẽ ngừng được điều phối cho các chiến dịch mới. Toàn bộ lịch sử các email đã gửi bằng tài khoản này vẫn được giữ nguyên để đối chiếu báo cáo.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteAcc(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busyAccountId === confirmDeleteAcc.id}
                onClick={() => void executeDeleteAccount(confirmDeleteAcc)}
                className="px-3.5 py-2 text-xs font-medium text-white bg-[#DC2626] rounded-md hover:bg-red-700 disabled:opacity-50"
              >
                Xác nhận gỡ tài khoản
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
