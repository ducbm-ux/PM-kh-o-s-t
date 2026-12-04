export type UserRole = 'admin' | 'manager' | 'staff' | 'user';

export type DataScope = 'all' | 'department' | 'own';

export type PermissionKey =
  | 'email:view'
  | 'email:recipients'
  | 'email:compose'
  | 'email:send'
  | 'email:track'
  | 'email:reconcile'
  | 'email:remind'
  | 'email:reports'
  | 'settings:years'
  | 'settings:campaigns'
  | 'settings:recipients'
  | 'settings:system'
  | 'admin:users'
  | 'admin:roles'
  | 'admin:server_db'
  | 'admin:worker'
  | 'admin:backup'
  | 'admin:audit';

export interface RoleDefinition {
  id: string;
  code: string;
  name: string;
  description: string;
  defaultScope: DataScope;
  permissions: PermissionKey[];
  isSystem: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserProfile {
  uid: string;
  username: string;
  email: string;
  displayName: string;
  department: string;
  role: UserRole;
  roleId: string;
  roleName: string;
  permissions: PermissionKey[];
  dataScope: DataScope;
  status: 'active' | 'locked';
  mustChangePassword: boolean;
  assignedCampaignIds?: string[];
  lastLoginAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type AcademicYearStatus = 'active' | 'ended' | 'locked';

export interface AcademicYear {
  id: string;
  code: string;
  name: string;
  startDate: string;
  endDate: string;
  status: AcademicYearStatus;
  isDefault: boolean;
  notes: string;
  ownerId: string;
  department?: string;
  createdAt: string;
  updatedAt: string;
}

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'completed';

export interface EmailTemplateConfig {
  senderName: string;
  senderEmail: string;
  subject: string;
  htmlBody: string;
  signatureHtml: string;
  surveyUrlOverride?: string;
  logoUrl?: string;
  enableTrackingPixel?: boolean;
}

export interface Campaign {
  id: string;
  code: string;
  name: string;
  academicYearId: string;
  academicYearName: string;
  targetAudience: string;
  year: number;
  startDate: string;
  endDate: string;
  purpose: string;
  surveyUrl: string;
  senderProvider?: EmailProviderType;
  senderAccountId?: string;
  senderAccountEmail?: string;
  status: CampaignStatus;
  notes: string;
  ownerId: string;
  department?: string;
  collaboratorUids?: string[];
  templateRound1: EmailTemplateConfig;
  templateRound2: EmailTemplateConfig;
  createdAt: string;
  updatedAt: string;
}

export type SendStatus =
  | 'unsent'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'bounced'
  | 'pending_confirm';

export type OpenStatus = 'opened' | 'not_recorded' | 'unknown';

export type ResponseStatus =
  | 'responded'
  | 'not_responded'
  | 'manual_check'
  | 'unlisted'
  | 'duplicate_in_response';

export type ReminderStatus =
  | 'not_due'
  | 'pending_confirm'
  | 'sent'
  | 'failed'
  | 'responded_after'
  | 'not_responded_after';

export interface Recipient {
  id: string;
  campaignId: string;
  ownerId: string;
  stt: number;
  fullName: string;
  email: string;
  isValidEmail: boolean;
  department: string;
  group: string;
  notes: string;
  sendStatus1: SendStatus;
  sentAt1?: string;
  sendError1?: string;
  openStatus: OpenStatus;
  openedAt?: string;
  responseStatus: ResponseStatus;
  respondedAt?: string;
  respondedBeforeReminder?: boolean;
  manualVerified?: boolean;
  reminderStatus: ReminderStatus;
  reminderSentAt?: string;
  reminderError?: string;
  createdAt: string;
  updatedAt: string;
}

export type EmailProviderType = 'gmail_oauth' | 'smtp' | 'outlook_graph';

export type SenderProviderFamily = 'gmail' | 'outlook';

export type SenderProviderSubtype =
  | 'gmail'
  | 'google_workspace'
  | 'outlook'
  | 'microsoft_365';

export type SenderAccountConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'expired';

export interface AccountOperationalConfig {
  providerSubtype?: SenderProviderSubtype;
  isActive: boolean;
  priorityOrder: number;
  maxPerCampaign: number;
  dailyLimit: number;
  emailsPerBatch: number;
  emailDelaySec: number;
  batchCooldownSec: number;
  accountSwitchDelaySec: number;
}

export interface PublicSenderAccount extends AccountOperationalConfig {
  id: string;
  provider: SenderProviderFamily;
  authMode: EmailProviderType;
  displayName: string;
  email: string;
  isDefault: boolean;
  status: SenderAccountConnectionStatus;
  lastError?: string;
  tenantId?: string;
  clientId?: string;
  hasClientSecret?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string;
  hasSmtpPassword?: boolean;
  connectedAt?: string;
  tokenExpiresAt?: string;
  sentToday: number;
  remainingToday: number;
  rateLimitedUntil?: string;
  lastRateLimitError?: string;
  lastRateLimitedAt?: string;
  updatedAt: string;
}

export type DispatchStrategy = 'round_robin' | 'remaining_quota' | 'single';

export type DispatchJobStatus =
  | 'draft'
  | 'waiting'
  | 'queued'
  | 'running'
  | 'paused'
  | 'recovering'
  | 'completed'
  | 'stopped'
  | 'cancelled'
  | 'error';

export type DispatchItemStatus =
  | 'pending'
  | 'queued'
  | 'processing'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'retry'
  | 'bounced'
  | 'unknown'
  | 'needs_reconciliation'
  | 'cancelled';

export interface OrchestrationAccountAllocation {
  accountId: string;
  displayName: string;
  email: string;
  provider: SenderProviderFamily;
  providerSubtype?: SenderProviderSubtype;
  authMode: EmailProviderType;
  priorityOrder: number;
  status: SenderAccountConnectionStatus;
  isActive: boolean;
  eligible: boolean;
  excludedReason?: string;
  dailyLimit: number;
  maxPerCampaign: number;
  sentTodayBefore: number;
  remainingTodayBefore: number;
  plannedSendCount: number;
  projectedSentTodayAfter: number;
  projectedRemainingTodayAfter: number;
  emailsPerBatch: number;
  emailDelaySec: number;
  batchCooldownSec: number;
  accountSwitchDelaySec: number;
}

export interface OrchestrationPlan {
  strategy: DispatchStrategy;
  totalRecipients: number;
  eligibleAccountCount: number;
  allocatedCount: number;
  unallocatedCount: number;
  estimatedBatches: number;
  estimatedDurationSec: number;
  accounts: OrchestrationAccountAllocation[];
  warnings: string[];
  disclaimer: string;
}

export interface DispatchAccountLiveProgress {
  accountId: string;
  displayName: string;
  email: string;
  provider: SenderProviderFamily;
  providerSubtype?: SenderProviderSubtype;
  authMode: EmailProviderType;
  sentInJob: number;
  failedInJob: number;
  sentToday: number;
  dailyLimit: number;
  remainingToday: number;
  isActive: boolean;
  status: SenderAccountConnectionStatus;
  rateLimitedUntil?: string;
  lastRateLimitError?: string;
}

export interface DispatchJobSnapshot {
  id: string;
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  round: 1 | 2;
  strategy: DispatchStrategy;
  singleAccountId?: string;
  status: DispatchJobStatus;
  totalCount: number;
  sentCount: number;
  failedCount: number;
  retryCount: number;
  needsReconciliationCount: number;
  queuedCount: number;
  sendingCount: number;
  cancelledCount: number;
  currentAccountId?: string;
  currentAccountEmail?: string;
  currentAccountName?: string;
  currentBatchIndex: number;
  scheduleAt?: string;
  waitReason?: string;
  nextSendAt?: string;
  lastError?: string;
  subject: string;
  accountBreakdown: DispatchAccountLiveProgress[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface DispatchQueueItemView {
  id: string;
  jobId: string;
  campaignId: string;
  round: number;
  seqIndex: number;
  recipientId: string;
  recipientEmail: string;
  recipientName: string;
  recipientDept: string;
  status: DispatchItemStatus;
  assignedAccountId?: string;
  attemptCount: number;
  startedAt?: string;
  completedAt?: string;
  nextRetryAt?: string;
  messageId?: string;
  providerStatusCode?: string;
  errorMessage?: string;
}

export interface DispatchLogRecord {
  id: string;
  jobId: string;
  queueItemId: string;
  campaignId: string;
  campaignCode: string;
  round: 1 | 2;
  recipientId: string;
  recipientEmail: string;
  recipientName: string;
  senderAccountId: string;
  senderAccountEmail: string;
  senderDisplayName: string;
  provider: EmailProviderType;
  subject: string;
  status: DispatchItemStatus;
  providerStatusCode?: string;
  messageId?: string;
  errorMessage?: string;
  attemptCount: number;
  startedAt: string;
  completedAt?: string;
  retriedAt?: string;
}

export interface SendLog {
  id: string;
  campaignId: string;
  ownerId: string;
  recipientId: string;
  recipientEmail: string;
  recipientName: string;
  round: 1 | 2;
  provider: EmailProviderType;
  senderAccountId?: string;
  senderAccountEmail?: string;
  subject: string;
  status: 'sent' | 'failed' | 'bounced' | 'pending_confirm';
  messageId?: string;
  errorMessage?: string;
  sentAt: string;
  createdAt: string;
}

export interface UnlistedResponseEntry {
  fullName: string;
  email: string;
  department: string;
  respondedAt: string;
  reason: 'unlisted' | 'duplicate_in_response';
}

export interface ReconciliationRecord {
  id: string;
  campaignId: string;
  ownerId: string;
  fileName: string;
  sheetName: string;
  totalRows: number;
  matchedCount: number;
  manualCheckCount: number;
  unlistedCount: number;
  duplicateCount: number;
  unlistedEntries: UnlistedResponseEntry[];
  importedBy: string;
  createdAt: string;
}

export interface SavedEmailTemplate {
  id: string;
  name: string;
  round: 1 | 2;
  subject: string;
  htmlBody: string;
  signatureHtml: string;
  updatedAt: string;
}

export interface SystemConfig {
  organizationName: string;
  departmentName: string;
  logoDataUrl: string;
  retentionDays: number;
  savedTemplates: SavedEmailTemplate[];
  updatedAt: string;
}

export interface AuditLog {
  id: string;
  actorUid: string;
  actorUsername?: string;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  details: string;
  ipAddress?: string;
  createdAt: string;
}

export type DatabaseEngineType = 'sqlite' | 'postgresql' | 'mysql' | 'mariadb' | 'mssql';

export type DatabaseAuthMethod = 'sql' | 'windows';

export interface DbDiagnosticCheckItem {
  key:
    | 'connectivity'
    | 'authentication'
    | 'database_access'
    | 'read_write'
    | 'schema_ddl'
    | 'test_query'
    | 'server_version'
    | 'schema_sync';
  label: string;
  ok: boolean;
  detail: string;
}

export interface DbConnectionTestResult {
  ok: boolean;
  dbType: DatabaseEngineType;
  latencyMs: number;
  serverVersion?: string;
  databaseExists?: boolean;
  schemaSynced?: boolean;
  errorCode?: string;
  checks?: DbDiagnosticCheckItem[];
  tables?: string[];
  appliedMigrations?: { version: string; name: string; applied_at: string }[];
  message: string;
  details?: string;
}

export interface ServerDatabaseConfigPublic {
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
  hasDbPassword: boolean;
  dbSchema: string;
  dbSsl: boolean;
  dbTrustServerCertificate?: boolean;
  migrationsCount: number;
  latestMigration?: string;
  tables?: string[];
  updatedAt: string;
}

export interface WorkerStatusSnapshot {
  workerId: string;
  pid: number;
  status: 'active' | 'stopped' | 'stale';
  mode: 'embedded' | 'standalone';
  lastStartedAt: string;
  lastHeartbeatAt: string;
  leaseExpiresAt: string;
  lastJobAt?: string;
  lastError?: string;
  runningCampaignsCount: number;
  waitingCampaignsCount: number;
  pausedCampaignsCount: number;
  queueCounts: {
    pending: number;
    processing: number;
    retry: number;
    sent: number;
    failed: number;
    unknown: number;
    cancelled: number;
  };
  timezone: string;
  usageDateKey: string;
}

export interface WorkerLogRecord {
  id: string;
  level: 'info' | 'warn' | 'error';
  workerId: string;
  jobId?: string;
  message: string;
  details?: string;
  createdAt: string;
}

export type BackupScope = 'all' | 'business_only' | 'operations_only';
export type BackupFrequency = 'daily' | 'weekly' | 'monthly';
export type BackupJobStatus = 'idle' | 'running' | 'success' | 'failed';
export type BackupTriggerType = 'manual' | 'scheduled' | 'pre_restore';

export interface BackupHistoryRecord {
  id: string;
  fileName: string;
  fileSize: number;
  dbType: string;
  createdBy: string;
  notes: string;
  status: 'running' | 'success' | 'failed';
  triggerType: BackupTriggerType;
  scope: BackupScope;
  checksumSha256?: string;
  errorMessage?: string;
  existsOnDisk?: boolean;
  restoredAt?: string;
  createdAt: string;
}

export interface BackupConfig {
  backupDir: string;
  autoEnabled: boolean;
  frequency: BackupFrequency;
  scheduleTime: string; // HH:MM (Asia/Ho_Chi_Minh)
  weeklyDay: number; // 0 (CN) - 6 (T7)
  monthlyDay: number; // 1 - 28
  scope: BackupScope;
  retentionDays: number;
  maxRetainedBackups: number;
  autoPruneEnabled: boolean;
  lastRunAt?: string;
  lastRunStatus: BackupJobStatus;
  lastRunError?: string;
  lastScheduledKey?: string;
  updatedAt: string;
}

export interface BackupStorageInfo {
  backupDir: string;
  resolvedDir: string;
  exists: boolean;
  writable: boolean;
  writeError?: string;
  totalFiles: number;
  usedBytes: number;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  activeDbType: DatabaseEngineType;
  backupMethodLabel: string;
}

export interface BackupValidationManifest {
  format: string;
  version?: number;
  exportedAt: string;
  exportedBy: string;
  dbType: string;
  scope?: BackupScope;
  notes?: string;
  checksumSha256?: string;
  integrityStatus?: 'verified' | 'legacy_unhashed' | 'mismatch';
  counts: Record<string, number>;
}

export interface EmailAccountPublicStatus {
  preferredProvider: EmailProviderType;
  smtpConfigured: boolean;
  smtpSenderName: string;
  smtpSenderEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  hasSmtpPassword: boolean;
  gmailConnected: boolean;
  gmailEmail?: string;
  gmailDisplayName?: string;
}

export interface ColumnMapping {
  stt?: string;
  fullName?: string;
  email?: string;
  department?: string;
  group?: string;
  notes?: string;
  respondedAt?: string;
}

export type ActiveMenuKey =
  | 'dashboard'
  | 'academic_years'
  | 'campaigns'
  | 'recipients'
  | 'compose_send'
  | 'email_tracking'
  | 'reconciliation'
  | 'reports'
  | 'settings'
  | 'admin_users'
  | 'admin_server_db'
  | 'admin_worker'
  | 'admin_backup';

export type ComposeSubTab =
  | 'account'
  | 'compose_r1'
  | 'send_r1'
  | 'compose_r2'
  | 'filter_unresponded'
  | 'send_r2'
  | 'track_r2';
