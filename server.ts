import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import {
  buildMicrosoftAuthorizeUrl,
  classifyMicrosoftGraphError,
  normalizeAccountOperationalConfig,
  OUTLOOK_LEAST_PRIVILEGE_SCOPES,
  toPublicSenderAccount,
  validateOutlookAccountInput,
  type ServerSenderAccountRecord,
} from './src/utils/emailProviders';
import { buildOrchestrationPlan } from './src/utils/orchestrator';
import { ALL_PERMISSIONS } from './src/utils/permissions';
import { InternalDb } from './src/server/internalDb';
import { OrchestratorDb } from './src/server/orchestratorDb';
import { DispatchEngine } from './src/server/dispatchEngine';
import { EmailWorkerService } from './src/server/workerCore';
import {
  createAuthMiddleware,
  extractSessionToken,
  SESSION_COOKIE_NAME,
  type AuthedRequest,
} from './src/server/authMiddleware';
import {
  createSmtpTransporter,
  createSmtpTransporterForAccount,
  ensureValidMicrosoftAccessToken,
  executeServerEmailTransport,
  loadEncryptedAccountsVault,
  loadEncryptedVault,
  refreshMicrosoftAccessToken,
  resolveMicrosoftAppCredentials,
  saveEncryptedAccountsVault,
  saveEncryptedVault,
  sendViaGmailApi,
  sendViaMicrosoftGraph,
  updateStoredAccount,
} from './src/server/emailVaultAndTransport';
import {
  disconnectExternalDatabase,
  initializeExternalDatabase,
  saveServerDbConfigWithTestAndRollback,
  testDatabaseConnection,
} from './src/server/dbConnector';
import { sharedMssqlPoolManager } from './src/server/mssqlConnector';
import {
  createServerBackup,
  inspectBackupStorage,
  pruneExpiredBackups,
  resolveSafeBackupDirectory,
  resolveSafeBackupPath,
  restoreBackupArchive,
  validateBackupArchive,
} from './src/server/backupManager';
import type { BackupScope, PermissionKey } from './src/types/survey';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// Transparent 1x1 GIF bytes
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

const SmtpConfigSchema = z.object({
  preferredProvider: z.enum(['gmail_oauth', 'smtp']),
  senderName: z.string().min(1).max(150),
  senderEmail: z.string().email().max(200),
  host: z.string().max(200).default('smtp.gmail.com'),
  port: z.number().int().min(1).max(65535).default(465),
  secure: z.boolean().default(true),
  user: z.string().max(200).default(''),
  password: z.string().max(500).optional(),
});

const SenderAccountUpsertSchema = z.object({
  id: z.string().max(128).optional(),
  provider: z.enum(['gmail', 'outlook']),
  providerSubtype: z
    .enum(['gmail', 'google_workspace', 'outlook', 'microsoft_365'])
    .optional(),
  authMode: z.enum(['gmail_oauth', 'smtp', 'outlook_graph']),
  displayName: z.string().min(1).max(150),
  email: z.string().email().max(200),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  priorityOrder: z.number().int().min(1).max(999).optional(),
  maxPerCampaign: z.number().int().min(1).max(100000).optional(),
  dailyLimit: z.number().int().min(1).max(100000).optional(),
  emailsPerBatch: z.number().int().min(1).max(500).optional(),
  emailDelaySec: z.number().min(0).max(3600).optional(),
  batchCooldownSec: z.number().min(0).max(7200).optional(),
  accountSwitchDelaySec: z.number().min(0).max(3600).optional(),
  tenantId: z.string().max(120).optional(),
  clientId: z.string().max(150).optional(),
  clientSecret: z.string().max(500).optional(),
  smtpHost: z.string().max(200).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().max(200).optional(),
  smtpPassword: z.string().max(500).optional(),
});

const AttachmentSchema = z.object({
  filename: z.string().min(1).max(200),
  contentBase64: z.string().max(7_000_000),
  contentType: z.string().max(150).default('application/octet-stream'),
});

const DispatchPlanSchema = z.object({
  totalRecipients: z.number().int().min(0).max(50000),
  strategy: z.enum(['round_robin', 'remaining_quota', 'single']),
  singleAccountId: z.string().max(128).optional(),
  gmailSessionConnected: z.boolean().optional(),
});

const DispatchStartSchema = z.object({
  campaignId: z.string().min(1).max(128),
  campaignCode: z.string().max(64).optional(),
  campaignName: z.string().min(1).max(250),
  surveyUrl: z.string().max(500).default(''),
  round: z.union([z.literal(1), z.literal(2)]),
  strategy: z.enum(['round_robin', 'remaining_quota', 'single']).default('round_robin'),
  singleAccountId: z.string().max(128).optional(),
  scheduleAt: z.string().max(64).optional(),
  allowResendSent: z.boolean().optional(),
  template: z.object({
    senderName: z.string().min(1).max(150),
    senderEmail: z.string().max(200).default(''),
    subject: z.string().min(1).max(300),
    htmlBody: z.string().min(1).max(100000),
    signatureHtml: z.string().max(30000).default(''),
    enableTrackingPixel: z.boolean().default(true),
  }),
  recipients: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        fullName: z.string().min(1).max(200),
        email: z.string().email().max(200),
        department: z.string().max(200).default(''),
      })
    )
    .min(1)
    .max(5000),
  attachments: z.array(AttachmentSchema).max(3).optional(),
});

export interface AppServerInstance {
  app: express.Express;
  internalDb: InternalDb;
  orchestratorDb: OrchestratorDb;
  dispatchEngine: DispatchEngine;
  workerService: EmailWorkerService;
  shutdown: () => void;
}

