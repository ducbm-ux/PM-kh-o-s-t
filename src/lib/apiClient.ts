import type {
  AcademicYear,
  AuditLog,
  BackupConfig,
  BackupFrequency,
  BackupHistoryRecord,
  BackupScope,
  BackupStorageInfo,
  BackupValidationManifest,
  Campaign,
  DataScope,
  DatabaseAuthMethod,
  DatabaseEngineType,
  DbConnectionTestResult,
  DispatchItemStatus,
  DispatchJobSnapshot,
  DispatchLogRecord,
  DispatchQueueItemView,
  DispatchStrategy,
  EmailProviderType,
  OrchestrationPlan,
  PermissionKey,
  PublicSenderAccount,
  ReconciliationRecord,
  Recipient,
  RoleDefinition,
  SendLog,
  ServerDatabaseConfigPublic,
  SystemConfig,
  UserProfile,
  WorkerLogRecord,
  WorkerStatusSnapshot,
} from '../types/survey';

let memorySessionToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setSessionToken(token: string | null): void {
  memorySessionToken = token;
}

export function getSessionToken(): string | null {
  return memorySessionToken;
}

export function setUnauthorizedHandler(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiRequest<T>(
  url: string,
  options: RequestInit & { extraHeaders?: Record<string, string>; suppressAuthReset?: boolean } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
    ...(options.extraHeaders || {}),
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (memorySessionToken) {
    headers.Authorization = `Bearer ${memorySessionToken}`;
  }

  let resp: Response;
  try {
    resp = await fetch(url, {
      ...options,
      credentials: 'include',
      headers,
    });
  } catch (err) {
    throw new ApiError(
      `Không thể kết nối tới máy chủ API (${err instanceof Error ? err.message : 'Network error'}).`,
      0,
      'NETWORK_ERROR'
    );
  }

  const data = (await resp.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    code?: string;
    details?: unknown;
  };

  if (!resp.ok) {
    if (resp.status === 401 && !options.suppressAuthReset) {
      memorySessionToken = null;
      onUnauthorizedCallback?.();
    }
    throw new ApiError(
      data.error || data.message || `Yêu cầu thất bại (HTTP ${resp.status})`,
      resp.status,
      data.code,
      data.details
    );
  }

  return data as T;
}

export const apiClient = {
  // Auth
  getBootstrapStatus: () =>
    apiRequest<{
      needsBootstrap: boolean;
      hasEnvBootstrap: boolean;
      authenticated: boolean;
      user: UserProfile | null;
    }>('/api/auth/bootstrap-status', { suppressAuthReset: true }),

  bootstrapFirstAdmin: async (payload: {
    username: string;
    fullName: string;
    email: string;
    department: string;
    password: string;
  }) => {
    const res = await apiRequest<{
      ok: boolean;
      token: string;
      expiresAt: string;
      user: UserProfile;
    }>('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: JSON.stringify(payload),
      suppressAuthReset: true,
    });
    setSessionToken(res.token);
    return res;
  },

  login: async (username: string, password: string) => {
    const res = await apiRequest<{
      ok: boolean;
      token: string;
      expiresAt: string;
      user: UserProfile;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
      suppressAuthReset: true,
    });
    setSessionToken(res.token);
    return res;
  },

  logout: async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST', suppressAuthReset: true });
    } finally {
      setSessionToken(null);
    }
  },

  getMe: () =>
    apiRequest<{ user: UserProfile }>('/api/auth/me', { suppressAuthReset: true }),

  changePassword: (currentPassword: string, newPassword: string) =>
    apiRequest<{ ok: boolean; user: UserProfile; message: string }>(
      '/api/auth/change-password',
      {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      }
    ),

  // Admin: Users, Roles, Audit
  listUsersAndRoles: () =>
    apiRequest<{
      users: UserProfile[];
      roles: RoleDefinition[];
      allPermissions: { key: PermissionKey; label: string; group: 'email' | 'settings' | 'admin' }[];
    }>('/api/admin/users'),

  createUser: (payload: {
    username: string;
    fullName: string;
    email: string;
    department: string;
    roleId: string;
    dataScope: DataScope;
    customPermissions?: PermissionKey[] | null;
    assignedCampaignIds?: string[];
    password: string;
    mustChangePassword: boolean;
  }) =>
    apiRequest<{ ok: boolean; user: UserProfile }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateUser: (
    userId: string,
    payload: Partial<{
      fullName: string;
      email: string;
      department: string;
      roleId: string;
      dataScope: DataScope;
      customPermissions: PermissionKey[] | null;
      assignedCampaignIds: string[];
      mustChangePassword: boolean;
    }>
  ) =>
    apiRequest<{ ok: boolean; user: UserProfile }>(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  resetUserPassword: (userId: string, newPassword: string, mustChangePassword: boolean) =>
    apiRequest<{ ok: boolean; user: UserProfile }>(
      `/api/admin/users/${encodeURIComponent(userId)}/reset-password`,
      {
        method: 'POST',
        body: JSON.stringify({ newPassword, mustChangePassword }),
      }
    ),

  toggleUserLock: (userId: string) =>
    apiRequest<{ ok: boolean; user: UserProfile }>(
      `/api/admin/users/${encodeURIComponent(userId)}/toggle-lock`,
      { method: 'POST' }
    ),

  upsertRole: (payload: {
    id?: string;
    code: string;
    name: string;
    description: string;
    defaultScope: DataScope;
    permissions: PermissionKey[];
  }) =>
    apiRequest<{ ok: boolean; role: RoleDefinition; roles: RoleDefinition[] }>(
      '/api/admin/roles',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  listAuditLogs: (limit = 150) =>
    apiRequest<{ logs: AuditLog[] }>(`/api/admin/audit-logs?limit=${limit}`),

  // Admin: Server & Database Config
  getServerDbConfig: () =>
    apiRequest<{
      config: ServerDatabaseConfigPublic;
      migrations: { version: string; name: string; applied_at: string }[];
      tables: string[];
    }>('/api/admin/server-db/config'),

  testServerDbConnection: (payload: {
    dbType: DatabaseEngineType;
    sqlitePath?: string;
    dbHost?: string;
    dbPort?: number;
    dbInstance?: string;
    dbName?: string;
    dbAuthType?: DatabaseAuthMethod;
    dbUser?: string;
    dbPassword?: string;
    dbSchema?: string;
    dbSsl?: boolean;
    dbTrustServerCertificate?: boolean;
  }) =>
    apiRequest<DbConnectionTestResult>('/api/admin/server-db/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  saveServerDbConfig: (payload: {
    serverName: string;
    serverHost: string;
    publicDomain: string;
    port: number;
    apiBaseUrl: string;
    corsOrigins: string;
    timezone: string;
    dbType: DatabaseEngineType;
    sqlitePath: string;
    dbHost: string;
    dbPort: number;
    dbInstance?: string;
    dbName: string;
    dbAuthType?: DatabaseAuthMethod;
    dbUser: string;
    dbPassword?: string;
    dbSchema: string;
    dbSsl: boolean;
    dbTrustServerCertificate?: boolean;
  }) =>
    apiRequest<{
      ok: boolean;
      config: ServerDatabaseConfigPublic;
      testResult?: DbConnectionTestResult;
      message: string;
    }>('/api/admin/server-db/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  initServerDatabase: (payload: Record<string, unknown> = {}) =>
    apiRequest<{
      ok: boolean;
      dbType: DatabaseEngineType;
      newlyApplied: string[];
      tables: string[];
      migrations: { version: string; name: string; applied_at: string }[];
      message: string;
    }>('/api/admin/server-db/init-db', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  disconnectServerDb: () =>
    apiRequest<{
      ok: boolean;
      config: ServerDatabaseConfigPublic;
      migrations: { version: string; name: string; applied_at: string }[];
      tables: string[];
      message: string;
    }>('/api/admin/server-db/disconnect', {
      method: 'POST',
    }),

  // Admin: Worker Monitor
  getWorkerStatus: () =>
    apiRequest<{ worker: WorkerStatusSnapshot; logs: WorkerLogRecord[] }>(
      '/api/admin/worker/status'
    ),

  runWorkerHealthCheck: () =>
    apiRequest<{
      ok: boolean;
      message: string;
      snapshot: WorkerStatusSnapshot;
      logs: WorkerLogRecord[];
    }>('/api/admin/worker/health-check', { method: 'POST' }),

  // Admin: Backup & Restore
  listBackups: () =>
    apiRequest<{
      backups: BackupHistoryRecord[];
      config: BackupConfig;
      storage: BackupStorageInfo;
      backupAuditLogs: AuditLog[];
    }>('/api/admin/backups'),

  getBackupConfig: () =>
    apiRequest<{ config: BackupConfig; storage: BackupStorageInfo }>('/api/admin/backups/config'),

  saveBackupConfig: (payload: {
    backupDir: string;
    autoEnabled: boolean;
    frequency: BackupFrequency;
    scheduleTime: string;
    weeklyDay: number;
    monthlyDay: number;
    scope: BackupScope;
    retentionDays: number;
    maxRetainedBackups: number;
    autoPruneEnabled: boolean;
    confirmAutoPrune?: boolean;
  }) =>
    apiRequest<{
      ok: boolean;
      config: BackupConfig;
      storage: BackupStorageInfo;
      backupAuditLogs: AuditLog[];
      message: string;
    }>('/api/admin/backups/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createBackup: (notes?: string, scope?: BackupScope) =>
    apiRequest<{
      ok: boolean;
      backup: BackupHistoryRecord;
      backups: BackupHistoryRecord[];
      config: BackupConfig;
      storage: BackupStorageInfo;
      backupAuditLogs: AuditLog[];
    }>('/api/admin/backups/create', {
      method: 'POST',
      body: JSON.stringify({ notes: notes || '', ...(scope ? { scope } : {}) }),
    }),

  pruneBackups: (confirmPrune: boolean) =>
    apiRequest<{
      ok: boolean;
      deletedCount: number;
      deletedFiles: string[];
      backups: BackupHistoryRecord[];
      config: BackupConfig;
      storage: BackupStorageInfo;
      backupAuditLogs: AuditLog[];
      message: string;
    }>('/api/admin/backups/prune', {
      method: 'POST',
      body: JSON.stringify({ confirmPrune }),
    }),

  validateBackup: (input: { fileName?: string; payload?: unknown }) =>
    apiRequest<{
      valid: boolean;
      error?: string;
      manifest?: BackupValidationManifest;
    }>('/api/admin/backups/validate', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  restoreBackup: (input: { fileName?: string; payload?: unknown; confirmOverwrite: boolean }) =>
    apiRequest<{
      ok: boolean;
      restoredCounts: Record<string, number>;
      safetyBackup?: BackupHistoryRecord;
      backups: BackupHistoryRecord[];
      config: BackupConfig;
      storage: BackupStorageInfo;
      backupAuditLogs: AuditLog[];
      message: string;
    }>('/api/admin/backups/restore', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Business Data
  listAcademicYears: () =>
    apiRequest<{ academicYears: AcademicYear[] }>('/api/academic-years'),

  saveAcademicYear: (year: AcademicYear) =>
    apiRequest<{ ok: boolean; academicYear: AcademicYear; academicYears: AcademicYear[] }>(
      '/api/academic-years',
      { method: 'POST', body: JSON.stringify(year) }
    ),

  setDefaultAcademicYear: (yearId: string) =>
    apiRequest<{ ok: boolean; academicYears: AcademicYear[] }>(
      `/api/academic-years/${encodeURIComponent(yearId)}/default`,
      { method: 'POST' }
    ),

  deleteAcademicYear: (yearId: string) =>
    apiRequest<{ ok: boolean; academicYears: AcademicYear[] }>(
      `/api/academic-years/${encodeURIComponent(yearId)}`,
      { method: 'DELETE' }
    ),

  listCampaigns: () =>
    apiRequest<{
      campaigns: Campaign[];
      recipientsByCampaign: Record<string, Recipient[]>;
    }>('/api/campaigns'),

  saveCampaign: (campaign: Campaign) =>
    apiRequest<{ ok: boolean; campaign: Campaign }>('/api/campaigns', {
      method: 'POST',
      body: JSON.stringify(campaign),
    }),

  deleteCampaign: (campaignId: string) =>
    apiRequest<{ ok: boolean }>(`/api/campaigns/${encodeURIComponent(campaignId)}`, {
      method: 'DELETE',
    }),

  getCampaignSubcollections: (campaignId: string) =>
    apiRequest<{
      recipients: Recipient[];
      sendLogs: SendLog[];
      reconciliations: ReconciliationRecord[];
      trackingEvents: {
        token: string;
        campaignId: string;
        recipientId: string;
        round: 1 | 2;
        openedAt?: string;
        openCount: number;
      }[];
    }>(`/api/campaigns/${encodeURIComponent(campaignId)}/subcollections`),

  upsertRecipientsBatch: (campaignId: string, recipients: Recipient[]) =>
    apiRequest<{ ok: boolean; recipients: Recipient[] }>(
      `/api/campaigns/${encodeURIComponent(campaignId)}/recipients/batch`,
      {
        method: 'POST',
        body: JSON.stringify({ recipients }),
      }
    ),

  deleteRecipient: (campaignId: string, recipientId: string) =>
    apiRequest<{ ok: boolean }>(
      `/api/campaigns/${encodeURIComponent(campaignId)}/recipients/${encodeURIComponent(
        recipientId
      )}`,
      { method: 'DELETE' }
    ),

  addReconciliation: (campaignId: string, rec: ReconciliationRecord) =>
    apiRequest<{ ok: boolean; reconciliations: ReconciliationRecord[] }>(
      `/api/campaigns/${encodeURIComponent(campaignId)}/reconciliations`,
      {
        method: 'POST',
        body: JSON.stringify(rec),
      }
    ),

  getSystemConfig: () =>
    apiRequest<{ systemConfig: SystemConfig }>('/api/system-config'),

  saveSystemConfig: (cfg: SystemConfig) =>
    apiRequest<{ ok: boolean; systemConfig: SystemConfig }>('/api/system-config', {
      method: 'POST',
      body: JSON.stringify(cfg),
    }),

  // Email Accounts & Orchestration
  listEmailAccounts: () =>
    apiRequest<{
      accounts: PublicSenderAccount[];
      redirectUri: string;
      envDefaults: {
        microsoftTenantId: string;
        hasMicrosoftClientId: boolean;
        hasMicrosoftClientSecret: boolean;
      };
    }>('/api/email/accounts'),

  saveEmailAccount: (payload: Record<string, unknown>) =>
    apiRequest<{
      ok: boolean;
      account: PublicSenderAccount;
      accounts: PublicSenderAccount[];
      message: string;
    }>('/api/email/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  toggleEmailAccountActive: (id: string, isActive: boolean) =>
    apiRequest<{ ok: boolean; accounts: PublicSenderAccount[]; message: string }>(
      `/api/email/accounts/${encodeURIComponent(id)}/toggle-active`,
      { method: 'POST', body: JSON.stringify({ isActive }) }
    ),

  updateEmailAccountPriority: (id: string, priorityOrder: number) =>
    apiRequest<{ ok: boolean; accounts: PublicSenderAccount[]; message: string }>(
      `/api/email/accounts/${encodeURIComponent(id)}/priority`,
      { method: 'POST', body: JSON.stringify({ priorityOrder }) }
    ),

  setDefaultEmailAccount: (id: string) =>
    apiRequest<{ ok: boolean; accounts: PublicSenderAccount[]; message: string }>(
      `/api/email/accounts/${encodeURIComponent(id)}/default`,
      { method: 'POST' }
    ),

  deleteEmailAccount: (id: string) =>
    apiRequest<{ ok: boolean; accounts: PublicSenderAccount[]; message: string }>(
      `/api/email/accounts/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  disconnectEmailAccount: (id: string) =>
    apiRequest<{ ok: boolean; accounts: PublicSenderAccount[]; message: string }>(
      `/api/email/accounts/${encodeURIComponent(id)}/disconnect`,
      { method: 'POST' }
    ),

  testEmailAccount: (id: string, gmailAccessToken?: string | null) =>
    apiRequest<{ ok: boolean; message: string; account?: PublicSenderAccount }>(
      `/api/email/accounts/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        extraHeaders: gmailAccessToken ? { 'X-Gmail-Access-Token': gmailAccessToken } : {},
      }
    ),

  startMicrosoftOAuth: (accountId: string) =>
    apiRequest<{ authUrl: string; redirectUri: string; state: string }>(
      '/api/oauth/microsoft/start',
      { method: 'POST', body: JSON.stringify({ accountId }) }
    ),

  sendTestEmail: (
    payload: {
      provider: EmailProviderType;
      accountId?: string;
      to: string;
      senderName: string;
      senderEmail: string;
      subject: string;
      html: string;
      text: string;
    },
    gmailAccessToken?: string | null
  ) =>
    apiRequest<{ ok: boolean; messageId?: string; message: string }>(
      '/api/email/send-test',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        extraHeaders: gmailAccessToken ? { 'X-Gmail-Access-Token': gmailAccessToken } : {},
      }
    ),

  buildDispatchPlan: (payload: {
    totalRecipients: number;
    strategy: DispatchStrategy;
    singleAccountId?: string;
  }) =>
    apiRequest<{ plan: OrchestrationPlan }>('/api/email/dispatch/plan', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  startDispatchJob: (payload: Record<string, unknown>, gmailAccessToken?: string | null) =>
    apiRequest<{
      ok: boolean;
      jobId: string;
      total: number;
      skippedDuplicates: number;
      job: DispatchJobSnapshot;
      plan: OrchestrationPlan;
    }>('/api/email/dispatch/start', {
      method: 'POST',
      body: JSON.stringify(payload),
      extraHeaders: gmailAccessToken ? { 'X-Gmail-Access-Token': gmailAccessToken } : {},
    }),

  listDispatchJobs: (campaignId?: string, limit = 25) =>
    apiRequest<{ jobs: DispatchJobSnapshot[] }>(
      `/api/email/dispatch/jobs?${new URLSearchParams({
        ...(campaignId ? { campaignId } : {}),
        limit: String(limit),
      }).toString()}`
    ),

  getDispatchJob: (jobId: string) =>
    apiRequest<{ job: DispatchJobSnapshot; results: unknown[] }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}`
    ),

  getDispatchQueueItems: (jobId: string, status: DispatchItemStatus | 'all' = 'all') =>
    apiRequest<{ items: DispatchQueueItemView[] }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/queue?status=${encodeURIComponent(
        status
      )}`
    ),

  pauseDispatchJob: (jobId: string) =>
    apiRequest<{ ok: boolean; job: DispatchJobSnapshot }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/pause`,
      { method: 'POST' }
    ),

  resumeDispatchJob: (jobId: string, gmailAccessToken?: string | null) =>
    apiRequest<{ ok: boolean; job: DispatchJobSnapshot }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/resume`,
      {
        method: 'POST',
        extraHeaders: gmailAccessToken ? { 'X-Gmail-Access-Token': gmailAccessToken } : {},
      }
    ),

  cancelDispatchJob: (jobId: string) =>
    apiRequest<{ ok: boolean; job: DispatchJobSnapshot }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' }
    ),

  retryFailedDispatchJob: (
    jobId: string,
    includeNeedsReconciliation = false,
    gmailAccessToken?: string | null
  ) =>
    apiRequest<{ ok: boolean; retriedCount: number; job: DispatchJobSnapshot }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/retry-failed`,
      {
        method: 'POST',
        body: JSON.stringify({ includeNeedsReconciliation }),
        extraHeaders: gmailAccessToken ? { 'X-Gmail-Access-Token': gmailAccessToken } : {},
      }
    ),

  resolveUnknownDispatchItem: (jobId: string, itemId: string, resolution: 'sent' | 'retry') =>
    apiRequest<{ ok: boolean; job: DispatchJobSnapshot }>(
      `/api/email/dispatch/jobs/${encodeURIComponent(jobId)}/resolve-unknown`,
      {
        method: 'POST',
        body: JSON.stringify({ itemId, resolution }),
      }
    ),

  listDispatchLogs: (params: {
    jobId?: string;
    campaignId?: string;
    accountId?: string;
    status?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.jobId) qs.set('jobId', params.jobId);
    if (params.campaignId) qs.set('campaignId', params.campaignId);
    if (params.accountId) qs.set('accountId', params.accountId);
    if (params.status) qs.set('status', params.status);
    if (params.limit) qs.set('limit', String(params.limit));
    return apiRequest<{ logs: DispatchLogRecord[] }>(`/api/email/dispatch/logs?${qs.toString()}`);
  },
};
