import type {
  Campaign,
  EmailProviderType,
  PublicSenderAccount,
  Recipient,
  SenderAccountConnectionStatus,
  SenderProviderFamily,
  SenderProviderSubtype,
} from '../types/survey';

export const OUTLOOK_LEAST_PRIVILEGE_SCOPES = [
  'Mail.Send',
  'User.Read',
  'offline_access',
] as const;

export const DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS = {
  isActive: true,
  priorityOrder: 1,
  maxPerCampaign: 200,
  dailyLimit: 500,
  emailsPerBatch: 10,
  emailDelaySec: 2,
  batchCooldownSec: 15,
  accountSwitchDelaySec: 3,
} as const;

export interface ServerSenderAccountRecord {
  id: string;
  provider: SenderProviderFamily;
  providerSubtype?: SenderProviderSubtype;
  authMode: EmailProviderType;
  displayName: string;
  email: string;
  isDefault: boolean;
  isActive?: boolean;
  priorityOrder?: number;
  maxPerCampaign?: number;
  dailyLimit?: number;
  emailsPerBatch?: number;
  emailDelaySec?: number;
  batchCooldownSec?: number;
  accountSwitchDelaySec?: number;
  status: SenderAccountConnectionStatus;
  lastError?: string;
  // Microsoft / Outlook OAuth 2.0 + Graph
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: string;
  // SMTP (e.g., Gmail App Password or institutional SMTP)
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  connectedAt?: string;
  updatedAt: string;
}

export function resolveAccountSubtype(
  provider: SenderProviderFamily,
  subtype?: SenderProviderSubtype
): SenderProviderSubtype {
  if (subtype) return subtype;
  return provider === 'outlook' ? 'outlook' : 'gmail';
}

export function normalizeAccountOperationalConfig(
  record: Pick<
    ServerSenderAccountRecord,
    | 'provider'
    | 'providerSubtype'
    | 'isActive'
    | 'priorityOrder'
    | 'maxPerCampaign'
    | 'dailyLimit'
    | 'emailsPerBatch'
    | 'emailDelaySec'
    | 'batchCooldownSec'
    | 'accountSwitchDelaySec'
  >,
  fallbackPriority = 1
) {
  const clampInt = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const clampNum = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n * 10) / 10));
  };
  const defaultDaily = record.provider === 'outlook' ? 1000 : 500;
  return {
    providerSubtype: resolveAccountSubtype(record.provider, record.providerSubtype),
    isActive: record.isActive ?? DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.isActive,
    priorityOrder: clampInt(record.priorityOrder, fallbackPriority, 1, 999),
    maxPerCampaign: clampInt(record.maxPerCampaign, DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.maxPerCampaign, 1, 100000),
    dailyLimit: clampInt(record.dailyLimit, defaultDaily, 1, 100000),
    emailsPerBatch: clampInt(record.emailsPerBatch, DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.emailsPerBatch, 1, 500),
    emailDelaySec: clampNum(record.emailDelaySec, DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.emailDelaySec, 0, 3600),
    batchCooldownSec: clampNum(record.batchCooldownSec, DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.batchCooldownSec, 0, 7200),
    accountSwitchDelaySec: clampNum(
      record.accountSwitchDelaySec,
      DEFAULT_ACCOUNT_OPERATIONAL_SETTINGS.accountSwitchDelaySec,
      0,
      3600
    ),
  };
}

export interface AttachmentPayload {
  filename: string;
  contentBase64: string;
  contentType: string;
}

