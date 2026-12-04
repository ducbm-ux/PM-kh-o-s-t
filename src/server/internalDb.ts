import { DatabaseSync } from 'node:sqlite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AcademicYear,
  AcademicYearStatus,
  AuditLog,
  BackupConfig,
  BackupFrequency,
  BackupHistoryRecord,
  BackupJobStatus,
  BackupScope,
  BackupTriggerType,
  Campaign,
  CampaignStatus,
  DataScope,
  DatabaseAuthMethod,
  DatabaseEngineType,
  EmailProviderType,
  EmailTemplateConfig,
  PermissionKey,
  ReconciliationRecord,
  Recipient,
  RoleDefinition,
  SavedEmailTemplate,
  SendLog,
  ServerDatabaseConfigPublic,
  SystemConfig,
  UserProfile,
  UserRole,
  WorkerLogRecord,
} from '../types/survey';
import {
  decryptString,
  encryptString,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from './cryptoVault';
import { runSqliteMigrations, type AppliedMigration } from './migrations';
import { DEFAULT_SYSTEM_CONFIG } from '../utils/seedData';

export interface TrackingEventRow {
  token: string;
  campaignId: string;
  recipientId: string;
  round: 1 | 2;
  createdAt: string;
  openedAt?: string;
  openCount: number;
  lastUserAgent?: string;
  likelyScanner?: boolean;
}

export interface ServerDbConfigInternal extends ServerDatabaseConfigPublic {
  dbPasswordPlain?: string;
}

export class InternalDb {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(
    dbPath: string = path.resolve(process.cwd(), process.env.SQLITE_PATH || '.data/app.db'),
    options: { seedSampleQaData?: boolean } = {}
  ) {
    this.dbPath = dbPath;
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    runSqliteMigrations(this.db, {
      seedSampleQaData: options.seedSampleQaData ?? true,
      sqlitePath: dbPath,
    });
  }

  public close(): void {
    this.db.close();
  }

  public getAppliedMigrations(): AppliedMigration[] {
    return this.db
      .prepare(`SELECT version, name, applied_at FROM database_migrations ORDER BY version ASC`)
      .all() as unknown as AppliedMigration[];
  }

  public listTables(): string[] {
    const rows = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`
      )
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  // ==================== AUTH, USERS, ROLES & SESSIONS ====================

  public countAdminUsers(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE r.code = 'admin'`
      )
      .get() as { cnt: number };
    return Number(row?.cnt || 0);
  }

  public countActiveAdminUsers(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE r.code = 'admin' AND u.status = 'active'`
      )
      .get() as { cnt: number };
    return Number(row?.cnt || 0);
  }

  public ensureEnvBootstrapAdmin(): { created: boolean; username?: string } {
    const envUser = (process.env.ADMIN_INIT_USERNAME || '').trim();
    const envPass = process.env.ADMIN_INIT_PASSWORD || '';
    if (!envUser || !envPass) return { created: false };
    if (this.countAdminUsers() > 0) return { created: false };

    const fullName = (process.env.ADMIN_INIT_FULLNAME || 'Quản trị viên hệ thống').trim();
    const email = (process.env.ADMIN_INIT_EMAIL || `${envUser}@internal.local`).trim();
    this.createUser({
      username: envUser,
      fullName,
      email,
      department: 'Phòng Đảm bảo chất lượng',
      roleId: 'role_admin',
      dataScope: 'all',
      password: envPass,
      mustChangePassword: false,
    });
    return { created: true, username: envUser };
  }

  public listRoles(): RoleDefinition[] {
    const rows = this.db
      .prepare(`SELECT * FROM roles ORDER BY is_system DESC, code ASC`)
      .all() as {
      id: string;
      code: string;
      name: string;
      description: string;
      default_scope: DataScope;
      permissions_json: string;
      is_system: number;
      created_at: string;
      updated_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      defaultScope: r.default_scope,
      permissions: JSON.parse(r.permissions_json || '[]') as PermissionKey[],
      isSystem: Boolean(r.is_system),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public upsertRole(role: {
    id?: string;
    code: string;
    name: string;
    description: string;
    defaultScope: DataScope;
    permissions: PermissionKey[];
  }): RoleDefinition {
    const now = new Date().toISOString();
    const existing = role.id
      ? (this.db.prepare(`SELECT * FROM roles WHERE id = ?`).get(role.id) as
          | { id: string; is_system: number; created_at: string }
          | undefined)
      : undefined;
    const id = existing?.id || `role_${crypto.randomBytes(5).toString('hex')}`;
    const code = role.code.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');

    this.db
      .prepare(
        `INSERT INTO roles (id, code, name, description, default_scope, permissions_json, is_system, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          default_scope = excluded.default_scope,
          permissions_json = excluded.permissions_json,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        code,
        role.name.trim(),
        role.description.trim(),
        role.defaultScope,
        JSON.stringify(Array.from(new Set(role.permissions))),
        existing?.is_system ?? 0,
        existing?.created_at || now,
        now
      );

    return this.listRoles().find((r) => r.id === id)!;
  }

  private mapUserRow(r: {
    id: string;
    username: string;
    full_name: string;
    email: string;
    department: string;
    role_id: string;
    role_code: string;
    role_name: string;
    role_permissions_json: string;
    custom_permissions_json: string | null;
    data_scope: DataScope;
    assigned_campaign_ids_json: string;
    status: 'active' | 'locked';
    must_change_password: number;
    last_login_at: string | null;
    created_at: string;
    updated_at: string;
  }): UserProfile {
    const rolePerms = JSON.parse(r.role_permissions_json || '[]') as PermissionKey[];
    const customPerms = r.custom_permissions_json
      ? (JSON.parse(r.custom_permissions_json) as PermissionKey[])
      : null;
    return {
      uid: r.id,
      username: r.username,
      displayName: r.full_name,
      email: r.email,
      department: r.department,
      role: (r.role_code as UserRole) || 'staff',
      roleId: r.role_id,
      roleName: r.role_name,
      permissions: customPerms ?? rolePerms,
      dataScope: r.data_scope,
      status: r.status,
      mustChangePassword: Boolean(r.must_change_password),
      assignedCampaignIds: JSON.parse(r.assigned_campaign_ids_json || '[]') as string[],
      lastLoginAt: r.last_login_at || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public getUserById(userId: string): UserProfile | null {
    const row = this.db
      .prepare(
        `SELECT u.*, r.code AS role_code, r.name AS role_name, r.permissions_json AS role_permissions_json
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.id = ?`
      )
      .get(userId) as Parameters<InternalDb['mapUserRow']>[0] | undefined;
    return row ? this.mapUserRow(row) : null;
  }

  public listUsers(): UserProfile[] {
    const rows = this.db
      .prepare(
        `SELECT u.*, r.code AS role_code, r.name AS role_name, r.permissions_json AS role_permissions_json
         FROM users u
         JOIN roles r ON r.id = u.role_id
         ORDER BY u.created_at ASC`
      )
      .all() as unknown as Parameters<InternalDb['mapUserRow']>[0][];
    return rows.map((r) => this.mapUserRow(r));
  }

  public createUser(input: {
    username: string;
    fullName: string;
    email: string;
    department?: string;
    roleId: string;
    customPermissions?: PermissionKey[] | null;
    dataScope?: DataScope;
    assignedCampaignIds?: string[];
    password: string;
    mustChangePassword?: boolean;
  }): UserProfile {
    const username = input.username.trim().toLowerCase();
    const role = this.listRoles().find((r) => r.id === input.roleId || r.code === input.roleId);
    if (!role) {
      throw new Error('Vai trò được chọn không tồn tại.');
    }
    const existing = this.db
      .prepare(`SELECT id FROM users WHERE LOWER(username) = ?`)
      .get(username) as { id: string } | undefined;
    if (existing) {
      throw new Error(`Tên đăng nhập "${username}" đã tồn tại.`);
    }

    const id = `usr_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const pwHash = hashPassword(input.password);

    this.db
      .prepare(
        `INSERT INTO users (
          id, username, full_name, email, department, role_id, custom_permissions_json,
          data_scope, assigned_campaign_ids_json, status, password_hash, must_change_password,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
      )
      .run(
        id,
        username,
        input.fullName.trim(),
        input.email.trim(),
        (input.department || '').trim(),
        role.id,
        input.customPermissions ? JSON.stringify(Array.from(new Set(input.customPermissions))) : null,
        input.dataScope || role.defaultScope,
        JSON.stringify(input.assignedCampaignIds || []),
        pwHash,
        input.mustChangePassword ? 1 : 0,
        now,
        now
      );

    return this.getUserById(id)!;
  }

  public updateUser(
    userId: string,
    patch: Partial<{
      fullName: string;
      email: string;
      department: string;
      roleId: string;
      customPermissions: PermissionKey[] | null;
      dataScope: DataScope;
      assignedCampaignIds: string[];
      status: 'active' | 'locked';
      mustChangePassword: boolean;
      newPassword: string;
    }>
  ): UserProfile {
    const existing = this.getUserById(userId);
    if (!existing) throw new Error('Không tìm thấy tài khoản người dùng.');
    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [now];

    if (patch.fullName !== undefined) {
      sets.push('full_name = ?');
      params.push(patch.fullName.trim());
    }
    if (patch.email !== undefined) {
      sets.push('email = ?');
      params.push(patch.email.trim());
    }
    if (patch.department !== undefined) {
      sets.push('department = ?');
      params.push(patch.department.trim());
    }
    if (patch.roleId !== undefined) {
      const role = this.listRoles().find((r) => r.id === patch.roleId || r.code === patch.roleId);
      if (!role) throw new Error('Vai trò không hợp lệ.');
      sets.push('role_id = ?');
      params.push(role.id);
    }
    if (patch.customPermissions !== undefined) {
      sets.push('custom_permissions_json = ?');
      params.push(
        patch.customPermissions
          ? JSON.stringify(Array.from(new Set(patch.customPermissions)))
          : null
      );
    }
    if (patch.dataScope !== undefined) {
      sets.push('data_scope = ?');
      params.push(patch.dataScope);
    }
    if (patch.assignedCampaignIds !== undefined) {
      sets.push('assigned_campaign_ids_json = ?');
      params.push(JSON.stringify(patch.assignedCampaignIds));
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
      if (patch.status === 'locked') {
        this.revokeAllUserSessions(userId);
      }
    }
    if (patch.mustChangePassword !== undefined) {
      sets.push('must_change_password = ?');
      params.push(patch.mustChangePassword ? 1 : 0);
    }
    if (patch.newPassword !== undefined && patch.newPassword.length > 0) {
      sets.push('password_hash = ?');
      params.push(hashPassword(patch.newPassword));
    }

    params.push(userId);
    this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getUserById(userId)!;
  }

  public authenticateUser(
    usernameOrEmail: string,
    password: string
  ): { ok: true; user: UserProfile } | { ok: false; error: string } {
    const key = usernameOrEmail.trim().toLowerCase();
    const row = this.db
      .prepare(
        `SELECT u.id, u.password_hash, u.status
         FROM users u
         WHERE LOWER(u.username) = ? OR LOWER(u.email) = ?
         LIMIT 1`
      )
      .get(key, key) as
      | { id: string; password_hash: string; status: 'active' | 'locked' }
      | undefined;

    if (!row || !verifyPassword(password, row.password_hash)) {
      return { ok: false, error: 'Tên đăng nhập hoặc mật khẩu không chính xác.' };
    }
    if (row.status === 'locked') {
      return {
        ok: false,
        error: 'Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên hệ thống.',
      };
    }

    const now = new Date().toISOString();
    this.db.prepare(`UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?`).run(
      now,
      now,
      row.id
    );
    const profile = this.getUserById(row.id)!;
    return { ok: true, user: profile };
  }

  public verifyUserPassword(userId: string, password: string): boolean {
    const row = this.db
      .prepare(`SELECT password_hash FROM users WHERE id = ?`)
      .get(userId) as { password_hash: string } | undefined;
    return row ? verifyPassword(password, row.password_hash) : false;
  }

  public createSession(
    userId: string,
    ttlHours = Number(process.env.SESSION_TTL_HOURS || 24),
    meta: { ip?: string; userAgent?: string } = {}
  ): { token: string; expiresAt: string } {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(token);
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + Math.max(1, ttlHours) * 3600 * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO user_sessions (id, user_id, token_hash, ip_address, user_agent, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `ses_${crypto.randomBytes(6).toString('hex')}`,
        userId,
        tokenHash,
        (meta.ip || '').slice(0, 80),
        (meta.userAgent || '').slice(0, 240),
        new Date(nowMs).toISOString(),
        expiresAt
      );
    return { token, expiresAt };
  }

  public verifySessionToken(token: string): UserProfile | null {
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const row = this.db
      .prepare(
        `SELECT user_id, expires_at, revoked_at FROM user_sessions WHERE token_hash = ? LIMIT 1`
      )
      .get(tokenHash) as
      | { user_id: string; expires_at: string; revoked_at: string | null }
      | undefined;
    if (!row || row.revoked_at) return null;
    if (Date.parse(row.expires_at) <= Date.now()) return null;

    const user = this.getUserById(row.user_id);
    if (!user || user.status !== 'active') return null;
    return user;
  }

  public revokeSessionToken(token: string): void {
    if (!token) return;
    const tokenHash = hashSessionToken(token);
    this.db
      .prepare(`UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ?`)
      .run(new Date().toISOString(), tokenHash);
  }

  public revokeAllUserSessions(userId: string): void {
    this.db
      .prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .run(new Date().toISOString(), userId);
  }

  // ==================== ACADEMIC YEARS ====================

  public listAcademicYears(): AcademicYear[] {
    const rows = this.db
      .prepare(`SELECT * FROM academic_years ORDER BY is_default DESC, start_date DESC`)
      .all() as {
      id: string;
      code: string;
      name: string;
      start_date: string;
      end_date: string;
      status: AcademicYearStatus;
      is_default: number;
      notes: string;
      owner_id: string;
      department: string;
      created_at: string;
      updated_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      startDate: r.start_date,
      endDate: r.end_date,
      status: r.status,
      isDefault: Boolean(r.is_default),
      notes: r.notes,
      ownerId: r.owner_id,
      department: r.department || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public saveAcademicYear(year: AcademicYear): AcademicYear {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (year.isDefault) {
        this.db.prepare(`UPDATE academic_years SET is_default = 0`).run();
      }
      this.db
        .prepare(
          `INSERT INTO academic_years (
            id, code, name, start_date, end_date, status, is_default, notes, owner_id, department, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            code = excluded.code,
            name = excluded.name,
            start_date = excluded.start_date,
            end_date = excluded.end_date,
            status = excluded.status,
            is_default = excluded.is_default,
            notes = excluded.notes,
            updated_at = excluded.updated_at`
        )
        .run(
          year.id,
          year.code.trim(),
          year.name.trim(),
          year.startDate,
          year.endDate,
          year.status,
          year.isDefault ? 1 : 0,
          year.notes || '',
          year.ownerId,
          year.department || '',
          year.createdAt || now,
          now
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listAcademicYears().find((y) => y.id === year.id)!;
  }

  public setDefaultAcademicYear(yearId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE academic_years SET is_default = 0`).run();
      this.db
        .prepare(`UPDATE academic_years SET is_default = 1, updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), yearId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public deleteAcademicYear(yearId: string): void {
    const cnt = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM survey_periods WHERE academic_year_id = ?`)
      .get(yearId) as { cnt: number };
    if (Number(cnt?.cnt || 0) > 0) {
      throw new Error('Không thể xóa năm học vì đang có kỳ lấy ý kiến trực thuộc.');
    }
    this.db.prepare(`DELETE FROM academic_years WHERE id = ?`).run(yearId);
  }

  // ==================== SURVEY CAMPAIGNS ====================

  private mapCampaignRow(r: {
    id: string;
    code: string;
    name: string;
    academic_year_id: string;
    academic_year_name: string;
    target_audience: string;
    year: number;
    start_date: string;
    end_date: string;
    purpose: string;
    survey_url: string;
    sender_provider: string | null;
    sender_account_id: string | null;
    sender_account_email: string | null;
    status: CampaignStatus;
    notes: string;
    owner_id: string;
    department: string;
    collaborator_uids_json: string;
    template_round1_json: string;
    template_round2_json: string;
    created_at: string;
    updated_at: string;
  }): Campaign {
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      academicYearId: r.academic_year_id,
      academicYearName: r.academic_year_name,
      targetAudience: r.target_audience,
      year: Number(r.year),
      startDate: r.start_date,
      endDate: r.end_date,
      purpose: r.purpose,
      surveyUrl: r.survey_url,
      senderProvider: (r.sender_provider as EmailProviderType | null) || undefined,
      senderAccountId: r.sender_account_id || undefined,
      senderAccountEmail: r.sender_account_email || undefined,
      status: r.status,
      notes: r.notes,
      ownerId: r.owner_id,
      department: r.department || '',
      collaboratorUids: JSON.parse(r.collaborator_uids_json || '[]') as string[],
      templateRound1: JSON.parse(r.template_round1_json) as EmailTemplateConfig,
      templateRound2: JSON.parse(r.template_round2_json) as EmailTemplateConfig,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public listCampaignsForUser(user: UserProfile): Campaign[] {
    const rows = this.db
      .prepare(`SELECT * FROM survey_periods ORDER BY created_at DESC`)
      .all() as unknown as Parameters<InternalDb['mapCampaignRow']>[0][];
    const all = rows.map((r) => this.mapCampaignRow(r));
    if (user.role === 'admin' || user.dataScope === 'all') {
      return all;
    }
    const assigned = new Set(user.assignedCampaignIds || []);
    return all.filter((c) => {
      if (c.ownerId === user.uid || assigned.has(c.id)) return true;
      if (c.collaboratorUids?.includes(user.uid)) return true;
      if (
        user.dataScope === 'department' &&
        user.department &&
        c.department &&
        user.department.trim().toLowerCase() === c.department.trim().toLowerCase()
      ) {
        return true;
      }
      return false;
    });
  }

  public getCampaignById(campaignId: string): Campaign | null {
    const row = this.db
      .prepare(`SELECT * FROM survey_periods WHERE id = ?`)
      .get(campaignId) as Parameters<InternalDb['mapCampaignRow']>[0] | undefined;
    return row ? this.mapCampaignRow(row) : null;
  }

  public saveCampaign(c: Campaign): Campaign {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO survey_periods (
          id, code, name, academic_year_id, academic_year_name, target_audience, year, start_date, end_date,
          purpose, survey_url, sender_provider, sender_account_id, sender_account_email, status, notes, owner_id,
          department, collaborator_uids_json, template_round1_json, template_round2_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = excluded.code,
          name = excluded.name,
          academic_year_id = excluded.academic_year_id,
          academic_year_name = excluded.academic_year_name,
          target_audience = excluded.target_audience,
          year = excluded.year,
          start_date = excluded.start_date,
          end_date = excluded.end_date,
          purpose = excluded.purpose,
          survey_url = excluded.survey_url,
          sender_provider = excluded.sender_provider,
          sender_account_id = excluded.sender_account_id,
          sender_account_email = excluded.sender_account_email,
          status = excluded.status,
          notes = excluded.notes,
          department = excluded.department,
          collaborator_uids_json = excluded.collaborator_uids_json,
          template_round1_json = excluded.template_round1_json,
          template_round2_json = excluded.template_round2_json,
          updated_at = excluded.updated_at`
      )
      .run(
        c.id,
        c.code.trim(),
        c.name.trim(),
        c.academicYearId,
        c.academicYearName,
        c.targetAudience,
        c.year,
        c.startDate,
        c.endDate,
        c.purpose || '',
        c.surveyUrl || '',
        c.senderProvider || null,
        c.senderAccountId || null,
        c.senderAccountEmail || null,
        c.status,
        c.notes || '',
        c.ownerId,
        c.department || '',
        JSON.stringify(c.collaboratorUids || []),
        JSON.stringify(c.templateRound1),
        JSON.stringify(c.templateRound2),
        c.createdAt || now,
        now
      );
    return this.getCampaignById(c.id)!;
  }

  public deleteCampaign(campaignId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM recipients WHERE campaign_id = ?`).run(campaignId);
      this.db.prepare(`DELETE FROM send_logs WHERE campaign_id = ?`).run(campaignId);
      this.db.prepare(`DELETE FROM reconciliations WHERE campaign_id = ?`).run(campaignId);
      this.db.prepare(`DELETE FROM tracking_events WHERE campaign_id = ?`).run(campaignId);
      this.db.prepare(`DELETE FROM survey_periods WHERE id = ?`).run(campaignId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ==================== RECIPIENTS, LOGS & RECONCILIATIONS ====================

  private mapRecipientRow(r: {
    id: string;
    campaign_id: string;
    owner_id: string;
    stt: number;
    full_name: string;
    email: string;
    is_valid_email: number;
    department: string;
    group_name: string;
    notes: string;
    send_status_1: Recipient['sendStatus1'];
    sent_at_1: string | null;
    send_error_1: string | null;
    open_status: Recipient['openStatus'];
    opened_at: string | null;
    response_status: Recipient['responseStatus'];
    responded_at: string | null;
    responded_before_reminder: number | null;
    manual_verified: number;
    reminder_status: Recipient['reminderStatus'];
    reminder_sent_at: string | null;
    reminder_error: string | null;
    created_at: string;
    updated_at: string;
  }): Recipient {
    return {
      id: r.id,
      campaignId: r.campaign_id,
      ownerId: r.owner_id,
      stt: Number(r.stt),
      fullName: r.full_name,
      email: r.email,
      isValidEmail: Boolean(r.is_valid_email),
      department: r.department,
      group: r.group_name,
      notes: r.notes,
      sendStatus1: r.send_status_1,
      sentAt1: r.sent_at_1 || undefined,
      sendError1: r.send_error_1 || undefined,
      openStatus: r.open_status,
      openedAt: r.opened_at || undefined,
      responseStatus: r.response_status,
      respondedAt: r.responded_at || undefined,
      respondedBeforeReminder:
        r.responded_before_reminder === null ? undefined : Boolean(r.responded_before_reminder),
      manualVerified: Boolean(r.manual_verified),
      reminderStatus: r.reminder_status,
      reminderSentAt: r.reminder_sent_at || undefined,
      reminderError: r.reminder_error || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public listRecipientsByCampaign(campaignId: string): Recipient[] {
    const rows = this.db
      .prepare(`SELECT * FROM recipients WHERE campaign_id = ? ORDER BY stt ASC, created_at ASC`)
      .all(campaignId) as unknown as Parameters<InternalDb['mapRecipientRow']>[0][];
    return rows.map((r) => this.mapRecipientRow(r));
  }

  public listRecipientsMapForCampaignIds(campaignIds: string[]): Record<string, Recipient[]> {
    const out: Record<string, Recipient[]> = {};
    for (const cid of campaignIds) {
      out[cid] = this.listRecipientsByCampaign(cid);
    }
    return out;
  }

  public upsertRecipientsBatch(campaignId: string, items: Recipient[]): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `INSERT INTO recipients (
          id, campaign_id, owner_id, stt, full_name, email, is_valid_email, department, group_name, notes,
          send_status_1, sent_at_1, send_error_1, open_status, opened_at, response_status, responded_at,
          responded_before_reminder, manual_verified, reminder_status, reminder_sent_at, reminder_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          stt = excluded.stt,
          full_name = excluded.full_name,
          email = excluded.email,
          is_valid_email = excluded.is_valid_email,
          department = excluded.department,
          group_name = excluded.group_name,
          notes = excluded.notes,
          send_status_1 = excluded.send_status_1,
          sent_at_1 = excluded.sent_at_1,
          send_error_1 = excluded.send_error_1,
          open_status = excluded.open_status,
          opened_at = excluded.opened_at,
          response_status = excluded.response_status,
          responded_at = excluded.responded_at,
          responded_before_reminder = excluded.responded_before_reminder,
          manual_verified = excluded.manual_verified,
          reminder_status = excluded.reminder_status,
          reminder_sent_at = excluded.reminder_sent_at,
          reminder_error = excluded.reminder_error,
          updated_at = excluded.updated_at`
      );
      for (const r of items) {
        stmt.run(
          r.id,
          campaignId,
          r.ownerId,
          r.stt,
          r.fullName,
          r.email,
          r.isValidEmail ? 1 : 0,
          r.department || '',
          r.group || '',
          r.notes || '',
          r.sendStatus1,
          r.sentAt1 || null,
          r.sendError1 || null,
          r.openStatus,
          r.openedAt || null,
          r.responseStatus,
          r.respondedAt || null,
          r.respondedBeforeReminder === undefined ? null : r.respondedBeforeReminder ? 1 : 0,
          r.manualVerified ? 1 : 0,
          r.reminderStatus,
          r.reminderSentAt || null,
          r.reminderError || null,
          r.createdAt || now,
          now
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public syncRecipientSendOutcome(opts: {
    campaignId: string;
    recipientId: string;
    round: 1 | 2;
    status: 'sent' | 'failed' | 'bounced' | 'pending_confirm';
    sentAt: string;
    errorMessage?: string;
    provider: EmailProviderType;
    accountId: string;
    accountEmail: string;
    subject: string;
    messageId?: string;
    ownerId: string;
  }): void {
    const rec = this.db
      .prepare(`SELECT * FROM recipients WHERE id = ? AND campaign_id = ?`)
      .get(opts.recipientId, opts.campaignId) as
      | Parameters<InternalDb['mapRecipientRow']>[0]
      | undefined;

    const now = new Date().toISOString();
    if (rec) {
      if (opts.round === 1) {
        const nextOpen =
          opts.status === 'sent' && rec.open_status === 'unknown'
            ? 'not_recorded'
            : rec.open_status;
        this.db
          .prepare(
            `UPDATE recipients
             SET send_status_1 = ?, sent_at_1 = ?, send_error_1 = ?, open_status = ?, updated_at = ?
             WHERE id = ? AND campaign_id = ?`
          )
          .run(
            opts.status,
            opts.sentAt,
            opts.errorMessage || null,
            nextOpen,
            now,
            opts.recipientId,
            opts.campaignId
          );
      } else {
        const nextRem =
          opts.status === 'sent'
            ? rec.response_status === 'responded'
              ? 'responded_after'
              : 'not_responded_after'
            : opts.status === 'pending_confirm'
            ? 'pending_confirm'
            : 'failed';
        this.db
          .prepare(
            `UPDATE recipients
             SET reminder_status = ?, reminder_sent_at = ?, reminder_error = ?, updated_at = ?
             WHERE id = ? AND campaign_id = ?`
          )
          .run(
            nextRem,
            opts.sentAt,
            opts.errorMessage || null,
            now,
            opts.recipientId,
            opts.campaignId
          );
      }
    }

    this.addSendLogsBatch(opts.campaignId, [
      {
        id: `slog_${crypto.randomBytes(8).toString('hex')}`,
        campaignId: opts.campaignId,
        ownerId: opts.ownerId,
        recipientId: opts.recipientId,
        recipientEmail: rec?.email || '',
        recipientName: rec?.full_name || '',
        round: opts.round,
        provider: opts.provider,
        senderAccountId: opts.accountId,
        senderAccountEmail: opts.accountEmail,
        subject: opts.subject,
        status: opts.status,
        messageId: opts.messageId,
        errorMessage: opts.errorMessage,
        sentAt: opts.sentAt,
        createdAt: now,
      },
    ]);
  }

  public deleteRecipient(campaignId: string, recipientId: string): void {
    this.db
      .prepare(`DELETE FROM recipients WHERE id = ? AND campaign_id = ?`)
      .run(recipientId, campaignId);
  }

  public listSendLogs(campaignId: string): SendLog[] {
    const rows = this.db
      .prepare(`SELECT * FROM send_logs WHERE campaign_id = ? ORDER BY sent_at DESC LIMIT 300`)
      .all(campaignId) as {
      id: string;
      campaign_id: string;
      owner_id: string;
      recipient_id: string;
      recipient_email: string;
      recipient_name: string;
      round: number;
      provider: EmailProviderType;
      sender_account_id: string | null;
      sender_account_email: string | null;
      subject: string;
      status: SendLog['status'];
      message_id: string | null;
      error_message: string | null;
      sent_at: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      campaignId: r.campaign_id,
      ownerId: r.owner_id,
      recipientId: r.recipient_id,
      recipientEmail: r.recipient_email,
      recipientName: r.recipient_name,
      round: r.round === 2 ? 2 : 1,
      provider: r.provider,
      senderAccountId: r.sender_account_id || undefined,
      senderAccountEmail: r.sender_account_email || undefined,
      subject: r.subject,
      status: r.status,
      messageId: r.message_id || undefined,
      errorMessage: r.error_message || undefined,
      sentAt: r.sent_at,
      createdAt: r.created_at,
    }));
  }

  public addSendLogsBatch(campaignId: string, logs: SendLog[]): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO send_logs (
        id, campaign_id, owner_id, recipient_id, recipient_email, recipient_name,
        round, provider, sender_account_id, sender_account_email, subject, status,
        message_id, error_message, sent_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const l of logs) {
      stmt.run(
        l.id,
        campaignId,
        l.ownerId,
        l.recipientId,
        l.recipientEmail,
        l.recipientName,
        l.round,
        l.provider,
        l.senderAccountId || null,
        l.senderAccountEmail || null,
        l.subject,
        l.status,
        l.messageId || null,
        l.errorMessage || null,
        l.sentAt,
        l.createdAt || l.sentAt
      );
    }
  }

  public listReconciliations(campaignId: string): ReconciliationRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM reconciliations WHERE campaign_id = ? ORDER BY created_at DESC LIMIT 100`)
      .all(campaignId) as {
      id: string;
      campaign_id: string;
      owner_id: string;
      file_name: string;
      sheet_name: string;
      total_rows: number;
      matched_count: number;
      manual_check_count: number;
      unlisted_count: number;
      duplicate_count: number;
      unlisted_entries_json: string;
      imported_by: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      campaignId: r.campaign_id,
      ownerId: r.owner_id,
      fileName: r.file_name,
      sheetName: r.sheet_name,
      totalRows: Number(r.total_rows),
      matchedCount: Number(r.matched_count),
      manualCheckCount: Number(r.manual_check_count),
      unlistedCount: Number(r.unlisted_count),
      duplicateCount: Number(r.duplicate_count),
      unlistedEntries: JSON.parse(r.unlisted_entries_json || '[]'),
      importedBy: r.imported_by,
      createdAt: r.created_at,
    }));
  }

  public addReconciliation(rec: ReconciliationRecord): void {
    this.db
      .prepare(
        `INSERT INTO reconciliations (
          id, campaign_id, owner_id, file_name, sheet_name, total_rows, matched_count,
          manual_check_count, unlisted_count, duplicate_count, unlisted_entries_json, imported_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.campaignId,
        rec.ownerId,
        rec.fileName,
        rec.sheetName,
        rec.totalRows,
        rec.matchedCount,
        rec.manualCheckCount,
        rec.unlistedCount,
        rec.duplicateCount,
        JSON.stringify(rec.unlistedEntries || []),
        rec.importedBy,
        rec.createdAt
      );
  }

  // ==================== TRACKING EVENTS ====================

  public createTrackingToken(entry: {
    token: string;
    campaignId: string;
    recipientId: string;
    round: 1 | 2;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tracking_events (token, campaign_id, recipient_id, round, created_at, open_count)
         VALUES (?, ?, ?, ?, ?, 0)`
      )
      .run(entry.token, entry.campaignId, entry.recipientId, entry.round, entry.createdAt);
  }

  public recordTrackingOpen(token: string, userAgent: string): void {
    const row = this.db
      .prepare(`SELECT token, opened_at FROM tracking_events WHERE token = ?`)
      .get(token) as { token: string; opened_at: string | null } | undefined;
    if (!row) return;
    const likelyScanner = /GoogleImageProxy|Barracuda|Proofpoint|Mimecast|bot|crawler/i.test(
      userAgent
    );
    const openedAt = row.opened_at || new Date().toISOString();
    this.db
      .prepare(
        `UPDATE tracking_events
         SET open_count = open_count + 1,
             opened_at = ?,
             last_user_agent = ?,
             likely_scanner = ?
         WHERE token = ?`
      )
      .run(openedAt, userAgent.slice(0, 200), likelyScanner ? 1 : 0, token);
  }

  public listTrackingEvents(campaignId: string): TrackingEventRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM tracking_events WHERE campaign_id = ?`)
      .all(campaignId) as {
      token: string;
      campaign_id: string;
      recipient_id: string;
      round: number;
      created_at: string;
      opened_at: string | null;
      open_count: number;
      last_user_agent: string | null;
      likely_scanner: number;
    }[];
    return rows.map((r) => ({
      token: r.token,
      campaignId: r.campaign_id,
      recipientId: r.recipient_id,
      round: r.round === 2 ? 2 : 1,
      createdAt: r.created_at,
      openedAt: r.opened_at || undefined,
      openCount: Number(r.open_count),
      lastUserAgent: r.last_user_agent || undefined,
      likelyScanner: Boolean(r.likely_scanner),
    }));
  }

  // ==================== SYSTEM SETTINGS & SERVER/DB CONFIG ====================

  public getSystemConfig(): SystemConfig {
    const row = this.db
      .prepare(`SELECT * FROM system_settings WHERE id = 'default'`)
      .get() as
      | {
          organization_name: string;
          department_name: string;
          logo_data_url: string;
          retention_days: number;
          saved_templates_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      return { ...DEFAULT_SYSTEM_CONFIG };
    }
    return {
      organizationName: row.organization_name,
      departmentName: row.department_name,
      logoDataUrl: row.logo_data_url,
      retentionDays: Number(row.retention_days),
      savedTemplates: JSON.parse(row.saved_templates_json || '[]') as SavedEmailTemplate[],
      updatedAt: row.updated_at,
    };
  }

  public saveSystemConfig(cfg: SystemConfig): SystemConfig {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO system_settings (id, organization_name, department_name, logo_data_url, retention_days, saved_templates_json, updated_at)
         VALUES ('default', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          organization_name = excluded.organization_name,
          department_name = excluded.department_name,
          logo_data_url = excluded.logo_data_url,
          retention_days = excluded.retention_days,
          saved_templates_json = excluded.saved_templates_json,
          updated_at = excluded.updated_at`
      )
      .run(
        cfg.organizationName,
        cfg.departmentName,
        cfg.logoDataUrl || '',
        Number(cfg.retentionDays || 365),
        JSON.stringify(cfg.savedTemplates || []),
        now
      );
    return this.getSystemConfig();
  }

  public getServerDbConfigInternal(): ServerDbConfigInternal {
    const row = this.db
      .prepare(`SELECT * FROM server_db_config WHERE id = 'default'`)
      .get() as
      | {
          server_name: string;
          server_host: string;
          public_domain: string;
          port: number;
          api_base_url: string;
          cors_origins: string;
          timezone: string;
          db_type: DatabaseEngineType;
          sqlite_path: string;
          db_host: string;
          db_port: number;
          db_instance?: string;
          db_name: string;
          db_auth_type?: DatabaseAuthMethod;
          db_user: string;
          db_password_enc: string;
          db_schema: string;
          db_ssl: number;
          db_trust_server_certificate?: number;
          updated_at: string;
        }
      | undefined;
    const migrations = this.getAppliedMigrations();
    const tables = this.listTables();
    if (!row) {
      return {
        serverName: 'Máy chủ nội bộ Đảm bảo chất lượng',
        serverHost: '0.0.0.0',
        publicDomain: 'http://localhost:3000',
        port: 3000,
        apiBaseUrl: 'http://localhost:3000/api',
        corsOrigins: '',
        timezone: 'Asia/Ho_Chi_Minh',
        dbType: 'sqlite',
        sqlitePath: this.dbPath,
        dbHost: '127.0.0.1',
        dbPort: 5432,
        dbInstance: '',
        dbName: 'qa_email_survey',
        dbAuthType: 'sql',
        dbUser: '',
        hasDbPassword: false,
        dbSchema: 'public',
        dbSsl: false,
        dbTrustServerCertificate: false,
        migrationsCount: migrations.length,
        latestMigration: migrations[migrations.length - 1]?.version,
        tables,
        updatedAt: new Date().toISOString(),
      };
    }
    const plainPw = row.db_password_enc ? decryptString(row.db_password_enc) : '';
    return {
      serverName: row.server_name,
      serverHost: row.server_host,
      publicDomain: row.public_domain,
      port: Number(row.port),
      apiBaseUrl: row.api_base_url,
      corsOrigins: row.cors_origins,
      timezone: row.timezone,
      dbType: row.db_type,
      sqlitePath: row.sqlite_path,
      dbHost: row.db_host,
      dbPort: Number(row.db_port),
      dbInstance: row.db_instance || '',
      dbName: row.db_name,
      dbAuthType: row.db_auth_type === 'windows' ? 'windows' : 'sql',
      dbUser: row.db_user,
      hasDbPassword: Boolean(plainPw),
      dbPasswordPlain: plainPw,
      dbSchema: row.db_schema,
      dbSsl: Boolean(row.db_ssl),
      dbTrustServerCertificate: Boolean(row.db_trust_server_certificate),
      migrationsCount: migrations.length,
      latestMigration: migrations[migrations.length - 1]?.version,
      tables,
      updatedAt: row.updated_at,
    };
  }

  public getServerDbConfigPublic(): ServerDatabaseConfigPublic {
    const { dbPasswordPlain: _secret, ...pub } = this.getServerDbConfigInternal();
    return pub;
  }

  public saveServerDbConfig(input: {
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
  }): ServerDatabaseConfigPublic {
    const existing = this.getServerDbConfigInternal();
    const nextPassword =
      input.dbPassword && input.dbPassword.length > 0
        ? input.dbPassword
        : existing.dbPasswordPlain || '';
    const encPw = nextPassword ? encryptString(nextPassword) : '';
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE server_db_config SET
          server_name = ?, server_host = ?, public_domain = ?, port = ?, api_base_url = ?,
          cors_origins = ?, timezone = ?, db_type = ?, sqlite_path = ?, db_host = ?, db_port = ?,
          db_instance = ?, db_name = ?, db_auth_type = ?, db_user = ?, db_password_enc = ?,
          db_schema = ?, db_ssl = ?, db_trust_server_certificate = ?, updated_at = ?
         WHERE id = 'default'`
      )
      .run(
        input.serverName.trim(),
        input.serverHost.trim(),
        input.publicDomain.trim(),
        input.port,
        input.apiBaseUrl.trim(),
        input.corsOrigins.trim(),
        input.timezone.trim() || 'Asia/Ho_Chi_Minh',
        input.dbType,
        input.sqlitePath.trim() || '.data/app.db',
        input.dbHost.trim() || '127.0.0.1',
        input.dbPort,
        (input.dbInstance || '').trim(),
        input.dbName.trim() || 'qa_email_survey',
        input.dbAuthType === 'windows' ? 'windows' : 'sql',
        input.dbUser.trim(),
        encPw,
        input.dbSchema.trim() || (input.dbType === 'mssql' ? 'dbo' : 'public'),
        input.dbSsl ? 1 : 0,
        input.dbTrustServerCertificate ? 1 : 0,
        now
      );

    return this.getServerDbConfigPublic();
  }

  // ==================== AUDIT LOGS, WORKER LOGS & BACKUP HISTORY ====================

  public addAuditLog(entry: {
    actorUid: string;
    actorUsername?: string;
    actorEmail: string;
    action: string;
    targetType: string;
    targetId: string;
    details: string;
    ipAddress?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (
          id, actor_uid, actor_username, actor_email, action, target_type, target_id, details, ip_address, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomBytes(6).toString('hex')}`,
        entry.actorUid,
        entry.actorUsername || '',
        entry.actorEmail,
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.details.slice(0, 600),
        (entry.ipAddress || '').slice(0, 80),
        new Date().toISOString()
      );
  }

  public listAuditLogs(opts: { actorUid?: string; limit?: number } = {}): AuditLog[] {
    const limit = Math.min(500, Math.max(1, opts.limit ?? 150));
    const rows = (
      opts.actorUid
        ? this.db
            .prepare(`SELECT * FROM audit_logs WHERE actor_uid = ? ORDER BY created_at DESC LIMIT ?`)
            .all(opts.actorUid, limit)
        : this.db
            .prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?`)
            .all(limit)
    ) as {
      id: string;
      actor_uid: string;
      actor_username: string;
      actor_email: string;
      action: string;
      target_type: string;
      target_id: string;
      details: string;
      ip_address: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      actorUid: r.actor_uid,
      actorUsername: r.actor_username || undefined,
      actorEmail: r.actor_email,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details,
      ipAddress: r.ip_address || undefined,
      createdAt: r.created_at,
    }));
  }

  public addWorkerLog(entry: {
    level: 'info' | 'warn' | 'error';
    workerId: string;
    jobId?: string;
    message: string;
    details?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO worker_logs (id, level, worker_id, job_id, message, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `wlog_${crypto.randomBytes(6).toString('hex')}`,
        entry.level,
        entry.workerId,
        entry.jobId || null,
        entry.message.slice(0, 500),
        entry.details ? entry.details.slice(0, 1000) : null,
        new Date().toISOString()
      );
  }

  public listWorkerLogs(limit = 100): WorkerLogRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM worker_logs ORDER BY created_at DESC LIMIT ?`)
      .all(Math.min(500, Math.max(1, limit))) as {
      id: string;
      level: 'info' | 'warn' | 'error';
      worker_id: string;
      job_id: string | null;
      message: string;
      details: string | null;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      level: r.level,
      workerId: r.worker_id,
      jobId: r.job_id || undefined,
      message: r.message,
      details: r.details || undefined,
      createdAt: r.created_at,
    }));
  }

  public tryAcquireWorkerLease(opts: {
    workerId: string;
    pid: number;
    mode: 'embedded' | 'standalone';
    leaseDurationMs?: number;
    lastStartedAt: string;
    lastJobAt?: string | null;
    lastError?: string | null;
  }): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresIso = new Date(nowMs + (opts.leaseDurationMs ?? 20_000)).toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db
        .prepare(`SELECT * FROM worker_status WHERE id = 'primary_email_worker'`)
        .get() as
        | {
            worker_id: string;
            status: string;
            lease_expires_at: string;
            last_job_at: string | null;
          }
        | undefined;

      if (
        current &&
        current.worker_id !== opts.workerId &&
        current.status === 'active' &&
        Date.parse(current.lease_expires_at) > nowMs
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }

      this.db
        .prepare(
          `INSERT INTO worker_status (
            id, worker_id, pid, status, mode, last_started_at, last_heartbeat_at, lease_expires_at,
            last_job_at, last_error, updated_at
          ) VALUES ('primary_email_worker', ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            worker_id = excluded.worker_id,
            pid = excluded.pid,
            status = 'active',
            mode = excluded.mode,
            last_started_at = excluded.last_started_at,
            last_heartbeat_at = excluded.last_heartbeat_at,
            lease_expires_at = excluded.lease_expires_at,
            last_job_at = COALESCE(excluded.last_job_at, worker_status.last_job_at),
            last_error = excluded.last_error,
            updated_at = excluded.updated_at`
        )
        .run(
          opts.workerId,
          opts.pid,
          opts.mode,
          opts.lastStartedAt,
          nowIso,
          leaseExpiresIso,
          opts.lastJobAt ?? current?.last_job_at ?? null,
          opts.lastError ?? null,
          nowIso
        );
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public releaseWorkerLease(workerId: string): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE worker_status
         SET status = 'stopped', lease_expires_at = ?, updated_at = ?
         WHERE id = 'primary_email_worker' AND worker_id = ?`
      )
      .run(nowIso, nowIso, workerId);
  }

  public getWorkerStatusRow(): {
    workerId: string;
    pid: number;
    status: 'active' | 'stopped' | 'stale';
    mode: 'embedded' | 'standalone';
    lastStartedAt: string;
    lastHeartbeatAt: string;
    leaseExpiresAt: string;
    lastJobAt?: string;
    lastError?: string;
  } | null {
    const row = this.db
      .prepare(`SELECT * FROM worker_status WHERE id = 'primary_email_worker'`)
      .get() as
      | {
          worker_id: string;
          pid: number;
          status: string;
          mode: 'embedded' | 'standalone';
          last_started_at: string;
          last_heartbeat_at: string;
          lease_expires_at: string;
          last_job_at: string | null;
          last_error: string | null;
        }
      | undefined;
    if (!row) return null;
    const isExpired = Date.parse(row.lease_expires_at) <= Date.now();
    const derivedStatus: 'active' | 'stopped' | 'stale' =
      row.status === 'stopped' ? 'stopped' : isExpired ? 'stale' : 'active';
    return {
      workerId: row.worker_id,
      pid: Number(row.pid),
      status: derivedStatus,
      mode: row.mode,
      lastStartedAt: row.last_started_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      leaseExpiresAt: row.lease_expires_at,
      lastJobAt: row.last_job_at || undefined,
      lastError: row.last_error || undefined,
    };
  }

  public getBackupConfig(): BackupConfig {
    const row = this.db
      .prepare(`SELECT * FROM backup_config WHERE id = 'default' LIMIT 1`)
      .get() as
      | {
          backup_dir: string;
          auto_enabled: number;
          frequency: BackupFrequency;
          schedule_time: string;
          weekly_day: number;
          monthly_day: number;
          scope: BackupScope;
          retention_days: number;
          max_retained_backups: number;
          auto_prune_enabled: number;
          last_run_at: string | null;
          last_run_status: BackupJobStatus;
          last_run_error: string | null;
          last_scheduled_key: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return {
        backupDir: '.data/backups',
        autoEnabled: false,
        frequency: 'daily',
        scheduleTime: '02:00',
        weeklyDay: 0,
        monthlyDay: 1,
        scope: 'all',
        retentionDays: 30,
        maxRetainedBackups: 15,
        autoPruneEnabled: false,
        lastRunStatus: 'idle',
        updatedAt: new Date().toISOString(),
      };
    }

    return {
      backupDir: row.backup_dir || '.data/backups',
      autoEnabled: Boolean(row.auto_enabled),
      frequency: row.frequency || 'daily',
      scheduleTime: row.schedule_time || '02:00',
      weeklyDay: Number(row.weekly_day ?? 0),
      monthlyDay: Number(row.monthly_day ?? 1),
      scope: row.scope || 'all',
      retentionDays: Number(row.retention_days ?? 30),
      maxRetainedBackups: Number(row.max_retained_backups ?? 15),
      autoPruneEnabled: Boolean(row.auto_prune_enabled),
      lastRunAt: row.last_run_at || undefined,
      lastRunStatus: row.last_run_status || 'idle',
      lastRunError: row.last_run_error || undefined,
      lastScheduledKey: row.last_scheduled_key || undefined,
      updatedAt: row.updated_at,
    };
  }

  public saveBackupConfig(
    patch: Partial<
      Pick<
        BackupConfig,
        | 'backupDir'
        | 'autoEnabled'
        | 'frequency'
        | 'scheduleTime'
        | 'weeklyDay'
        | 'monthlyDay'
        | 'scope'
        | 'retentionDays'
        | 'maxRetainedBackups'
        | 'autoPruneEnabled'
      >
    >
  ): BackupConfig {
    const cur = this.getBackupConfig();
    const next: BackupConfig = {
      ...cur,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO backup_config (
          id, backup_dir, auto_enabled, frequency, schedule_time, weekly_day, monthly_day,
          scope, retention_days, max_retained_backups, auto_prune_enabled,
          last_run_at, last_run_status, last_run_error, last_scheduled_key, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          backup_dir = excluded.backup_dir,
          auto_enabled = excluded.auto_enabled,
          frequency = excluded.frequency,
          schedule_time = excluded.schedule_time,
          weekly_day = excluded.weekly_day,
          monthly_day = excluded.monthly_day,
          scope = excluded.scope,
          retention_days = excluded.retention_days,
          max_retained_backups = excluded.max_retained_backups,
          auto_prune_enabled = excluded.auto_prune_enabled,
          updated_at = excluded.updated_at`
      )
      .run(
        next.backupDir,
        next.autoEnabled ? 1 : 0,
        next.frequency,
        next.scheduleTime,
        next.weeklyDay,
        next.monthlyDay,
        next.scope,
        next.retentionDays,
        next.maxRetainedBackups,
        next.autoPruneEnabled ? 1 : 0,
        next.lastRunAt || null,
        next.lastRunStatus,
        next.lastRunError || null,
        next.lastScheduledKey || null,
        next.updatedAt
      );
    return this.getBackupConfig();
  }

  public updateBackupRunState(state: {
    lastRunAt?: string;
    lastRunStatus: BackupJobStatus;
    lastRunError?: string | null;
    lastScheduledKey?: string;
  }): void {
    const cur = this.getBackupConfig();
    this.db
      .prepare(
        `UPDATE backup_config
         SET last_run_at = ?,
             last_run_status = ?,
             last_run_error = ?,
             last_scheduled_key = ?,
             updated_at = ?
         WHERE id = 'default'`
      )
      .run(
        state.lastRunAt ?? cur.lastRunAt ?? null,
        state.lastRunStatus,
        state.lastRunError === null ? null : state.lastRunError ?? cur.lastRunError ?? null,
        state.lastScheduledKey ?? cur.lastScheduledKey ?? null,
        new Date().toISOString()
      );
  }

  public addBackupHistory(entry: {
    fileName: string;
    fileSize: number;
    dbType: string;
    createdBy: string;
    notes: string;
    status?: 'running' | 'success' | 'failed';
    triggerType?: BackupTriggerType;
    scope?: BackupScope;
    checksumSha256?: string;
    errorMessage?: string;
    restoredAt?: string;
  }): BackupHistoryRecord {
    const id = `bkp_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const status = entry.status || 'success';
    const triggerType = entry.triggerType || 'manual';
    const scope = entry.scope || 'all';
    const checksumSha256 = entry.checksumSha256 || '';
    this.db
      .prepare(
        `INSERT INTO backup_history (
          id, file_name, file_size, db_type, created_by, notes,
          status, trigger_type, scope, checksum_sha256, error_message, restored_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.fileName,
        entry.fileSize,
        entry.dbType,
        entry.createdBy,
        entry.notes,
        status,
        triggerType,
        scope,
        checksumSha256,
        entry.errorMessage || null,
        entry.restoredAt || null,
        now
      );
    return {
      id,
      fileName: entry.fileName,
      fileSize: entry.fileSize,
      dbType: entry.dbType,
      createdBy: entry.createdBy,
      notes: entry.notes,
      status,
      triggerType,
      scope,
      checksumSha256: checksumSha256 || undefined,
      errorMessage: entry.errorMessage,
      restoredAt: entry.restoredAt,
      createdAt: now,
    };
  }

  public updateBackupHistoryEntry(
    id: string,
    patch: {
      fileName?: string;
      fileSize?: number;
      status?: 'running' | 'success' | 'failed';
      checksumSha256?: string;
      errorMessage?: string | null;
      notes?: string;
    }
  ): BackupHistoryRecord | null {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.fileName !== undefined) {
      sets.push('file_name = ?');
      params.push(patch.fileName);
    }
    if (patch.fileSize !== undefined) {
      sets.push('file_size = ?');
      params.push(patch.fileSize);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.checksumSha256 !== undefined) {
      sets.push('checksum_sha256 = ?');
      params.push(patch.checksumSha256);
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(patch.errorMessage);
    }
    if (patch.notes !== undefined) {
      sets.push('notes = ?');
      params.push(patch.notes);
    }
    if (sets.length > 0) {
      params.push(id);
      this.db.prepare(`UPDATE backup_history SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    return this.listBackupHistory(200).find((b) => b.id === id) || null;
  }

  public markBackupRestored(fileName: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE backup_history SET restored_at = ? WHERE file_name = ?`)
      .run(now, fileName);
  }

  public deleteBackupHistoryByIds(ids: string[]): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(`DELETE FROM backup_history WHERE id = ?`);
    for (const id of ids) {
      stmt.run(id);
    }
  }

  public listBackupHistory(limit = 50): BackupHistoryRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM backup_history ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as {
      id: string;
      file_name: string;
      file_size: number;
      db_type: string;
      created_by: string;
      notes: string;
      status?: 'running' | 'success' | 'failed';
      trigger_type?: BackupTriggerType;
      scope?: BackupScope;
      checksum_sha256?: string;
      error_message?: string | null;
      restored_at: string | null;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      fileName: r.file_name,
      fileSize: Number(r.file_size),
      dbType: r.db_type,
      createdBy: r.created_by,
      notes: r.notes,
      status: r.status || 'success',
      triggerType: r.trigger_type || 'manual',
      scope: r.scope || 'all',
      checksumSha256: r.checksum_sha256 || undefined,
      errorMessage: r.error_message || undefined,
      restoredAt: r.restored_at || undefined,
      createdAt: r.created_at,
    }));
  }

  public listBackupAuditLogs(limit = 100): AuditLog[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_logs
         WHERE target_type IN ('backup', 'backup_config')
            OR action LIKE '%BACKUP%'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as {
      id: string;
      actor_uid: string;
      actor_username: string;
      actor_email: string;
      action: string;
      target_type: string;
      target_id: string;
      details: string;
      ip_address: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      actorUid: r.actor_uid,
      actorUsername: r.actor_username || undefined,
      actorEmail: r.actor_email,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details,
      ipAddress: r.ip_address || undefined,
      createdAt: r.created_at,
    }));
  }
}