export function createConfiguredServer(options: {
  dbPath?: string;
  enableEmbeddedWorker?: boolean;
  seedSampleQaData?: boolean;
} = {}): AppServerInstance {
  const internalDb = new InternalDb(options.dbPath, {
    seedSampleQaData: options.seedSampleQaData ?? true,
  });
  internalDb.ensureEnvBootstrapAdmin();

  const orchestratorDb = new OrchestratorDb(internalDb.db);
  const { applyCorsHeaders, requireAuth, requirePermission } = createAuthMiddleware(internalDb);

  const dispatchEngine = new DispatchEngine({
    db: orchestratorDb,
    getAccounts: () => loadEncryptedAccountsVault().accounts,
    updateAccountStatus: (accountId, patch) => {
      updateStoredAccount(accountId, (acc) => ({
        ...acc,
        status: patch.status ?? acc.status,
        lastError: patch.lastError,
        updatedAt: new Date().toISOString(),
      }));
    },
    onTrackingTokenCreated: (entry) => {
      internalDb.createTrackingToken(entry);
    },
    onItemOutcome: (ev) => {
      internalDb.syncRecipientSendOutcome({
        campaignId: ev.campaignId,
        recipientId: ev.recipientId,
        round: ev.round,
        status: ev.status,
        sentAt: ev.sentAt,
        errorMessage: ev.errorMessage,
        provider: ev.provider,
        accountId: ev.accountId,
        accountEmail: ev.accountEmail,
        subject: ev.subject,
        messageId: ev.messageId,
        ownerId: ev.ownerUid,
      });
    },
    onWorkerEvent: (level, jobId, message) => {
      internalDb.addWorkerLog({
        level,
        workerId: `web_pid_${process.pid}`,
        jobId,
        message,
      });
    },
    transport: (payload) => executeServerEmailTransport(payload),
  });

  const embeddedEnabled =
    options.enableEmbeddedWorker ?? process.env.EMBEDDED_WORKER !== 'false';
  const workerService = new EmailWorkerService({
    mode: 'embedded',
    internalDb,
    orchestratorDb,
    engine: dispatchEngine,
  });

  if (embeddedEnabled) {
    workerService.start();
  }

  const app = express();
  app.set('trust proxy', true);
  app.use(applyCorsHeaders);
  app.use(express.json({ limit: '12mb' }));

  function resolvePublicBaseUrl(req?: Request): string {
    const srvCfg = internalDb.getServerDbConfigInternal();
    const configured = srvCfg.publicDomain || process.env.APP_URL;
    if (configured && configured !== 'MY_APP_URL' && /^https?:\/\//i.test(configured)) {
      return configured.replace(/\/$/, '');
    }
    if (req) {
      return `${req.protocol}://${req.get('host')}`;
    }
    return `http://localhost:${PORT}`;
  }

  function getMicrosoftRedirectUri(req?: Request): string {
    return `${resolvePublicBaseUrl(req)}/api/oauth/microsoft/callback`;
  }

  interface PendingMicrosoftOAuthState {
    accountId: string;
    ownerUid: string;
    tenantId: string;
    redirectUri: string;
    expiresAt: number;
  }
  const pendingMicrosoftOAuthStates = new Map<string, PendingMicrosoftOAuthState>();
  const pruneExpiredOAuthStates = () => {
    const now = Date.now();
    for (const [k, v] of pendingMicrosoftOAuthStates.entries()) {
      if (v.expiresAt <= now) pendingMicrosoftOAuthStates.delete(k);
    }
  };

  function setSessionCookie(res: Response, req: Request, token: string, expiresAt: string): void {
    const isHttps =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').includes('https') ||
      resolvePublicBaseUrl(req).startsWith('https://');
    const maxAgeSec = Math.max(60, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
      isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(res: Response, req: Request): void {
    const isHttps =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').includes('https') ||
      resolvePublicBaseUrl(req).startsWith('https://');
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'Max-Age=0',
      isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function canAccessCampaign(req: AuthedRequest, campaignId: string): boolean {
    const user = req.authUser;
    if (!user) return false;
    if (user.role === 'admin' || user.dataScope === 'all') return true;
    const allowed = internalDb.listCampaignsForUser(user);
    return allowed.some((c) => c.id === campaignId);
  }

  // Brute-force login rate limiter (sliding window per IP + username)
  const LOGIN_WINDOW_MS = 5 * 60 * 1000;
  const LOGIN_MAX_FAILURES = Math.max(3, Number(process.env.LOGIN_RATE_LIMIT_MAX || 10));
  const failedLoginAttempts = new Map<string, number[]>();
  const getLoginAttemptKey = (ip: string | undefined, username: string) =>
    `${ip || 'unknown'}:${username.trim().toLowerCase()}`;
  const getRemainingBlockSec = (key: string): number => {
    const now = Date.now();
    const recent = (failedLoginAttempts.get(key) || []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
    if (recent.length === 0) {
      failedLoginAttempts.delete(key);
      return 0;
    }
    failedLoginAttempts.set(key, recent);
    if (recent.length < LOGIN_MAX_FAILURES) return 0;
    const oldest = recent[0];
    return Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - oldest)) / 1000));
  };
  const recordFailedLogin = (key: string) => {
    const now = Date.now();
    const recent = (failedLoginAttempts.get(key) || []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
    recent.push(now);
    failedLoginAttempts.set(key, recent);
  };

  // ==================== HEALTH & AUTHENTICATION ====================

  app.get('/api/health', (_req, res) => {
    const worker = workerService.getStatusSnapshot();
    const srvCfg = internalDb.getServerDbConfigInternal();
    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      workerStatus: worker.status,
      needsBootstrap: internalDb.countAdminUsers() === 0,
      activeRuntimeDb: 'sqlite',
      configuredDbType: srvCfg.dbType,
    });
  });

  app.get('/api/auth/bootstrap-status', (req, res) => {
    const { token } = extractSessionToken(req);
    const user = token ? internalDb.verifySessionToken(token) : null;
    res.json({
      needsBootstrap: internalDb.countAdminUsers() === 0,
      hasEnvBootstrap: Boolean(process.env.ADMIN_INIT_USERNAME && process.env.ADMIN_INIT_PASSWORD),
      authenticated: Boolean(user),
      user: user ?? null,
    });
  });

  app.post('/api/auth/bootstrap-admin', (req, res) => {
    if (internalDb.countAdminUsers() > 0) {
      res.status(409).json({
        error: 'Hệ thống đã có tài khoản Quản trị viên. Không thể khởi tạo lại qua endpoint này.',
      });
      return;
    }

    const schema = z.object({
      username: z
        .string()
        .min(3)
        .max(60)
        .regex(/^[a-zA-Z0-9._-]+$/, 'Tên đăng nhập chỉ gồm chữ, số, dấu chấm, gạch dưới hoặc gạch ngang.'),
      fullName: z.string().min(2).max(150),
      email: z.string().email().max(200),
      department: z.string().max(200).default('Phòng Đảm bảo chất lượng'),
      password: z.string().min(8, 'Mật khẩu quản trị viên phải có ít nhất 8 ký tự.').max(200),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Thông tin khởi tạo quản trị viên không hợp lệ.',
      });
      return;
    }

    try {
      const admin = internalDb.createUser({
        username: parsed.data.username,
        fullName: parsed.data.fullName,
        email: parsed.data.email,
        department: parsed.data.department,
        roleId: 'role_admin',
        dataScope: 'all',
        password: parsed.data.password,
        mustChangePassword: false,
      });
      const session = internalDb.createSession(admin.uid, undefined, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      internalDb.addAuditLog({
        actorUid: admin.uid,
        actorUsername: admin.username,
        actorEmail: admin.email,
        action: 'BOOTSTRAP_FIRST_ADMIN',
        targetType: 'users',
        targetId: admin.uid,
        details: `Khởi tạo tài khoản Quản trị viên đầu tiên (${admin.username})`,
        ipAddress: req.ip,
      });
      setSessionCookie(res, req, session.token, session.expiresAt);
      res.json({
        ok: true,
        token: session.token,
        expiresAt: session.expiresAt,
        user: admin,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Không thể khởi tạo tài khoản quản trị viên.',
      });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    if (internalDb.countAdminUsers() === 0) {
      res.status(412).json({
        code: 'NEEDS_BOOTSTRAP',
        error: 'Hệ thống chưa có Quản trị viên đầu tiên. Vui lòng hoàn tất bước khởi tạo tài khoản Quản trị viên.',
      });
      return;
    }

    const schema = z.object({
      username: z.string().min(1).max(150),
      password: z.string().min(1).max(200),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.' });
      return;
    }

    const loginKey = getLoginAttemptKey(req.ip, parsed.data.username);
    const retryAfterSec = getRemainingBlockSec(loginKey);
    if (retryAfterSec > 0) {
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${retryAfterSec} giây.`,
      });
      return;
    }

    const result = internalDb.authenticateUser(parsed.data.username, parsed.data.password);
    if (result.ok === false) {
      recordFailedLogin(loginKey);
      internalDb.addAuditLog({
        actorUid: 'anonymous',
        actorUsername: parsed.data.username,
        actorEmail: '',
        action: 'LOGIN_FAILED',
        targetType: 'auth',
        targetId: parsed.data.username,
        details: result.error,
        ipAddress: req.ip,
      });
      res.status(401).json({ error: result.error });
      return;
    }
    failedLoginAttempts.delete(loginKey);

    const session = internalDb.createSession(result.user.uid, undefined, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    internalDb.addAuditLog({
      actorUid: result.user.uid,
      actorUsername: result.user.username,
      actorEmail: result.user.email,
      action: 'LOGIN_SUCCESS',
      targetType: 'auth',
      targetId: result.user.uid,
      details: `Đăng nhập thành công (${result.user.roleName})`,
      ipAddress: req.ip,
    });
    setSessionCookie(res, req, session.token, session.expiresAt);
    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: result.user,
    });
  });

  app.post('/api/auth/logout', requireAuth({ allowMustChangePassword: true }), (req: AuthedRequest, res) => {
    if (req.sessionToken) {
      internalDb.revokeSessionToken(req.sessionToken);
    }
    if (req.authUser) {
      internalDb.addAuditLog({
        actorUid: req.authUser.uid,
        actorUsername: req.authUser.username,
        actorEmail: req.authUser.email,
        action: 'LOGOUT',
        targetType: 'auth',
        targetId: req.authUser.uid,
        details: 'Đăng xuất phiên làm việc',
        ipAddress: req.ip,
      });
    }
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth({ allowMustChangePassword: true }), (req: AuthedRequest, res) => {
    res.json({ user: req.authUser });
  });

  app.post(
    '/api/auth/change-password',
    requireAuth({ allowMustChangePassword: true }),
    (req: AuthedRequest, res) => {
      const schema = z.object({
        currentPassword: z.string().min(1).max(200),
        newPassword: z.string().min(8, 'Mật khẩu mới phải có ít nhất 8 ký tự.').max(200),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Thông tin đổi mật khẩu không hợp lệ.',
        });
        return;
      }

      const user = req.authUser!;
      if (!internalDb.verifyUserPassword(user.uid, parsed.data.currentPassword)) {
        res.status(400).json({ error: 'Mật khẩu hiện tại không chính xác.' });
        return;
      }
      if (parsed.data.currentPassword === parsed.data.newPassword) {
        res.status(400).json({ error: 'Mật khẩu mới không được trùng mật khẩu hiện tại.' });
        return;
      }

      const updated = internalDb.updateUser(user.uid, {
        newPassword: parsed.data.newPassword,
        mustChangePassword: false,
      });
      internalDb.addAuditLog({
        actorUid: user.uid,
        actorUsername: user.username,
        actorEmail: user.email,
        action: 'CHANGE_PASSWORD',
        targetType: 'users',
        targetId: user.uid,
        details: 'Người dùng tự thay đổi mật khẩu đăng nhập',
        ipAddress: req.ip,
      });
      res.json({ ok: true, user: updated, message: 'Đã đổi mật khẩu thành công.' });
    }
  );

  // ==================== ADMIN: USERS, ROLES, AUDIT ====================

  app.get('/api/admin/users', requireAuth(), requirePermission('admin:users'), (_req, res) => {
    res.json({
      users: internalDb.listUsers(),
      roles: internalDb.listRoles(),
      allPermissions: ALL_PERMISSIONS,
    });
  });

  app.post('/api/admin/users', requireAuth(), requirePermission('admin:users'), (req: AuthedRequest, res) => {
    const schema = z.object({
      username: z
        .string()
        .min(3)
        .max(60)
        .regex(/^[a-zA-Z0-9._-]+$/),
      fullName: z.string().min(2).max(150),
      email: z.string().email().max(200),
      department: z.string().max(200).default(''),
      roleId: z.string().min(1).max(64),
      dataScope: z.enum(['all', 'department', 'own']).optional(),
      customPermissions: z.array(z.string()).nullable().optional(),
      assignedCampaignIds: z.array(z.string()).optional(),
      password: z.string().min(8).max(200),
      mustChangePassword: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Dữ liệu tạo tài khoản không hợp lệ.', details: parsed.error.flatten() });
      return;
    }

    try {
      const created = internalDb.createUser({
        ...parsed.data,
        customPermissions: parsed.data.customPermissions as PermissionKey[] | null | undefined,
      });
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'CREATE_USER',
        targetType: 'users',
        targetId: created.uid,
        details: `Tạo tài khoản ${created.username} (${created.roleName}, phạm vi ${created.dataScope})`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, user: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Không thể tạo người dùng.' });
    }
  });

  app.put('/api/admin/users/:id', requireAuth(), requirePermission('admin:users'), (req: AuthedRequest, res) => {
    const schema = z.object({
      fullName: z.string().min(2).max(150).optional(),
      email: z.string().email().max(200).optional(),
      department: z.string().max(200).optional(),
      roleId: z.string().min(1).max(64).optional(),
      dataScope: z.enum(['all', 'department', 'own']).optional(),
      customPermissions: z.array(z.string()).nullable().optional(),
      assignedCampaignIds: z.array(z.string()).optional(),
      mustChangePassword: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Dữ liệu cập nhật tài khoản không hợp lệ.' });
      return;
    }

    if (req.params.id === req.authUser!.uid && parsed.data.roleId && parsed.data.roleId !== 'role_admin') {
      res.status(400).json({ error: 'Không thể tự hạ quyền Quản trị viên của chính bạn.' });
      return;
    }

    const targetBeforeUpdate = internalDb.getUserById(req.params.id);
    if (
      targetBeforeUpdate &&
      targetBeforeUpdate.role === 'admin' &&
      targetBeforeUpdate.status === 'active' &&
      parsed.data.roleId &&
      parsed.data.roleId !== 'role_admin' &&
      internalDb.countActiveAdminUsers() <= 1
    ) {
      res.status(400).json({ error: 'Không thể hạ quyền Quản trị viên đang hoạt động cuối cùng của hệ thống.' });
      return;
    }

    try {
      const updated = internalDb.updateUser(req.params.id, {
        ...parsed.data,
        customPermissions: parsed.data.customPermissions as PermissionKey[] | null | undefined,
      });
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'UPDATE_USER',
        targetType: 'users',
        targetId: updated.uid,
        details: `Cập nhật phân quyền tài khoản ${updated.username} -> ${updated.roleName}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Lỗi cập nhật người dùng.' });
    }
  });

  app.post(
    '/api/admin/users/:id/reset-password',
    requireAuth(),
    requirePermission('admin:users'),
    (req: AuthedRequest, res) => {
      const schema = z.object({
        newPassword: z.string().min(8).max(200),
        mustChangePassword: z.boolean().default(true),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Mật khẩu đặt lại phải dài tối thiểu 8 ký tự.' });
        return;
      }
      try {
        const updated = internalDb.updateUser(req.params.id, {
          newPassword: parsed.data.newPassword,
          mustChangePassword: parsed.data.mustChangePassword,
        });
        internalDb.revokeAllUserSessions(updated.uid);
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'RESET_USER_PASSWORD',
          targetType: 'users',
          targetId: updated.uid,
          details: `Đặt lại mật khẩu cho tài khoản ${updated.username} (bắt buộc đổi khi đăng nhập: ${parsed.data.mustChangePassword ? 'Có' : 'Không'})`,
          ipAddress: req.ip,
        });
        res.json({ ok: true, user: updated });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Không thể đặt lại mật khẩu.' });
      }
    }
  );

  app.post(
    '/api/admin/users/:id/toggle-lock',
    requireAuth(),
    requirePermission('admin:users'),
    (req: AuthedRequest, res) => {
      if (req.params.id === req.authUser!.uid) {
        res.status(400).json({ error: 'Không thể tự khóa tài khoản đang đăng nhập.' });
        return;
      }
      const target = internalDb.getUserById(req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
        return;
      }
      const nextStatus = target.status === 'active' ? 'locked' : 'active';
      if (
        nextStatus === 'locked' &&
        target.role === 'admin' &&
        internalDb.countActiveAdminUsers() <= 1
      ) {
        res.status(400).json({ error: 'Không thể khóa Quản trị viên đang hoạt động cuối cùng của hệ thống.' });
        return;
      }
      const updated = internalDb.updateUser(target.uid, { status: nextStatus });
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: nextStatus === 'locked' ? 'LOCK_USER' : 'UNLOCK_USER',
        targetType: 'users',
        targetId: updated.uid,
        details: `${nextStatus === 'locked' ? 'Khóa' : 'Mở khóa'} tài khoản ${updated.username}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, user: updated });
    }
  );

  app.get('/api/admin/roles', requireAuth(), requirePermission('admin:roles'), (_req, res) => {
    res.json({ roles: internalDb.listRoles(), allPermissions: ALL_PERMISSIONS });
  });

  app.post('/api/admin/roles', requireAuth(), requirePermission('admin:roles'), (req: AuthedRequest, res) => {
    const schema = z.object({
      id: z.string().max(64).optional(),
      code: z.string().min(2).max(50),
      name: z.string().min(2).max(150),
      description: z.string().max(300).default(''),
      defaultScope: z.enum(['all', 'department', 'own']),
      permissions: z.array(z.string()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Thông tin vai trò không hợp lệ.' });
      return;
    }
    const saved = internalDb.upsertRole({
      ...parsed.data,
      permissions: parsed.data.permissions as PermissionKey[],
    });
    internalDb.addAuditLog({
      actorUid: req.authUser!.uid,
      actorUsername: req.authUser!.username,
      actorEmail: req.authUser!.email,
      action: 'UPSERT_ROLE',
      targetType: 'roles',
      targetId: saved.id,
      details: `Cập nhật nhóm quyền ${saved.name} (${saved.permissions.length} quyền)`,
      ipAddress: req.ip,
    });
    res.json({ ok: true, role: saved, roles: internalDb.listRoles() });
  });

  app.get('/api/admin/audit-logs', requireAuth(), requirePermission('admin:audit'), (req, res) => {
    const limit = Number(req.query.limit || 150);
    res.json({ logs: internalDb.listAuditLogs({ limit }) });
  });

  // ==================== ADMIN: SERVER & DATABASE CONFIG ====================

  app.get(
    '/api/admin/server-db/config',
    requireAuth(),
    requirePermission('admin:server_db'),
    (_req, res) => {
      const internal = internalDb.getServerDbConfigInternal();
      const { dbPasswordPlain: _secret, ...publicCfg } = internal;
      res.json({
        config: publicCfg,
        migrations: internalDb.getAppliedMigrations(),
        tables: internalDb.listTables(),
      });
    }
  );

  app.post(
    '/api/admin/server-db/test',
    requireAuth(),
    requirePermission('admin:server_db'),
    async (req: AuthedRequest, res) => {
      const schema = z.object({
        dbType: z.enum(['sqlite', 'postgresql', 'mysql', 'mariadb', 'mssql']),
        sqlitePath: z.string().max(255).optional(),
        dbHost: z.string().max(200).optional(),
        dbPort: z.number().int().min(1).max(65535).optional(),
        dbInstance: z.string().max(128).optional(),
        dbName: z.string().max(128).optional(),
        dbAuthType: z.enum(['sql', 'windows']).optional(),
        dbUser: z.string().max(128).optional(),
        dbPassword: z.string().max(500).optional(),
        dbSchema: z.string().max(64).optional(),
        dbSsl: z.boolean().optional(),
        dbTrustServerCertificate: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: 'Thông số kết nối CSDL không hợp lệ.' });
        return;
      }

      const prev = internalDb.getServerDbConfigInternal();
      const testCfg = {
        ...prev,
        ...parsed.data,
        dbPasswordPlain:
          parsed.data.dbPassword && parsed.data.dbPassword.length > 0
            ? parsed.data.dbPassword
            : prev.dbPasswordPlain,
      };
      const result = await testDatabaseConnection(testCfg);
      res.status(result.ok ? 200 : 400).json({
        ...result,
        details: result,
      });
    }
  );

  app.post(
    '/api/admin/server-db/config',
    requireAuth(),
    requirePermission('admin:server_db'),
    async (req: AuthedRequest, res) => {
      const schema = z.object({
        serverName: z.string().min(2).max(200),
        serverHost: z.string().min(1).max(120),
        publicDomain: z.string().min(1).max(255),
        port: z.number().int().min(1).max(65535),
        apiBaseUrl: z.string().min(1).max(255),
        corsOrigins: z.string().max(1000).default(''),
        timezone: z.string().max(64).default('Asia/Ho_Chi_Minh'),
        dbType: z.enum(['sqlite', 'postgresql', 'mysql', 'mariadb', 'mssql']),
        sqlitePath: z.string().max(255).default('.data/app.db'),
        dbHost: z.string().max(200).default('127.0.0.1'),
        dbPort: z.number().int().min(1).max(65535).default(5432),
        dbInstance: z.string().max(128).default(''),
        dbName: z.string().max(128).default('qa_email_survey'),
        dbAuthType: z.enum(['sql', 'windows']).default('sql'),
        dbUser: z.string().max(128).default(''),
        dbPassword: z.string().max(500).optional(),
        dbSchema: z.string().max(64).default('public'),
        dbSsl: z.boolean().default(false),
        dbTrustServerCertificate: z.boolean().default(false),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Thông số cấu hình Server & Database không hợp lệ.' });
        return;
      }

      const outcome = await saveServerDbConfigWithTestAndRollback(internalDb, {
        ...parsed.data,
        dbPasswordPlain: parsed.data.dbPassword,
      });

      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: outcome.ok ? 'SAVE_SERVER_DB_CONFIG' : 'SAVE_SERVER_DB_CONFIG_ROLLBACK',
        targetType: 'server_db_config',
        targetId: 'default',
        details: outcome.message,
        ipAddress: req.ip,
      });

      const { dbPasswordPlain: _secret, ...publicCfg } = outcome.config;
      if (!outcome.ok) {
        res.status(400).json({
          ok: false,
          rolledBack: outcome.rolledBack,
          testResult: outcome.testResult,
          details: outcome.testResult,
          config: publicCfg,
          error: outcome.message,
        });
        return;
      }
      res.json({
        ok: true,
        testResult: outcome.testResult,
        config: publicCfg,
        message: outcome.message,
      });
    }
  );

  app.post(
    '/api/admin/server-db/init-db',
    requireAuth(),
    requirePermission('admin:server_db'),
    async (req: AuthedRequest, res) => {
      const prev = internalDb.getServerDbConfigInternal();
      const body = req.body || {};
      const targetCfg = {
        ...prev,
        dbType: body.dbType || prev.dbType,
        sqlitePath: body.sqlitePath ?? prev.sqlitePath,
        dbHost: body.dbHost ?? prev.dbHost,
        dbPort: body.dbPort ? Number(body.dbPort) : prev.dbPort,
        dbInstance: body.dbInstance ?? prev.dbInstance,
        dbName: body.dbName ?? prev.dbName,
        dbAuthType: body.dbAuthType === 'windows' ? ('windows' as const) : body.dbAuthType === 'sql' ? ('sql' as const) : prev.dbAuthType,
        dbUser: body.dbUser ?? prev.dbUser,
        dbSchema: body.dbSchema ?? prev.dbSchema,
        dbSsl: typeof body.dbSsl === 'boolean' ? body.dbSsl : prev.dbSsl,
        dbTrustServerCertificate:
          typeof body.dbTrustServerCertificate === 'boolean'
            ? body.dbTrustServerCertificate
            : prev.dbTrustServerCertificate,
        dbPasswordPlain:
          body.dbPassword && String(body.dbPassword).length > 0
            ? String(body.dbPassword)
            : prev.dbPasswordPlain,
      };
      const initResult = await initializeExternalDatabase(targetCfg, internalDb);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'INIT_DATABASE_SCHEMA',
        targetType: 'database',
        targetId: targetCfg.dbType,
        details: initResult.message,
        ipAddress: req.ip,
      });
      res.status(initResult.ok ? 200 : 400).json({
        ...initResult,
        migrations: initResult.appliedMigrations || internalDb.getAppliedMigrations(),
      });
    }
  );

  app.post(
    '/api/admin/server-db/disconnect',
    requireAuth(),
    requirePermission('admin:server_db'),
    async (req: AuthedRequest, res) => {
      const outcome = await disconnectExternalDatabase(internalDb);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'DISCONNECT_EXTERNAL_DATABASE',
        targetType: 'server_db_config',
        targetId: 'default',
        details: outcome.message,
        ipAddress: req.ip,
      });
      const { dbPasswordPlain: _secret, ...publicCfg } = outcome.config;
      res.json({
        ok: true,
        config: publicCfg,
        migrations: internalDb.getAppliedMigrations(),
        tables: internalDb.listTables(),
        message: outcome.message,
      });
    }
  );

  // ==================== ADMIN: WORKER MONITORING ====================

  app.get('/api/admin/worker/status', requireAuth(), requirePermission('admin:worker'), (_req, res) => {
    res.json({
      worker: workerService.getStatusSnapshot(),
      logs: internalDb.listWorkerLogs(100),
    });
  });

  app.post(
    '/api/admin/worker/health-check',
    requireAuth(),
    requirePermission('admin:worker'),
    (_req, res) => {
      const check = workerService.runHealthCheck();
      res.json({
        ...check,
        logs: internalDb.listWorkerLogs(100),
      });
    }
  );

  app.get('/api/admin/worker/logs', requireAuth(), requirePermission('admin:worker'), (req, res) => {
    res.json({
      logs: internalDb.listWorkerLogs(Number(req.query.limit || 150)),
    });
  });

  // ==================== ADMIN: BACKUP & RESTORE ====================

  const buildBackupDashboardPayload = () => {
    const config = internalDb.getBackupConfig();
    const storage = inspectBackupStorage(internalDb, config.backupDir);
    const backups = internalDb.listBackupHistory(100).map((b) => {
      let existsOnDisk = false;
      try {
        const p = resolveSafeBackupPath(b.fileName, config.backupDir);
        existsOnDisk = fs.existsSync(p);
      } catch {
        existsOnDisk = false;
      }
      return { ...b, existsOnDisk };
    });
    const backupAuditLogs = internalDb.listBackupAuditLogs(100);
    return { backups, config, storage, backupAuditLogs };
  };

  app.get('/api/admin/backups', requireAuth(), requirePermission('admin:backup'), (_req, res) => {
    res.json(buildBackupDashboardPayload());
  });

  app.get(
    '/api/admin/backups/config',
    requireAuth(),
    requirePermission('admin:backup'),
    (_req, res) => {
      const config = internalDb.getBackupConfig();
      const storage = inspectBackupStorage(internalDb, config.backupDir);
      res.json({ config, storage });
    }
  );

  app.put(
    '/api/admin/backups/config',
    requireAuth(),
    requirePermission('admin:backup'),
    (req: AuthedRequest, res) => {
      const schema = z.object({
        backupDir: z.string().trim().min(1, 'Đường dẫn thư mục sao lưu không được để trống.').max(300),
        autoEnabled: z.boolean(),
        frequency: z.enum(['daily', 'weekly', 'monthly']),
        scheduleTime: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Giờ chạy phải theo định dạng HH:MM (00:00 - 23:59).'),
        weeklyDay: z.number().int().min(0).max(6),
        monthlyDay: z.number().int().min(1).max(28),
        scope: z.enum(['all', 'business_only', 'operations_only']),
        retentionDays: z.number().int().min(1).max(3650),
        maxRetainedBackups: z.number().int().min(1).max(500),
        autoPruneEnabled: z.boolean(),
        confirmAutoPrune: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Cấu hình sao lưu không hợp lệ.' });
        return;
      }

      const currentCfg = internalDb.getBackupConfig();
      if (parsed.data.autoPruneEnabled && !currentCfg.autoPruneEnabled && parsed.data.confirmAutoPrune !== true) {
        res.status(400).json({
          error: 'Vui lòng xác nhận cảnh báo trước khi bật tự động dọn bản sao lưu cũ theo chính sách lưu trữ.',
        });
        return;
      }

      try {
        resolveSafeBackupDirectory(parsed.data.backupDir);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Đường dẫn thư mục sao lưu không hợp lệ.',
        });
        return;
      }

      const storageCheck = inspectBackupStorage(internalDb, parsed.data.backupDir);
      if (!storageCheck.writable) {
        res.status(400).json({
          error:
            storageCheck.writeError ||
            'Không thể ghi vào thư mục sao lưu trên máy chủ. Vui lòng kiểm tra phân quyền hệ thống tệp.',
        });
        return;
      }

      const { confirmAutoPrune: _confirm, ...configPatch } = parsed.data;
      const saved = internalDb.saveBackupConfig(configPatch);
      const storage = inspectBackupStorage(internalDb, saved.backupDir);

      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'UPDATE_BACKUP_CONFIG',
        targetType: 'backup_config',
        targetId: 'default',
        details: `Cập nhật cấu hình sao lưu: dir="${saved.backupDir}", auto=${saved.autoEnabled ? 'bật' : 'tắt'} (${saved.frequency} ${saved.scheduleTime}), phạm vi=${saved.scope}, lưu tối đa=${saved.retentionDays} ngày / ${saved.maxRetainedBackups} bản, autoPrune=${saved.autoPruneEnabled ? 'bật' : 'tắt'}.`,
        ipAddress: req.ip,
      });

      res.json({
        ok: true,
        config: saved,
        storage,
        backupAuditLogs: internalDb.listBackupAuditLogs(100),
        message: 'Đã lưu cấu hình lưu trữ và lịch sao lưu tự động trên máy chủ.',
      });
    }
  );

  app.post(
    '/api/admin/backups/create',
    requireAuth(),
    requirePermission('admin:backup'),
    async (req: AuthedRequest, res) => {
      const scopeRaw = req.body?.scope;
      let scope: BackupScope | undefined;
      if (scopeRaw !== undefined) {
        if (scopeRaw !== 'all' && scopeRaw !== 'business_only' && scopeRaw !== 'operations_only') {
          res.status(400).json({ error: 'Phạm vi dữ liệu sao lưu không hợp lệ.' });
          return;
        }
        scope = scopeRaw;
      }

      try {
        const notes = String(req.body?.notes || '').trim();
        const record = await createServerBackup(internalDb, {
          createdBy: req.authUser!.username,
          notes,
          scope,
          triggerType: 'manual',
        });
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'CREATE_BACKUP',
          targetType: 'backup',
          targetId: record.fileName,
          details: `Tạo bản sao lưu thủ công ${record.fileName} (phạm vi: ${record.scope}, động cơ: ${record.dbType}, kích thước: ${record.fileSize} bytes)`,
          ipAddress: req.ip,
        });
        res.json({
          ok: true,
          backup: record,
          ...buildBackupDashboardPayload(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Tạo bản sao lưu thất bại.';
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'CREATE_BACKUP_FAILED',
          targetType: 'backup',
          targetId: 'manual',
          details: `Tạo bản sao lưu thất bại: ${msg}`,
          ipAddress: req.ip,
        });
        res.status(500).json({ error: msg });
      }
    }
  );

  app.post(
    '/api/admin/backups/prune',
    requireAuth(),
    requirePermission('admin:backup'),
    (req: AuthedRequest, res) => {
      if (req.body?.confirmPrune !== true) {
        res.status(400).json({
          error: 'Bắt buộc xác nhận trước khi xóa các bản sao lưu đã hết hạn chính sách lưu trữ.',
        });
        return;
      }
      const outcome = pruneExpiredBackups(internalDb);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'PRUNE_BACKUPS',
        targetType: 'backup',
        targetId: 'retention_policy',
        details:
          outcome.deletedCount > 0
            ? `Đã dọn ${outcome.deletedCount} bản sao lưu quá hạn lưu trữ: ${outcome.deletedFiles.join(', ')}`
            : 'Kiểm tra chính sách lưu trữ: không có bản sao lưu nào vượt quá cả số ngày và số lượng giữ lại.',
        ipAddress: req.ip,
      });
      res.json({
        ok: true,
        ...outcome,
        ...buildBackupDashboardPayload(),
        message:
          outcome.deletedCount > 0
            ? `Đã dọn ${outcome.deletedCount} bản sao lưu hết hạn theo chính sách lưu trữ.`
            : 'Không có bản sao lưu nào đủ điều kiện xóa (các bản trong giới hạn ngày/số lượng vẫn được giữ an toàn).',
      });
    }
  );

  app.get(
    '/api/admin/backups/:fileName/download',
    requireAuth(),
    requirePermission('admin:backup'),
    (req: AuthedRequest, res) => {
      try {
        const cfg = internalDb.getBackupConfig();
        const filePath = resolveSafeBackupPath(req.params.fileName, cfg.backupDir);
        if (!fs.existsSync(filePath)) {
          res.status(404).json({ error: 'Không tìm thấy tệp sao lưu trên máy chủ.' });
          return;
        }
        const baseName = path.basename(filePath);
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'DOWNLOAD_BACKUP',
          targetType: 'backup',
          targetId: baseName,
          details: `Tải xuống tệp sao lưu ${baseName}`,
          ipAddress: req.ip,
        });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}"`);
        res.send(fs.readFileSync(filePath));
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Tên tệp không hợp lệ.' });
      }
    }
  );

  app.post(
    '/api/admin/backups/validate',
    requireAuth(),
    requirePermission('admin:backup'),
    (req, res) => {
      try {
        const cfg = internalDb.getBackupConfig();
        let rawPayload: unknown = req.body?.payload;
        let expectedChecksum: string | undefined;
        if (!rawPayload && req.body?.fileName) {
          const fileName = String(req.body.fileName);
          const filePath = resolveSafeBackupPath(fileName, cfg.backupDir);
          if (!fs.existsSync(filePath)) {
            res.status(404).json({ valid: false, error: 'Không tìm thấy tệp sao lưu trên máy chủ.' });
            return;
          }
          const rec = internalDb.listBackupHistory(200).find((b) => b.fileName === fileName);
          if (rec?.checksumSha256) {
            expectedChecksum = rec.checksumSha256;
          }
          rawPayload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
        const check = validateBackupArchive(rawPayload, { expectedChecksum });
        if (!check.valid) {
          res.status(400).json({ valid: false, error: check.error, manifest: check.manifest });
          return;
        }
        res.json({ valid: true, manifest: check.manifest });
      } catch (err) {
        res.status(400).json({
          valid: false,
          error: err instanceof Error ? err.message : 'Không thể kiểm tra tệp sao lưu.',
        });
      }
    }
  );

  app.post(
    '/api/admin/backups/restore',
    requireAuth(),
    requirePermission('admin:backup'),
    async (req: AuthedRequest, res) => {
      if (req.body?.confirmOverwrite !== true) {
        res.status(400).json({
          error: 'Bắt buộc xác nhận ghi đè dữ liệu hiện tại trước khi phục hồi.',
        });
        return;
      }

      const sourceFileName = req.body?.fileName ? String(req.body.fileName) : undefined;
      try {
        const cfg = internalDb.getBackupConfig();
        let rawPayload: unknown = req.body?.payload;
        let expectedChecksum: string | undefined;
        if (!rawPayload && sourceFileName) {
          const filePath = resolveSafeBackupPath(sourceFileName, cfg.backupDir);
          if (!fs.existsSync(filePath)) {
            res.status(404).json({ error: 'Không tìm thấy tệp sao lưu trên máy chủ.' });
            return;
          }
          const rec = internalDb.listBackupHistory(200).find((b) => b.fileName === sourceFileName);
          if (rec?.checksumSha256) {
            expectedChecksum = rec.checksumSha256;
          }
          rawPayload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
        const check = validateBackupArchive(rawPayload, { expectedChecksum });
        if (!check.valid || !check.payload) {
          internalDb.addAuditLog({
            actorUid: req.authUser!.uid,
            actorUsername: req.authUser!.username,
            actorEmail: req.authUser!.email,
            action: 'RESTORE_BACKUP_FAILED',
            targetType: 'backup',
            targetId: sourceFileName || 'uploaded_json',
            details: `Kiểm tra trước phục hồi thất bại: ${check.error || 'Tệp không hợp lệ'}`,
            ipAddress: req.ip,
          });
          res.status(400).json({ error: check.error || 'Tệp sao lưu không hợp lệ.' });
          return;
        }

        // Create an automatic pre-restore safety snapshot before overwriting active database tables
        const safetyBackup = await createServerBackup(internalDb, {
          createdBy: req.authUser!.username,
          triggerType: 'pre_restore',
          scope: 'all',
          notes: `Bản sao lưu an toàn tự động trước khi phục hồi từ ${sourceFileName || 'tệp JSON tải lên'}`,
        });

        const result = await restoreBackupArchive(internalDb, check.payload, sourceFileName);
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'RESTORE_BACKUP',
          targetType: 'backup',
          targetId: sourceFileName || 'uploaded_json',
          details: `Phục hồi dữ liệu thành công (phạm vi: ${check.manifest?.scope || 'all'}, ${
            result.restoredCounts.surveyPeriods ?? 0
          } kỳ khảo sát, ${result.restoredCounts.recipients ?? 0} người nhận). Đã tạo bản an toàn trước phục hồi: ${safetyBackup.fileName}.`,
          ipAddress: req.ip,
        });
        res.json({
          ok: true,
          restoredCounts: result.restoredCounts,
          safetyBackup,
          ...buildBackupDashboardPayload(),
          message: `Đã phục hồi dữ liệu thành công và lưu bản an toàn trước phục hồi (${safetyBackup.fileName}).`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Phục hồi dữ liệu thất bại.';
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'RESTORE_BACKUP_FAILED',
          targetType: 'backup',
          targetId: sourceFileName || 'uploaded_json',
          details: `Phục hồi dữ liệu thất bại: ${msg}`,
          ipAddress: req.ip,
        });
        res.status(500).json({ error: msg });
      }
    }
  );

  // ==================== BUSINESS DATA: ACADEMIC YEARS, CAMPAIGNS, RECIPIENTS ====================

  app.get('/api/academic-years', requireAuth(), (_req, res) => {
    res.json({ academicYears: internalDb.listAcademicYears() });
  });

  app.post(
    '/api/academic-years',
    requireAuth(),
    requirePermission('settings:years'),
    (req: AuthedRequest, res) => {
      const schema = z
        .object({
          id: z.string().min(1).max(128),
          code: z.string().min(1).max(64),
          name: z.string().min(1).max(150),
          startDate: z.string().min(4).max(32),
          endDate: z.string().min(4).max(32),
          status: z.enum(['active', 'closed']).default('active'),
          isDefault: z.boolean().default(false),
          notes: z.string().max(1000).default(''),
          ownerId: z.string().max(128).optional(),
          department: z.string().max(200).optional(),
        })
        .passthrough();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Thông tin năm học không hợp lệ.' });
        return;
      }
      const y = parsed.data;
      const saved = internalDb.saveAcademicYear({
        ...y,
        ownerId: y.ownerId || req.authUser!.uid,
        department: y.department || req.authUser!.department || '',
      } as Parameters<typeof internalDb.saveAcademicYear>[0]);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'SAVE_ACADEMIC_YEAR',
        targetType: 'academic_years',
        targetId: saved.id,
        details: `Lưu năm học ${saved.name} (${saved.code})`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, academicYear: saved, academicYears: internalDb.listAcademicYears() });
    }
  );

  app.post(
    '/api/academic-years/:id/default',
    requireAuth(),
    requirePermission('settings:years'),
    (req: AuthedRequest, res) => {
      internalDb.setDefaultAcademicYear(req.params.id);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'SET_DEFAULT_ACADEMIC_YEAR',
        targetType: 'academic_years',
        targetId: req.params.id,
        details: `Đặt năm học mặc định: ${req.params.id}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, academicYears: internalDb.listAcademicYears() });
    }
  );

  app.delete(
    '/api/academic-years/:id',
    requireAuth(),
    requirePermission('settings:years'),
    (req: AuthedRequest, res) => {
      try {
        internalDb.deleteAcademicYear(req.params.id);
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'DELETE_ACADEMIC_YEAR',
          targetType: 'academic_years',
          targetId: req.params.id,
          details: `Xóa năm học ${req.params.id}`,
          ipAddress: req.ip,
        });
        res.json({ ok: true, academicYears: internalDb.listAcademicYears() });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Không thể xóa năm học.' });
      }
    }
  );

  app.get('/api/campaigns', requireAuth(), requirePermission('email:view'), (req: AuthedRequest, res) => {
    const campaigns = internalDb.listCampaignsForUser(req.authUser!);
    const recipientsByCampaign = internalDb.listRecipientsMapForCampaignIds(
      campaigns.map((c) => c.id)
    );
    res.json({ campaigns, recipientsByCampaign });
  });

  app.post(
    '/api/campaigns',
    requireAuth(),
    requirePermission('settings:campaigns', 'email:compose'),
    (req: AuthedRequest, res) => {
      const schema = z
        .object({
          id: z.string().min(1).max(128),
          code: z.string().min(1).max(64),
          name: z.string().min(1).max(250),
          academicYearId: z.string().max(128).optional(),
          academicYearName: z.string().max(150).optional(),
          status: z.enum(['draft', 'active', 'paused', 'completed']).optional(),
          surveyUrl: z.string().max(500).optional(),
        })
        .passthrough();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Dữ liệu kỳ lấy ý kiến không hợp lệ.' });
        return;
      }
      const c = parsed.data;
      const existing = internalDb.getCampaignById(c.id);
      if (existing && !canAccessCampaign(req, existing.id)) {
        res.status(403).json({ error: 'Bạn không có quyền chỉnh sửa kỳ lấy ý kiến ngoài phạm vi phân công.' });
        return;
      }
      const saved = internalDb.saveCampaign({
        ...c,
        ownerId: existing?.ownerId || (typeof c.ownerId === 'string' ? c.ownerId : '') || req.authUser!.uid,
        department:
          (typeof c.department === 'string' ? c.department : undefined) ??
          existing?.department ??
          req.authUser!.department ??
          '',
      } as Parameters<typeof internalDb.saveCampaign>[0]);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: existing ? 'UPDATE_CAMPAIGN' : 'CREATE_CAMPAIGN',
        targetType: 'survey_periods',
        targetId: saved.id,
        details: `${existing ? 'Cập nhật' : 'Tạo'} kỳ lấy ý kiến ${saved.code} — ${saved.name}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, campaign: saved });
    }
  );

  app.delete(
    '/api/campaigns/:id',
    requireAuth(),
    requirePermission('settings:campaigns'),
    (req: AuthedRequest, res) => {
      if (!canAccessCampaign(req, req.params.id)) {
        res.status(403).json({ error: 'Không có quyền xóa kỳ lấy ý kiến này.' });
        return;
      }
      internalDb.deleteCampaign(req.params.id);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'DELETE_CAMPAIGN',
        targetType: 'survey_periods',
        targetId: req.params.id,
        details: `Xóa kỳ lấy ý kiến ${req.params.id}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true });
    }
  );

  app.get('/api/campaigns/:id/subcollections', requireAuth(), (req: AuthedRequest, res) => {
    if (!canAccessCampaign(req, req.params.id)) {
      res.status(403).json({ error: 'Không có quyền truy cập dữ liệu của kỳ khảo sát này.' });
      return;
    }
    res.json({
      recipients: internalDb.listRecipientsByCampaign(req.params.id),
      sendLogs: internalDb.listSendLogs(req.params.id),
      reconciliations: internalDb.listReconciliations(req.params.id),
      trackingEvents: internalDb.listTrackingEvents(req.params.id),
    });
  });

  app.post(
    '/api/campaigns/:id/recipients/batch',
    requireAuth(),
    requirePermission('email:recipients', 'settings:recipients', 'email:reconcile'),
    (req: AuthedRequest, res) => {
      if (!canAccessCampaign(req, req.params.id)) {
        res.status(403).json({ error: 'Không có quyền cập nhật người nhận của kỳ này.' });
        return;
      }
      const items = Array.isArray(req.body?.recipients) ? req.body.recipients : [];
      internalDb.upsertRecipientsBatch(req.params.id, items);
      res.json({
        ok: true,
        recipients: internalDb.listRecipientsByCampaign(req.params.id),
      });
    }
  );

  app.delete(
    '/api/campaigns/:id/recipients/:recipientId',
    requireAuth(),
    requirePermission('email:recipients', 'settings:recipients'),
    (req: AuthedRequest, res) => {
      if (!canAccessCampaign(req, req.params.id)) {
        res.status(403).json({ error: 'Không có quyền xóa người nhận của kỳ này.' });
        return;
      }
      internalDb.deleteRecipient(req.params.id, req.params.recipientId);
      res.json({ ok: true });
    }
  );

  app.post(
    '/api/campaigns/:id/reconciliations',
    requireAuth(),
    requirePermission('email:reconcile'),
    (req: AuthedRequest, res) => {
      if (!canAccessCampaign(req, req.params.id)) {
        res.status(403).json({ error: 'Không có quyền đối chiếu dữ liệu kỳ này.' });
        return;
      }
      const rec = req.body;
      if (!rec?.id) {
        res.status(400).json({ error: 'Thiếu dữ liệu biên bản đối chiếu.' });
        return;
      }
      internalDb.addReconciliation({
        ...rec,
        campaignId: req.params.id,
        ownerId: req.authUser!.uid,
        importedBy: rec.importedBy || req.authUser!.email,
      });
      res.json({
        ok: true,
        reconciliations: internalDb.listReconciliations(req.params.id),
      });
    }
  );

  app.get('/api/system-config', requireAuth(), (_req, res) => {
    res.json({ systemConfig: internalDb.getSystemConfig() });
  });

  app.post(
    '/api/system-config',
    requireAuth(),
    requirePermission('settings:system', 'email:compose'),
    (req: AuthedRequest, res) => {
      const schema = z
        .object({
          organizationName: z.string().min(1).max(250),
          departmentName: z.string().max(250).default(''),
          logoDataUrl: z.string().max(2_000_000).default(''),
          retentionDays: z.number().int().min(1).max(3650).default(365),
          savedTemplates: z.array(z.any()).default([]),
          updatedAt: z.string().optional(),
        })
        .passthrough();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Thông số cấu hình hệ thống không hợp lệ.' });
        return;
      }
      const saved = internalDb.saveSystemConfig({
        ...parsed.data,
        updatedAt: parsed.data.updatedAt || new Date().toISOString(),
      } as unknown as Parameters<typeof internalDb.saveSystemConfig>[0]);
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'UPDATE_SYSTEM_CONFIG',
        targetType: 'system_settings',
        targetId: 'default',
        details: `Cập nhật cấu hình hệ thống (${saved.organizationName})`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, systemConfig: saved });
    }
  );

  // ==================== MULTI-ACCOUNT EMAIL CONFIGURATION ====================

  app.get('/api/email/accounts', requireAuth(), (req: AuthedRequest, res) => {
    const canSeeIdentifiers =
      req.authUser!.role === 'admin' ||
      req.authUser!.permissions.includes('settings:system');
    res.json({
      accounts: dispatchEngine.getPublicAccounts(canSeeIdentifiers),
      redirectUri: getMicrosoftRedirectUri(req),
      envDefaults: {
        microsoftTenantId: process.env.MICROSOFT_TENANT_ID || 'common',
        hasMicrosoftClientId: Boolean(process.env.MICROSOFT_CLIENT_ID),
        hasMicrosoftClientSecret: Boolean(process.env.MICROSOFT_CLIENT_SECRET),
      },
    });
  });

  app.post(
    '/api/email/accounts',
    requireAuth(),
    requirePermission('settings:system'),
    (req: AuthedRequest, res) => {
      const parsed = SenderAccountUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Thông tin tài khoản gửi email không hợp lệ.',
          details: parsed.error.flatten(),
        });
        return;
      }

      const input = parsed.data;
      const vault = loadEncryptedAccountsVault();
      const existing = input.id ? vault.accounts.find((a) => a.id === input.id) : undefined;
      const now = new Date().toISOString();

      if (input.provider === 'outlook') {
        const validationError = validateOutlookAccountInput({
          displayName: input.displayName,
          email: input.email,
          tenantId: input.tenantId,
          clientId: input.clientId,
          hasExistingSecret: Boolean(existing?.clientSecret),
          clientSecret: input.clientSecret,
          envClientIdConfigured: Boolean(process.env.MICROSOFT_CLIENT_ID),
          envClientSecretConfigured: Boolean(process.env.MICROSOFT_CLIENT_SECRET),
        });
        if (validationError) {
          res.status(400).json({ error: validationError });
          return;
        }

        const nextClientId = (input.clientId || existing?.clientId || '').trim();
        const nextTenantId = (input.tenantId || existing?.tenantId || 'common').trim() || 'common';
        const nextSecret =
          input.clientSecret && input.clientSecret.trim().length > 0
            ? input.clientSecret.trim()
            : existing?.clientSecret || '';

        const credentialsChanged =
          existing &&
          (existing.clientId !== nextClientId ||
            existing.tenantId !== nextTenantId ||
            (input.clientSecret && input.clientSecret.trim().length > 0));

        const id = existing?.id || `acc_outlook_${crypto.randomBytes(6).toString('hex')}`;
        const op = normalizeAccountOperationalConfig(
          {
            provider: 'outlook',
            providerSubtype: input.providerSubtype ?? existing?.providerSubtype ?? 'outlook',
            isActive: input.isActive ?? existing?.isActive,
            priorityOrder: input.priorityOrder ?? existing?.priorityOrder ?? vault.accounts.length + 1,
            maxPerCampaign: input.maxPerCampaign ?? existing?.maxPerCampaign,
            dailyLimit: input.dailyLimit ?? existing?.dailyLimit,
            emailsPerBatch: input.emailsPerBatch ?? existing?.emailsPerBatch,
            emailDelaySec: input.emailDelaySec ?? existing?.emailDelaySec,
            batchCooldownSec: input.batchCooldownSec ?? existing?.batchCooldownSec,
            accountSwitchDelaySec:
              input.accountSwitchDelaySec ?? existing?.accountSwitchDelaySec,
          },
          vault.accounts.length + 1
        );
        const record: ServerSenderAccountRecord = {
          id,
          provider: 'outlook',
          providerSubtype: op.providerSubtype,
          authMode: 'outlook_graph',
          displayName: input.displayName.trim(),
          email: input.email.trim(),
          isDefault:
            input.isDefault !== undefined
              ? Boolean(input.isDefault)
              : existing
              ? existing.isDefault
              : vault.accounts.length === 0,
          isActive: op.isActive,
          priorityOrder: op.priorityOrder,
          maxPerCampaign: op.maxPerCampaign,
          dailyLimit: op.dailyLimit,
          emailsPerBatch: op.emailsPerBatch,
          emailDelaySec: op.emailDelaySec,
          batchCooldownSec: op.batchCooldownSec,
          accountSwitchDelaySec: op.accountSwitchDelaySec,
          status: credentialsChanged
            ? 'disconnected'
            : existing?.status || 'disconnected',
          lastError: credentialsChanged ? undefined : existing?.lastError,
          tenantId: nextTenantId,
          clientId: nextClientId,
          clientSecret: nextSecret,
          accessToken: credentialsChanged ? undefined : existing?.accessToken,
          refreshToken: credentialsChanged ? undefined : existing?.refreshToken,
          tokenExpiresAt: credentialsChanged ? undefined : existing?.tokenExpiresAt,
          connectedAt: credentialsChanged ? undefined : existing?.connectedAt,
          updatedAt: now,
        };

        if (record.isDefault) {
          vault.accounts = vault.accounts.map((a) => ({ ...a, isDefault: false }));
        }
        if (existing) {
          vault.accounts = vault.accounts.map((a) => (a.id === id ? record : a));
        } else {
          vault.accounts.push(record);
        }
        vault.updatedAt = now;
        saveEncryptedAccountsVault(vault);
        orchestratorDb.upsertAccountMetadataHistory(record, null);
        const publicAccounts = dispatchEngine.getPublicAccounts(true);
        res.json({
          ok: true,
          account: publicAccounts.find((a) => a.id === record.id) || toPublicSenderAccount(record),
          accounts: publicAccounts,
          message: 'Đã lưu cấu hình tài khoản Outlook / Microsoft 365 an toàn trên máy chủ.',
        });
        return;
      }

      const nextPassword =
        input.smtpPassword && input.smtpPassword.trim().length > 0
          ? input.smtpPassword.trim()
          : existing?.smtpPassword || '';

      if (
        input.authMode === 'smtp' &&
        (!input.smtpHost?.trim() || !input.smtpUser?.trim() || !nextPassword)
      ) {
        res.status(400).json({
          error: 'Cấu hình SMTP yêu cầu đầy đủ máy chủ SMTP, tài khoản đăng nhập và mật khẩu ứng dụng.',
        });
        return;
      }

      const id = existing?.id || `acc_gmail_${crypto.randomBytes(6).toString('hex')}`;
      const op = normalizeAccountOperationalConfig(
        {
          provider: 'gmail',
          providerSubtype: input.providerSubtype ?? existing?.providerSubtype ?? 'gmail',
          isActive: input.isActive ?? existing?.isActive,
          priorityOrder: input.priorityOrder ?? existing?.priorityOrder ?? vault.accounts.length + 1,
          maxPerCampaign: input.maxPerCampaign ?? existing?.maxPerCampaign,
          dailyLimit: input.dailyLimit ?? existing?.dailyLimit,
          emailsPerBatch: input.emailsPerBatch ?? existing?.emailsPerBatch,
          emailDelaySec: input.emailDelaySec ?? existing?.emailDelaySec,
          batchCooldownSec: input.batchCooldownSec ?? existing?.batchCooldownSec,
          accountSwitchDelaySec:
            input.accountSwitchDelaySec ?? existing?.accountSwitchDelaySec,
        },
        vault.accounts.length + 1
      );
      const record: ServerSenderAccountRecord = {
        id,
        provider: 'gmail',
        providerSubtype: op.providerSubtype,
        authMode: input.authMode === 'smtp' ? 'smtp' : 'gmail_oauth',
        displayName: input.displayName.trim(),
        email: input.email.trim(),
        isDefault:
          input.isDefault !== undefined
            ? Boolean(input.isDefault)
            : existing
            ? existing.isDefault
            : vault.accounts.length === 0,
        isActive: op.isActive,
        priorityOrder: op.priorityOrder,
        maxPerCampaign: op.maxPerCampaign,
        dailyLimit: op.dailyLimit,
        emailsPerBatch: op.emailsPerBatch,
        emailDelaySec: op.emailDelaySec,
        batchCooldownSec: op.batchCooldownSec,
        accountSwitchDelaySec: op.accountSwitchDelaySec,
        status:
          input.authMode === 'smtp' && input.smtpHost && input.smtpUser && nextPassword
            ? 'connected'
            : existing?.status || 'disconnected',
        smtpHost: (input.smtpHost || existing?.smtpHost || 'smtp.gmail.com').trim(),
        smtpPort: input.smtpPort || existing?.smtpPort || 465,
        smtpSecure: input.smtpSecure ?? existing?.smtpSecure ?? true,
        smtpUser: (input.smtpUser || existing?.smtpUser || '').trim(),
        smtpPassword: nextPassword,
        updatedAt: now,
      };

      if (record.isDefault) {
        vault.accounts = vault.accounts.map((a) => ({ ...a, isDefault: false }));
      }
      if (existing) {
        vault.accounts = vault.accounts.map((a) => (a.id === id ? record : a));
      } else {
        vault.accounts.push(record);
      }
      vault.updatedAt = now;
      saveEncryptedAccountsVault(vault);
      orchestratorDb.upsertAccountMetadataHistory(record, null);
      const publicAccounts = dispatchEngine.getPublicAccounts(true);
      res.json({
        ok: true,
        account: publicAccounts.find((a) => a.id === record.id) || toPublicSenderAccount(record),
        accounts: publicAccounts,
        message: 'Đã lưu cấu hình tài khoản Gmail / SMTP an toàn trên máy chủ.',
      });
    }
  );

  app.post(
    '/api/email/accounts/:id/toggle-active',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const vault = loadEncryptedAccountsVault();
      const target = vault.accounts.find((a) => a.id === req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản gửi email.' });
        return;
      }
      const nextActive =
        typeof req.body?.isActive === 'boolean'
          ? req.body.isActive
          : !(target.isActive ?? true);
      updateStoredAccount(target.id, (acc) => ({
        ...acc,
        isActive: nextActive,
        updatedAt: new Date().toISOString(),
      }));
      const publicAccounts = dispatchEngine.getPublicAccounts(true);
      res.json({
        ok: true,
        account: publicAccounts.find((a) => a.id === target.id),
        accounts: publicAccounts,
        message: nextActive
          ? `Đã kích hoạt tài khoản ${target.email} cho điều phối gửi email.`
          : `Đã tạm dừng tài khoản ${target.email}.`,
      });
    }
  );

  app.post(
    '/api/email/accounts/:id/priority',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const order = Number(req.body?.priorityOrder);
      if (!Number.isInteger(order) || order < 1 || order > 999) {
        res.status(400).json({ error: 'Thứ tự ưu tiên phải là số nguyên từ 1 đến 999.' });
        return;
      }
      const updated = updateStoredAccount(req.params.id, (acc) => ({
        ...acc,
        priorityOrder: order,
        updatedAt: new Date().toISOString(),
      }));
      if (!updated) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
        return;
      }
      res.json({
        ok: true,
        accounts: dispatchEngine.getPublicAccounts(true),
        message: `Đã cập nhật thứ tự ưu tiên cho ${updated.email}.`,
      });
    }
  );

  app.post(
    '/api/email/accounts/:id/default',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const vault = loadEncryptedAccountsVault();
      const target = vault.accounts.find((a) => a.id === req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản gửi email.' });
        return;
      }
      const now = new Date().toISOString();
      vault.accounts = vault.accounts.map((a) => ({
        ...a,
        isDefault: a.id === target.id,
        updatedAt: a.id === target.id ? now : a.updatedAt,
      }));
      vault.updatedAt = now;
      saveEncryptedAccountsVault(vault);
      res.json({
        ok: true,
        accounts: dispatchEngine.getPublicAccounts(true),
        message: `Đã đặt tài khoản ${target.email} làm mặc định.`,
      });
    }
  );

  app.delete(
    '/api/email/accounts/:id',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const vault = loadEncryptedAccountsVault();
      const target = vault.accounts.find((a) => a.id === req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản cần xóa.' });
        return;
      }
      orchestratorDb.upsertAccountMetadataHistory(target, new Date().toISOString());
      orchestratorDb.markAccountDeletedInHistory(target.id);

      vault.accounts = vault.accounts.filter((a) => a.id !== req.params.id);
      if (target.isDefault && vault.accounts.length > 0) {
        vault.accounts[0] = { ...vault.accounts[0], isDefault: true };
      }
      vault.updatedAt = new Date().toISOString();
      saveEncryptedAccountsVault(vault);
      res.json({
        ok: true,
        accounts: dispatchEngine.getPublicAccounts(true),
        message: `Đã gỡ tài khoản ${target.email} khỏi danh sách sử dụng (lịch sử gửi email vẫn được lưu giữ).`,
      });
    }
  );

  app.post(
    '/api/email/accounts/:id/disconnect',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const updated = updateStoredAccount(req.params.id, (acc) => ({
        ...acc,
        accessToken: undefined,
        refreshToken: undefined,
        tokenExpiresAt: undefined,
        connectedAt: undefined,
        status: 'disconnected',
        lastError: undefined,
        updatedAt: new Date().toISOString(),
      }));
      if (!updated) {
        res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
        return;
      }
      res.json({
        ok: true,
        account: toPublicSenderAccount(updated),
        accounts: dispatchEngine.getPublicAccounts(true),
        message: `Đã ngắt kết nối tài khoản ${updated.email}.`,
      });
    }
  );

  app.post(
    '/api/email/accounts/:id/test',
    requireAuth(),
    requirePermission('settings:system', 'email:send'),
    async (req: AuthedRequest, res) => {
      const vault = loadEncryptedAccountsVault();
      const account = vault.accounts.find((a) => a.id === req.params.id);
      if (!account) {
        res.status(404).json({ ok: false, error: 'Không tìm thấy tài khoản gửi email.' });
        return;
      }

      if (account.authMode === 'outlook_graph') {
        try {
          const refreshed = await ensureValidMicrosoftAccessToken(account.id);
          let meResp = await fetch('https://graph.microsoft.com/v1.0/me', {
            headers: { Authorization: `Bearer ${refreshed.accessToken}` },
          });
          if (meResp.status === 401 && refreshed.refreshToken) {
            const second = await refreshMicrosoftAccessToken(account.id);
            meResp = await fetch('https://graph.microsoft.com/v1.0/me', {
              headers: { Authorization: `Bearer ${second.accessToken}` },
            });
          }
          if (!meResp.ok) {
            const body = await meResp.json().catch(() => ({}));
            const classified = classifyMicrosoftGraphError(meResp.status, body);
            const next = updateStoredAccount(account.id, (acc) => ({
              ...acc,
              status: classified.shouldMarkExpired ? 'expired' : 'error',
              lastError: classified.userMessage,
              updatedAt: new Date().toISOString(),
            }));
            res.status(400).json({
              ok: false,
              error: classified.userMessage,
              account: next ? toPublicSenderAccount(next) : undefined,
            });
            return;
          }
          const me = (await meResp.json()) as {
            mail?: string;
            userPrincipalName?: string;
          };
          const verifiedEmail = me.mail || me.userPrincipalName || account.email;
          const next = updateStoredAccount(account.id, (acc) => ({
            ...acc,
            email: verifiedEmail,
            status: 'connected',
            lastError: undefined,
            updatedAt: new Date().toISOString(),
          }));
          res.json({
            ok: true,
            message: `Kết nối Microsoft Graph thành công (${verifiedEmail}).`,
            account: next ? toPublicSenderAccount(next) : undefined,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Lỗi kiểm tra kết nối Microsoft';
          const isExpired = /hết hạn|expired|invalid_grant/i.test(msg);
          const next = updateStoredAccount(account.id, (acc) => ({
            ...acc,
            status: isExpired ? 'expired' : 'error',
            lastError: msg,
            updatedAt: new Date().toISOString(),
          }));
          res.status(400).json({
            ok: false,
            error: msg,
            account: next ? toPublicSenderAccount(next) : undefined,
          });
        }
        return;
      }

      if (account.authMode === 'smtp') {
        if (!account.smtpHost || !account.smtpUser || !account.smtpPassword) {
          res.status(400).json({ ok: false, error: 'Thiếu thông số máy chủ hoặc mật khẩu SMTP.' });
          return;
        }
        try {
          const transporter = createSmtpTransporterForAccount(account);
          await transporter.verify();
          const next = updateStoredAccount(account.id, (acc) => ({
            ...acc,
            status: 'connected',
            lastError: undefined,
            updatedAt: new Date().toISOString(),
          }));
          res.json({
            ok: true,
            message: `Kết nối SMTP ${account.smtpHost}:${account.smtpPort} thành công.`,
            account: next ? toPublicSenderAccount(next) : undefined,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Lỗi xác thực SMTP';
          const next = updateStoredAccount(account.id, (acc) => ({
            ...acc,
            status: 'error',
            lastError: msg,
            updatedAt: new Date().toISOString(),
          }));
          res.status(400).json({
            ok: false,
            error: `Không thể kết nối SMTP: ${msg}`,
            account: next ? toPublicSenderAccount(next) : undefined,
          });
        }
        return;
      }

      const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
      if (!gmailToken) {
        res.status(400).json({
          ok: false,
          error:
            'Chưa có token Gmail OAuth 2.0 trong phiên hiện tại. Với máy chủ nội bộ chạy nền, khuyến nghị cấu hình App Password SMTP.',
        });
        return;
      }
      try {
        const tokenResp = await fetch(
          `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(gmailToken)}`
        );
        const info = (await tokenResp.json()) as {
          email?: string;
          scope?: string;
          error_description?: string;
        };
        if (!tokenResp.ok || !info.scope?.includes('gmail.send')) {
          res.status(400).json({
            ok: false,
            error: info.error_description || 'Token Gmail thiếu quyền gmail.send.',
          });
          return;
        }
        const next = updateStoredAccount(account.id, (acc) => ({
          ...acc,
          status: 'connected',
          lastError: undefined,
          updatedAt: new Date().toISOString(),
        }));
        res.json({
          ok: true,
          message: `Kết nối Gmail API thành công (${info.email || req.authUser?.email}).`,
          account: next ? toPublicSenderAccount(next) : undefined,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: `Lỗi kiểm tra Gmail API: ${err instanceof Error ? err.message : 'Unknown error'}`,
        });
      }
    }
  );

  // Microsoft OAuth 2.0 Start & Callback
  app.post(
    '/api/oauth/microsoft/start',
    requireAuth(),
    requirePermission('settings:system'),
    (req: AuthedRequest, res) => {
      pruneExpiredOAuthStates();
      const accountId = String(req.body?.accountId || '').trim();
      if (!accountId) {
        res.status(400).json({ error: 'Thiếu ID tài khoản Outlook cần kết nối.' });
        return;
      }
      const vault = loadEncryptedAccountsVault();
      const account = vault.accounts.find((a) => a.id === accountId && a.authMode === 'outlook_graph');
      if (!account) {
        res.status(404).json({ error: 'Không tìm thấy cấu hình tài khoản Outlook / Microsoft 365.' });
        return;
      }
      const creds = resolveMicrosoftAppCredentials(account);
      if (!creds.clientId || !creds.clientSecret) {
        res.status(400).json({
          error: 'Thiếu Microsoft Client ID hoặc Client Secret.',
        });
        return;
      }

      const state = crypto.randomBytes(24).toString('hex');
      const redirectUri = getMicrosoftRedirectUri(req);
      pendingMicrosoftOAuthStates.set(state, {
        accountId: account.id,
        ownerUid: req.authUser!.uid,
        tenantId: creds.tenantId,
        redirectUri,
        expiresAt: Date.now() + 10 * 60 * 1000,
      });

      updateStoredAccount(account.id, (acc) => ({
        ...acc,
        status: 'connecting',
        lastError: undefined,
        updatedAt: new Date().toISOString(),
      }));

      const authUrl = buildMicrosoftAuthorizeUrl({
        tenantId: creds.tenantId,
        clientId: creds.clientId,
        redirectUri,
        state,
        loginHint: account.email,
      });
      res.json({ authUrl, redirectUri, state });
    }
  );

  const handleMicrosoftOAuthCallback = async (req: Request, res: Response) => {
    const sendPopupResponse = (payload: Record<string, unknown>) => {
      const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
      const ok = Boolean(payload.ok);
      const message = String(
        payload.message || payload.error || (ok ? 'Kết nối Microsoft thành công' : 'Kết nối thất bại')
      )
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html>
<html lang="vi">
<head><meta charset="utf-8" /><title>Kết nối Microsoft OAuth 2.0</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;background:#f8fafc;color:#1e293b;">
  <div style="max-width:440px;margin:24px auto;padding:20px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;">
    <h3 style="margin:0 0 8px;color:${ok ? '#0d9488' : '#dc2626'};">${ok ? 'Kết nối Microsoft thành công' : 'Kết nối Microsoft không thành công'}</h3>
    <p style="font-size:13px;line-height:1.5;margin:0 0 12px;">${message}</p>
    <p style="font-size:12px;color:#64748b;margin:0;">Cửa sổ này sẽ tự đóng...</p>
  </div>
  <script>
    (function () {
      var data = ${safeJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(data, '*');
        }
      } catch (e) {}
      setTimeout(function () { window.close(); }, 600);
    })();
  </script>
</body>
</html>`);
    };

    pruneExpiredOAuthStates();
    const state = String(req.query.state || '').trim();
    const oauthError = String(req.query.error || '').trim();
    const oauthErrorDesc = String(req.query.error_description || '').trim();
    const code = String(req.query.code || '').trim();
    const pending = state ? pendingMicrosoftOAuthStates.get(state) : undefined;
    if (state) pendingMicrosoftOAuthStates.delete(state);

    if (oauthError || !pending || pending.expiresAt <= Date.now() || !code) {
      const msg =
        oauthError === 'access_denied'
          ? 'Người dùng đã từ chối cấp quyền kết nối Microsoft.'
          : oauthErrorDesc || 'Phiên xác thực OAuth không hợp lệ hoặc thiếu mã xác thực.';
      if (pending) {
        updateStoredAccount(pending.accountId, (acc) => ({
          ...acc,
          status: oauthError === 'access_denied' ? 'disconnected' : 'error',
          lastError: msg,
          updatedAt: new Date().toISOString(),
        }));
      }
      sendPopupResponse({
        type: 'MICROSOFT_OAUTH_RESULT',
        ok: false,
        accountId: pending?.accountId || '',
        status: 'error',
        error: msg,
      });
      return;
    }

    const vault = loadEncryptedAccountsVault();
    const account = vault.accounts.find((a) => a.id === pending.accountId);
    if (!account) {
      sendPopupResponse({
        type: 'MICROSOFT_OAUTH_RESULT',
        ok: false,
        status: 'error',
        error: 'Tài khoản cấu hình không còn tồn tại trên máy chủ.',
      });
      return;
    }

    const creds = resolveMicrosoftAppCredentials(account);
    try {
      const tokenBody = new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        scope: OUTLOOK_LEAST_PRIVILEGE_SCOPES.join(' '),
      });
      const tokenResp = await fetch(
        `https://login.microsoftonline.com/${encodeURIComponent(pending.tenantId)}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenBody.toString(),
        }
      );
      const tokenJson = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenJson.access_token) {
        const msg = tokenJson.error_description || tokenJson.error || 'Không thể đổi token Microsoft.';
        updateStoredAccount(account.id, (acc) => ({
          ...acc,
          status: 'error',
          lastError: msg.slice(0, 350),
          updatedAt: new Date().toISOString(),
        }));
        sendPopupResponse({
          type: 'MICROSOFT_OAUTH_RESULT',
          ok: false,
          accountId: account.id,
          status: 'error',
          error: msg.slice(0, 350),
        });
        return;
      }

      let verifiedEmail = account.email;
      const meResp = await fetch('https://graph.microsoft.com/v1.0/me', {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (meResp.ok) {
        const me = (await meResp.json()) as { mail?: string; userPrincipalName?: string };
        if (me.mail || me.userPrincipalName) {
          verifiedEmail = me.mail || me.userPrincipalName || verifiedEmail;
        }
      }

      const now = new Date().toISOString();
      const expiresAt = new Date(
        Date.now() + Math.max(60, Number(tokenJson.expires_in || 3600)) * 1000
      ).toISOString();

      updateStoredAccount(account.id, (acc) => ({
        ...acc,
        email: verifiedEmail,
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token || acc.refreshToken,
        tokenExpiresAt: expiresAt,
        connectedAt: now,
        status: 'connected',
        lastError: undefined,
        updatedAt: now,
      }));

      sendPopupResponse({
        type: 'MICROSOFT_OAUTH_RESULT',
        ok: true,
        accountId: account.id,
        email: verifiedEmail,
        status: 'connected',
        message: `Đã kết nối tài khoản Microsoft ${verifiedEmail}.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi kết nối Microsoft';
      sendPopupResponse({
        type: 'MICROSOFT_OAUTH_RESULT',
        ok: false,
        accountId: account.id,
        status: 'error',
        error: msg,
      });
    }
  };
  app.get('/api/oauth/microsoft/callback', handleMicrosoftOAuthCallback);
  app.get('/api/oauth/microsoft/callback/', handleMicrosoftOAuthCallback);

  app.get('/api/email/config', requireAuth(), (_req, res) => {
    const vault = loadEncryptedVault();
    if (!vault) {
      res.json({
        preferredProvider: 'smtp',
        smtpConfigured: false,
        smtpSenderName: '',
        smtpSenderEmail: '',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: '',
        hasSmtpPassword: false,
      });
      return;
    }
    res.json({
      preferredProvider: vault.preferredProvider,
      smtpConfigured: Boolean(vault.host && vault.user && vault.password),
      smtpSenderName: vault.senderName,
      smtpSenderEmail: vault.senderEmail,
      smtpHost: vault.host,
      smtpPort: vault.port,
      smtpSecure: vault.secure,
      smtpUser: vault.user,
      hasSmtpPassword: Boolean(vault.password),
    });
  });

  app.post(
    '/api/email/config',
    requireAuth(),
    requirePermission('settings:system'),
    (req, res) => {
      const parsed = SmtpConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Dữ liệu cấu hình email không hợp lệ.' });
        return;
      }
      const existing = loadEncryptedVault();
      const data = parsed.data;
      const passwordToStore =
        data.password && data.password.trim().length > 0
          ? data.password.trim()
          : existing?.password || '';

      if (data.preferredProvider === 'smtp' && (!data.host || !data.user || !passwordToStore)) {
        res.status(400).json({
          error: 'Cấu hình SMTP yêu cầu đầy đủ máy chủ SMTP, tài khoản đăng nhập và mật khẩu ứng dụng.',
        });
        return;
      }

      saveEncryptedVault({
        preferredProvider: data.preferredProvider,
        senderName: data.senderName,
        senderEmail: data.senderEmail,
        host: data.host,
        port: data.port,
        secure: data.secure,
        user: data.user,
        password: passwordToStore,
        updatedAt: new Date().toISOString(),
      });
      res.json({ ok: true, message: 'Đã lưu cấu hình email trên máy chủ.' });
    }
  );

  app.post(
    '/api/email/send-test',
    requireAuth(),
    requirePermission('email:send', 'email:compose', 'settings:system'),
    async (req: AuthedRequest, res) => {
      const schema = z.object({
        provider: z.enum(['gmail_oauth', 'smtp', 'outlook_graph']),
        accountId: z.string().max(128).optional(),
        to: z.string().email().max(200),
        senderName: z.string().min(1).max(150),
        senderEmail: z.string().max(200).default(''),
        subject: z.string().min(1).max(300),
        html: z.string().min(1).max(100000),
        text: z.string().max(50000).default(''),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Địa chỉ email hoặc nội dung gửi thử không hợp lệ.' });
        return;
      }
      const body = parsed.data;

      if (body.provider === 'outlook_graph') {
        const accounts = loadEncryptedAccountsVault().accounts;
        const outlookAcc = body.accountId
          ? accounts.find((a) => a.id === body.accountId && a.authMode === 'outlook_graph')
          : accounts.find((a) => a.authMode === 'outlook_graph' && a.isDefault) ||
            accounts.find((a) => a.authMode === 'outlook_graph');
        if (!outlookAcc) {
          res.status(400).json({ error: 'Chưa cấu hình tài khoản Outlook / Microsoft 365.' });
          return;
        }
        try {
          const result = await sendViaMicrosoftGraph({
            accountId: outlookAcc.id,
            to: body.to,
            subject: `[Thử nghiệm] ${body.subject}`,
            html: body.html,
          });
          res.json({
            ok: true,
            messageId: result.messageId,
            message: `Đã gửi email thử nghiệm qua Outlook (${result.senderEmail}) tới ${body.to}.`,
          });
        } catch (err) {
          res.status(400).json({
            error: `Gửi thử qua Outlook thất bại: ${err instanceof Error ? err.message : 'Lỗi'}`,
          });
        }
        return;
      }

      if (body.provider === 'gmail_oauth') {
        const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
        if (!gmailToken) {
          res.status(400).json({ error: 'Chưa có mã truy cập Gmail OAuth 2.0.' });
          return;
        }
        try {
          const result = await sendViaGmailApi({
            gmailToken,
            fromName: body.senderName,
            fromEmail: body.senderEmail || req.authUser?.email || 'me',
            to: body.to,
            subject: `[Thử nghiệm] ${body.subject}`,
            html: body.html,
            text: body.text || body.subject,
          });
          res.json({
            ok: true,
            messageId: result.messageId,
            message: `Đã gửi email thử nghiệm qua Gmail API tới ${body.to}.`,
          });
        } catch (err) {
          res.status(400).json({
            error: `Gửi thử qua Gmail API thất bại: ${err instanceof Error ? err.message : 'Lỗi'}`,
          });
        }
        return;
      }

      const accounts = loadEncryptedAccountsVault().accounts;
      const smtpAcc = body.accountId
        ? accounts.find((a) => a.id === body.accountId && a.authMode === 'smtp')
        : accounts.find((a) => a.authMode === 'smtp' && a.isDefault) ||
          accounts.find((a) => a.authMode === 'smtp');
      const vault = loadEncryptedVault();
      if (
        (!smtpAcc || !smtpAcc.smtpHost || !smtpAcc.smtpUser || !smtpAcc.smtpPassword) &&
        (!vault || !vault.host || !vault.user || !vault.password)
      ) {
        res.status(400).json({ error: 'Chưa cấu hình máy chủ SMTP trên hệ thống.' });
        return;
      }
      try {
        const transporter = smtpAcc
          ? createSmtpTransporterForAccount(smtpAcc)
          : createSmtpTransporter(vault!);
        const fromAddr = smtpAcc?.email || smtpAcc?.smtpUser || vault?.senderEmail || vault?.user;
        const info = await transporter.sendMail({
          from: `"${body.senderName}" <${fromAddr}>`,
          to: body.to,
          subject: `[Thử nghiệm] ${body.subject}`,
          html: body.html,
          text: body.text || body.subject,
        });
        res.json({
          ok: true,
          messageId: info.messageId,
          message: `Đã gửi email thử nghiệm qua SMTP (${fromAddr}) tới ${body.to}.`,
        });
      } catch (err) {
        res.status(400).json({
          error: `Gửi thử qua SMTP thất bại: ${err instanceof Error ? err.message : 'Lỗi kết nối SMTP'}`,
        });
      }
    }
  );

  // ==================== BACKGROUND DISPATCH ORCHESTRATION ====================

  app.post(
    '/api/email/dispatch/plan',
    requireAuth(),
    requirePermission('email:send', 'email:compose', 'email:remind'),
    (req, res) => {
      const parsed = DispatchPlanSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Thông số lập kế hoạch gửi không hợp lệ.' });
        return;
      }
      const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
      const accounts = dispatchEngine.getPublicAccounts(false);
      const plan = buildOrchestrationPlan({
        totalRecipients: parsed.data.totalRecipients,
        strategy: parsed.data.strategy,
        singleAccountId: parsed.data.singleAccountId,
        accounts,
        gmailSessionConnected: Boolean(gmailToken || parsed.data.gmailSessionConnected),
      });
      res.json({ plan });
    }
  );

  app.post(
    '/api/email/dispatch/start',
    requireAuth(),
    requirePermission('email:send', 'email:remind'),
    async (req: AuthedRequest, res) => {
      const parsed = DispatchStartSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Dữ liệu khởi tạo chiến dịch gửi email không hợp lệ.',
          details: parsed.error.flatten(),
        });
        return;
      }
      const payload = parsed.data;
      if (!canAccessCampaign(req, payload.campaignId)) {
        res.status(403).json({ error: 'Bạn không có quyền gửi email cho kỳ khảo sát này.' });
        return;
      }

      const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
      const publicAccounts = dispatchEngine.getPublicAccounts(false);
      const plan = buildOrchestrationPlan({
        totalRecipients: payload.recipients.length,
        strategy: payload.strategy,
        singleAccountId: payload.singleAccountId,
        accounts: publicAccounts,
        gmailSessionConnected: Boolean(gmailToken),
      });

      if (plan.eligibleAccountCount === 0 || plan.allocatedCount === 0) {
        res.status(400).json({
          error:
            plan.warnings[0] ||
            'Không có tài khoản gửi email nào đang kết nối, hoạt động và còn hạn mức ngày.',
          plan,
        });
        return;
      }

      const usesOutlook = plan.accounts.some(
        (a) => a.eligible && a.plannedSendCount > 0 && a.authMode === 'outlook_graph'
      );
      if (usesOutlook && payload.attachments && payload.attachments.length > 0) {
        const totalAttachmentBytes = payload.attachments.reduce(
          (sum, att) => sum + Math.floor((att.contentBase64.length * 3) / 4),
          0
        );
        if (totalAttachmentBytes > 3 * 1024 * 1024) {
          res.status(400).json({
            error: 'Tổng dung lượng tệp đính kèm qua Microsoft Graph API vượt quá giới hạn 3MB.',
          });
          return;
        }
      }

      for (const acc of plan.accounts) {
        if (acc.eligible && acc.plannedSendCount > 0 && acc.authMode === 'outlook_graph') {
          try {
            await ensureValidMicrosoftAccessToken(acc.accountId);
          } catch {
            // Engine handles runtime failover cleanly
          }
        }
      }

      try {
        // When standalone worker is leading, queue in DB without starting an embedded loop; worker.ts picks it up within 2s!
        const startLoopInProcess = embeddedEnabled && workerService.isLeading();
        const started = dispatchEngine.startJob(
          {
            ownerUid: req.authUser!.uid,
            campaignId: payload.campaignId,
            campaignCode: payload.campaignCode || payload.campaignId,
            campaignName: payload.campaignName,
            surveyUrl: payload.surveyUrl,
            round: payload.round,
            strategy: payload.strategy,
            singleAccountId: payload.singleAccountId,
            scheduleAt: payload.scheduleAt,
            allowResendSent: payload.allowResendSent,
            template: payload.template,
            recipients: payload.recipients.map((r) => ({
              id: r.id,
              fullName: r.fullName,
              email: r.email,
              department: r.department || '',
            })),
            attachments: payload.attachments,
            baseUrl: resolvePublicBaseUrl(req),
            gmailAccessToken: gmailToken || undefined,
          },
          startLoopInProcess
        );
        internalDb.addAuditLog({
          actorUid: req.authUser!.uid,
          actorUsername: req.authUser!.username,
          actorEmail: req.authUser!.email,
          action: 'START_DISPATCH_JOB',
          targetType: 'dispatch_jobs',
          targetId: started.jobId,
          details: `Khởi tạo chiến dịch gửi nền Đợt ${payload.round} (${started.total} người nhận, chiến lược ${payload.strategy})`,
          ipAddress: req.ip,
        });
        res.json({
          ok: true,
          jobId: started.jobId,
          total: started.total,
          skippedDuplicates: started.skippedDuplicates,
          job: started.snapshot,
          plan,
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Không thể bắt đầu chiến dịch gửi email.',
        });
      }
    }
  );

  app.get('/api/email/dispatch/jobs', requireAuth(), requirePermission('email:track', 'email:send', 'email:view'), (req: AuthedRequest, res) => {
    const campaignId = req.query.campaignId ? String(req.query.campaignId) : undefined;
    const isAllScope = req.authUser!.role === 'admin' || req.authUser!.dataScope === 'all';
    const rows = orchestratorDb.listJobs({
      campaignId,
      ownerUid: req.authUser!.uid,
      isAdmin: true,
      limit: Number(req.query.limit || 25),
    });
    const allowedIds = new Set(
      internalDb.listCampaignsForUser(req.authUser!).map((c) => c.id)
    );
    const jobs = rows
      .filter((r) => isAllScope || allowedIds.has(r.campaign_id) || r.owner_uid === req.authUser!.uid)
      .map((r) => dispatchEngine.getJobSnapshot(r.id))
      .filter(Boolean);
    res.json({ jobs });
  });

  app.get('/api/email/dispatch/jobs/:jobId', requireAuth(), requirePermission('email:track', 'email:send', 'email:view'), (req: AuthedRequest, res) => {
    const row = orchestratorDb.getJobRow(req.params.jobId);
    if (!row || !canAccessCampaign(req, row.campaign_id)) {
      res.status(404).json({ error: 'Không tìm thấy tiến trình điều phối gửi email.' });
      return;
    }
    const snap = dispatchEngine.getJobSnapshot(req.params.jobId);
    const results = orchestratorDb.getJobItemResults(req.params.jobId);
    res.json({ job: snap, results });
  });

  app.get(
    '/api/email/dispatch/jobs/:jobId/queue',
    requireAuth(),
    requirePermission('email:track', 'email:send'),
    (req: AuthedRequest, res) => {
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình gửi email.' });
        return;
      }
      const statusFilter = req.query.status ? String(req.query.status) : 'all';
      res.json({
        items: orchestratorDb.getQueueItems(req.params.jobId, statusFilter),
      });
    }
  );

  app.post(
    '/api/email/dispatch/jobs/:jobId/pause',
    requireAuth(),
    requirePermission('email:send', 'email:track'),
    (req: AuthedRequest, res) => {
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      const snap = dispatchEngine.pauseJob(req.params.jobId);
      res.json({ ok: true, job: snap });
    }
  );

  app.post(
    '/api/email/dispatch/jobs/:jobId/resume',
    requireAuth(),
    requirePermission('email:send', 'email:track'),
    (req: AuthedRequest, res) => {
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
      const startLoop = embeddedEnabled && workerService.isLeading();
      const snap = dispatchEngine.resumeJob(req.params.jobId, gmailToken || undefined, startLoop);
      res.json({ ok: true, job: snap });
    }
  );

  app.post(
    '/api/email/dispatch/jobs/:jobId/cancel',
    requireAuth(),
    requirePermission('email:send', 'email:track'),
    (req: AuthedRequest, res) => {
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      const snap = dispatchEngine.cancelJob(req.params.jobId);
      res.json({ ok: true, job: snap });
    }
  );

  app.post(
    '/api/email/dispatch/jobs/:jobId/retry-failed',
    requireAuth(),
    requirePermission('email:send', 'email:track'),
    (req: AuthedRequest, res) => {
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      const gmailToken = String(req.headers['x-gmail-access-token'] || '').trim();
      const includeRecon = Boolean(req.body?.includeNeedsReconciliation);
      const startLoop = embeddedEnabled && workerService.isLeading();
      const result = dispatchEngine.retryFailed(
        req.params.jobId,
        includeRecon,
        gmailToken || undefined,
        startLoop
      );
      if (!result.snapshot) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      if (result.retriedCount === 0) {
        res.status(400).json({ error: 'Không có email thất bại nào cần gửi lại.' });
        return;
      }
      res.json({ ok: true, retriedCount: result.retriedCount, job: result.snapshot });
    }
  );

  app.post(
    '/api/email/dispatch/jobs/:jobId/resolve-unknown',
    requireAuth(),
    requirePermission('email:track', 'email:send'),
    (req: AuthedRequest, res) => {
      const schema = z.object({
        itemId: z.string().min(1).max(64),
        resolution: z.enum(['sent', 'retry']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Yêu cầu đối chiếu Unknown không hợp lệ.' });
        return;
      }
      const row = orchestratorDb.getJobRow(req.params.jobId);
      if (!row || !canAccessCampaign(req, row.campaign_id)) {
        res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
        return;
      }
      const result = dispatchEngine.resolveUnknownItem({
        jobId: req.params.jobId,
        itemId: parsed.data.itemId,
        resolution: parsed.data.resolution,
        resolvedBy: req.authUser!.username,
        startLoop: embeddedEnabled && workerService.isLeading(),
      });
      if (!result) {
        res.status(404).json({ error: 'Không tìm thấy mục Unknown cần đối chiếu.' });
        return;
      }
      internalDb.addAuditLog({
        actorUid: req.authUser!.uid,
        actorUsername: req.authUser!.username,
        actorEmail: req.authUser!.email,
        action: 'RESOLVE_UNKNOWN_EMAIL',
        targetType: 'dispatch_queue_items',
        targetId: parsed.data.itemId,
        details: `Đối chiếu item ${parsed.data.itemId} -> ${parsed.data.resolution === 'sent' ? 'Xác nhận đã gửi' : 'Xếp hàng gửi lại'}`,
        ipAddress: req.ip,
      });
      res.json({ ok: true, job: result.snapshot });
    }
  );

  app.get(
    '/api/email/dispatch/logs',
    requireAuth(),
    requirePermission('email:track', 'email:reports', 'email:view'),
    (req: AuthedRequest, res) => {
      const campaignId = req.query.campaignId ? String(req.query.campaignId) : undefined;
      if (campaignId && !canAccessCampaign(req, campaignId)) {
        res.status(403).json({ error: 'Không có quyền xem nhật ký gửi của kỳ này.' });
        return;
      }
      const logs = orchestratorDb.queryDispatchLogs({
        jobId: req.query.jobId ? String(req.query.jobId) : undefined,
        campaignId,
        accountId: req.query.accountId ? String(req.query.accountId) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 200,
      });
      res.json({ logs });
    }
  );

  // ==================== TRACKING PIXEL ====================

  app.get('/api/track/open/:token', (req, res) => {
    const token = req.params.token;
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(token)) {
      const ua = String(req.headers['user-agent'] || '');
      internalDb.recordTrackingOpen(token, ua);
    }
    res.setHeader('Content-Type', 'image/gif');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.status(200).send(TRANSPARENT_GIF);
  });

  app.get('/api/track/campaign/:campaignId', requireAuth(), (req: AuthedRequest, res) => {
    if (!canAccessCampaign(req, req.params.campaignId)) {
      res.status(403).json({ error: 'Không có quyền xem dữ liệu mở email của kỳ này.' });
      return;
    }
    res.json({ events: internalDb.listTrackingEvents(req.params.campaignId) });
  });

  return {
    app,
    internalDb,
    orchestratorDb,
    dispatchEngine,
    workerService,
    shutdown: () => {
      workerService.stop();
      void sharedMssqlPoolManager.closeAll();
      internalDb.close();
    },
  };
}

async function startServer() {
  const srv = createConfiguredServer();
  const { app, shutdown } = srv;

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API endpoint không tồn tại.' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });

  const handleExit = () => {
    httpServer.close(() => {
      shutdown();
      process.exit(0);
    });
  };
  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);
}

if (process.env.DISABLE_AUTO_LISTEN !== 'true') {
  startServer();
}