export function buildMicrosoftAuthorizeUrl(opts: {
  tenantId?: string;
  clientId: string;
  redirectUri: string;
  state: string;
  loginHint?: string;
}): string {
  const tenant = (opts.tenantId || 'common').trim() || 'common';
  const url = new URL(
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`
  );
  url.searchParams.set('client_id', opts.clientId.trim());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', OUTLOOK_LEAST_PRIVILEGE_SCOPES.join(' '));
  url.searchParams.set('state', opts.state);
  url.searchParams.set('prompt', 'select_account');
  if (opts.loginHint && opts.loginHint.trim()) {
    url.searchParams.set('login_hint', opts.loginHint.trim());
  }
  return url.toString();
}

export function buildMicrosoftGraphSendMailPayload(opts: {
  to: string;
  subject: string;
  html: string;
  attachments?: AttachmentPayload[];
  saveToSentItems?: boolean;
}): {
  message: {
    subject: string;
    body: { contentType: 'HTML'; content: string };
    toRecipients: { emailAddress: { address: string } }[];
    attachments?: {
      '@odata.type': '#microsoft.graph.fileAttachment';
      name: string;
      contentType: string;
      contentBytes: string;
    }[];
  };
  saveToSentItems: boolean;
} {
  const payload: {
    message: {
      subject: string;
      body: { contentType: 'HTML'; content: string };
      toRecipients: { emailAddress: { address: string } }[];
      attachments?: {
        '@odata.type': '#microsoft.graph.fileAttachment';
        name: string;
        contentType: string;
        contentBytes: string;
      }[];
    };
    saveToSentItems: boolean;
  } = {
    message: {
      subject: opts.subject,
      body: {
        contentType: 'HTML',
        content: opts.html,
      },
      toRecipients: [
        {
          emailAddress: {
            address: opts.to.trim(),
          },
        },
      ],
    },
    saveToSentItems: opts.saveToSentItems ?? true,
  };

  if (opts.attachments && opts.attachments.length > 0) {
    payload.message.attachments = opts.attachments.map((att) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: att.filename,
      contentType: att.contentType || 'application/octet-stream',
      contentBytes: att.contentBase64,
    }));
  }

  return payload;
}

export type MicrosoftGraphErrorCategory =
  | 'expired'
  | 'insufficient_permissions'
  | 'rate_limited'
  | 'bounce_or_invalid_recipient'
  | 'other';

export interface ClassifiedMicrosoftGraphError {
  category: MicrosoftGraphErrorCategory;
  code: string;
  userMessage: string;
  retryAfterSec?: number;
  shouldMarkExpired: boolean;
}

export function classifyMicrosoftGraphError(
  httpStatus: number,
  responseBody: unknown,
  retryAfterHeader?: string | null
): ClassifiedMicrosoftGraphError {
  const errObj =
    responseBody && typeof responseBody === 'object'
      ? (responseBody as {
          error?: { code?: string; message?: string } | string;
          error_description?: string;
        })
      : {};
  const code =
    typeof errObj.error === 'object' && errObj.error?.code
      ? String(errObj.error.code)
      : typeof errObj.error === 'string'
      ? errObj.error
      : `HTTP_${httpStatus}`;
  const rawMessage =
    typeof errObj.error === 'object' && errObj.error?.message
      ? String(errObj.error.message)
      : errObj.error_description
      ? String(errObj.error_description)
      : '';

  const lower = `${code} ${rawMessage}`.toLowerCase();

  if (
    httpStatus === 401 ||
    lower.includes('invalidauthenticationtoken') ||
    lower.includes('tokenexpired') ||
    lower.includes('lifetime validation failed') ||
    lower.includes('invalid_grant') ||
    lower.includes('interaction_required')
  ) {
    return {
      category: 'expired',
      code,
      userMessage:
        'Phiên xác thực Microsoft OAuth 2.0 đã hết hạn hoặc bị thu hồi. Vui lòng vào Cài đặt → Cấu hình hệ thống để kết nối lại tài khoản Microsoft.',
      shouldMarkExpired: true,
    };
  }

  if (
    httpStatus === 403 ||
    lower.includes('erroraccessdenied') ||
    lower.includes('authorization_requestdenied') ||
    lower.includes('insufficient privileges')
  ) {
    return {
      category: 'insufficient_permissions',
      code,
      userMessage:
        'Tài khoản Microsoft chưa được cấp đủ quyền tối thiểu (Mail.Send). Vui lòng kiểm tra quyền API trong Microsoft Entra ID và kết nối lại.',
      shouldMarkExpired: false,
    };
  }

  if (
    httpStatus === 429 ||
    lower.includes('applicationthrottled') ||
    lower.includes('toomanyrequests') ||
    lower.includes('mailboxconcurrency')
  ) {
    const parsedRetry = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    const retryAfterSec = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : 5;
    return {
      category: 'rate_limited',
      code,
      userMessage: `Microsoft Graph API đang giới hạn tần suất gửi (HTTP 429). Vui lòng giảm tốc độ gửi hoặc thử lại sau ${retryAfterSec} giây.`,
      retryAfterSec,
      shouldMarkExpired: false,
    };
  }

  if (
    lower.includes('invalidrecipients') ||
    lower.includes('mailboxnotfound') ||
    lower.includes('550 ') ||
    lower.includes('recipient')
  ) {
    return {
      category: 'bounce_or_invalid_recipient',
      code,
      userMessage: `Địa chỉ người nhận không hợp lệ hoặc hộp thư từ chối nhận (${code}): ${rawMessage}`.slice(
        0,
        350
      ),
      shouldMarkExpired: false,
    };
  }

  return {
    category: 'other',
    code,
    userMessage: rawMessage
      ? `Lỗi Microsoft Graph (${code}): ${rawMessage}`.slice(0, 350)
      : `Lỗi Microsoft Graph HTTP ${httpStatus}`,
    shouldMarkExpired: false,
  };
}

export function toPublicSenderAccount(
  record: ServerSenderAccountRecord,
  options: {
    includeClientIdentifiers?: boolean;
    sentToday?: number;
    rateLimitedUntil?: string;
    lastRateLimitError?: string;
    lastRateLimitedAt?: string;
    fallbackPriority?: number;
  } = {}
): PublicSenderAccount {
  const includeIds = options.includeClientIdentifiers ?? true;
  const op = normalizeAccountOperationalConfig(record, options.fallbackPriority ?? 1);
  const sentToday = Math.max(0, Math.floor(options.sentToday ?? 0));
  const remainingToday = Math.max(0, op.dailyLimit - sentToday);
  return {
    id: record.id,
    provider: record.provider,
    providerSubtype: op.providerSubtype,
    authMode: record.authMode,
    displayName: record.displayName,
    email: record.email,
    isDefault: Boolean(record.isDefault),
    isActive: op.isActive,
    priorityOrder: op.priorityOrder,
    maxPerCampaign: op.maxPerCampaign,
    dailyLimit: op.dailyLimit,
    emailsPerBatch: op.emailsPerBatch,
    emailDelaySec: op.emailDelaySec,
    batchCooldownSec: op.batchCooldownSec,
    accountSwitchDelaySec: op.accountSwitchDelaySec,
    sentToday,
    remainingToday,
    rateLimitedUntil: options.rateLimitedUntil,
    lastRateLimitError: options.lastRateLimitError,
    lastRateLimitedAt: options.lastRateLimitedAt,
    status: record.status,
    lastError: record.lastError,
    tenantId: includeIds ? record.tenantId : undefined,
    clientId: includeIds ? record.clientId : undefined,
    hasClientSecret: Boolean(record.clientSecret && record.clientSecret.trim().length > 0),
    smtpHost: record.smtpHost,
    smtpPort: record.smtpPort,
    smtpSecure: record.smtpSecure,
    smtpUser: record.smtpUser,
    hasSmtpPassword: Boolean(record.smtpPassword && record.smtpPassword.trim().length > 0),
    connectedAt: record.connectedAt,
    tokenExpiresAt: record.tokenExpiresAt,
    updatedAt: record.updatedAt,
  };
}

export function filterAccountsByProvider(
  accounts: PublicSenderAccount[],
  providerFamily: SenderProviderFamily
): PublicSenderAccount[] {
  return accounts.filter((acc) => acc.provider === providerFamily);
}

export function resolveEffectiveSenderAccount(
  accounts: PublicSenderAccount[],
  campaign?: Pick<Campaign, 'senderAccountId' | 'senderProvider' | 'senderAccountEmail'> | null,
  preferredProviderFamily?: SenderProviderFamily
): PublicSenderAccount | null {
  if (accounts.length === 0) return null;

  if (campaign?.senderAccountId) {
    const exact = accounts.find((a) => a.id === campaign.senderAccountId);
    if (exact && (!preferredProviderFamily || exact.provider === preferredProviderFamily)) {
      return exact;
    }
  }

  if (campaign?.senderAccountEmail) {
    const byEmail = accounts.find(
      (a) =>
        a.email.toLowerCase() === campaign.senderAccountEmail!.trim().toLowerCase() &&
        (!preferredProviderFamily || a.provider === preferredProviderFamily)
    );
    if (byEmail) return byEmail;
  }

  const pool = preferredProviderFamily
    ? filterAccountsByProvider(accounts, preferredProviderFamily)
    : accounts;

  if (pool.length === 0) return null;
  return (
    pool.find((a) => a.isDefault && a.status === 'connected') ||
    pool.find((a) => a.isDefault) ||
    pool.find((a) => a.status === 'connected') ||
    pool[0]
  );
}

export function deduplicateBatchRecipients<
  T extends Pick<Recipient, 'id' | 'email' | 'fullName' | 'department'>
>(
  recipients: T[],
  alreadyDispatchedIds: ReadonlySet<string> = new Set()
): { accepted: T[]; skippedIds: string[] } {
  const seenIds = new Set<string>();
  const seenEmails = new Set<string>();
  const accepted: T[] = [];
  const skippedIds: string[] = [];

  for (const rec of recipients) {
    const normEmail = rec.email.trim().toLowerCase();
    if (
      !rec.id ||
      !normEmail ||
      alreadyDispatchedIds.has(rec.id) ||
      seenIds.has(rec.id) ||
      seenEmails.has(normEmail)
    ) {
      if (rec.id) skippedIds.push(rec.id);
      continue;
    }
    seenIds.add(rec.id);
    seenEmails.add(normEmail);
    accepted.push(rec);
  }

  return { accepted, skippedIds };
}

export function validateOutlookAccountInput(input: {
  displayName: string;
  email: string;
  tenantId?: string;
  clientId?: string;
  hasExistingSecret?: boolean;
  clientSecret?: string;
  envClientIdConfigured?: boolean;
  envClientSecretConfigured?: boolean;
}): string | null {
  if (!input.displayName.trim()) {
    return 'Vui lòng nhập Tên tài khoản gửi email.';
  }
  const email = input.email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return 'Địa chỉ email Outlook / Microsoft 365 không hợp lệ.';
  }
  const effectiveClientId = (input.clientId || '').trim();
  if (!effectiveClientId && !input.envClientIdConfigured) {
    return 'Vui lòng nhập Microsoft Client ID (Application ID) từ Microsoft Entra ID.';
  }
  const hasSecret =
    Boolean(input.clientSecret && input.clientSecret.trim()) ||
    Boolean(input.hasExistingSecret) ||
    Boolean(input.envClientSecretConfigured);
  if (!hasSecret) {
    return 'Vui lòng nhập Microsoft Client Secret (được lưu mã hóa an toàn trên máy chủ).';
  }
  const tenant = (input.tenantId || 'common').trim();
  if (tenant && !/^[a-zA-Z0-9._-]+$/.test(tenant)) {
    return 'Microsoft Tenant ID chứa ký tự không hợp lệ.';
  }
  return null;
}

export function getConnectionStatusMeta(status: SenderAccountConnectionStatus): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'connected':
      return {
        label: 'Đã kết nối',
        badgeClass: 'bg-teal-50 text-[#0D9488] border-teal-200',
      };
    case 'connecting':
      return {
        label: 'Đang kết nối',
        badgeClass: 'bg-blue-50 text-[#2563EB] border-blue-200',
      };
    case 'expired':
      return {
        label: 'Hết hạn xác thực',
        badgeClass: 'bg-amber-50 text-[#D97706] border-amber-200',
      };
    case 'error':
      return {
        label: 'Lỗi kết nối',
        badgeClass: 'bg-red-50 text-[#DC2626] border-red-200',
      };
    default:
      return {
        label: 'Chưa kết nối',
        badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
      };
  }
}

export function formatEmailProviderLabel(
  provider: EmailProviderType,
  subtype?: SenderProviderSubtype
): string {
  if (subtype === 'google_workspace') {
    return provider === 'smtp' ? 'Google Workspace (SMTP)' : 'Google Workspace (Gmail API)';
  }
  if (subtype === 'microsoft_365') {
    return 'Microsoft 365 (Graph API)';
  }
  if (subtype === 'gmail') {
    return provider === 'smtp' ? 'Gmail / SMTP' : 'Gmail (OAuth 2.0)';
  }
  if (subtype === 'outlook') {
    return 'Outlook (Graph API)';
  }
  switch (provider) {
    case 'outlook_graph':
      return 'Outlook / Microsoft 365 (Graph API)';
    case 'smtp':
      return 'SMTP (Gmail / Trường ĐH)';
    default:
      return 'Gmail API (Google Workspace)';
  }
}
