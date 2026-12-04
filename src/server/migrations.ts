import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { DEFAULT_ROLE_DEFINITIONS } from '../utils/permissions';
import {
  DEFAULT_SYSTEM_CONFIG,
  createSeedAcademicYears,
  createSeedCampaigns,
} from '../utils/seedData';

export interface AppliedMigration {
  version: string;
  name: string;
  applied_at: string;
}

interface MigrationDef {
  version: string;
  name: string;
  up: (db: DatabaseSync) => void;
}

const SQLITE_MIGRATIONS: MigrationDef[] = [
  {
    version: '001',
    name: 'auth_rbac_core',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS roles (
          id TEXT PRIMARY KEY,
          code TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          default_scope TEXT NOT NULL DEFAULT 'own',
          permissions_json TEXT NOT NULL,
          is_system INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT UNIQUE NOT NULL,
          full_name TEXT NOT NULL,
          email TEXT NOT NULL,
          department TEXT NOT NULL DEFAULT '',
          role_id TEXT NOT NULL,
          custom_permissions_json TEXT,
          data_scope TEXT NOT NULL DEFAULT 'own',
          assigned_campaign_ids_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active',
          password_hash TEXT NOT NULL,
          must_change_password INTEGER NOT NULL DEFAULT 0,
          last_login_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id);
        CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

        CREATE TABLE IF NOT EXISTS user_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          ip_address TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires ON user_sessions(expires_at);
      `);
    },
  },
  {
    version: '002',
    name: 'qa_business_tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS academic_years (
          id TEXT PRIMARY KEY,
          code TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          is_default INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          owner_id TEXT NOT NULL,
          department TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS survey_periods (
          id TEXT PRIMARY KEY,
          code TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          academic_year_id TEXT NOT NULL,
          academic_year_name TEXT NOT NULL,
          target_audience TEXT NOT NULL,
          year INTEGER NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT '',
          survey_url TEXT NOT NULL DEFAULT '',
          sender_provider TEXT,
          sender_account_id TEXT,
          sender_account_email TEXT,
          status TEXT NOT NULL DEFAULT 'draft',
          notes TEXT NOT NULL DEFAULT '',
          owner_id TEXT NOT NULL,
          department TEXT NOT NULL DEFAULT '',
          collaborator_uids_json TEXT NOT NULL DEFAULT '[]',
          template_round1_json TEXT NOT NULL,
          template_round2_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_survey_periods_year ON survey_periods(academic_year_id);

        CREATE TABLE IF NOT EXISTS recipients (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          stt INTEGER NOT NULL DEFAULT 1,
          full_name TEXT NOT NULL,
          email TEXT NOT NULL,
          is_valid_email INTEGER NOT NULL DEFAULT 1,
          department TEXT NOT NULL DEFAULT '',
          group_name TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          send_status_1 TEXT NOT NULL DEFAULT 'unsent',
          sent_at_1 TEXT,
          send_error_1 TEXT,
          open_status TEXT NOT NULL DEFAULT 'unknown',
          opened_at TEXT,
          response_status TEXT NOT NULL DEFAULT 'not_responded',
          responded_at TEXT,
          responded_before_reminder INTEGER,
          manual_verified INTEGER NOT NULL DEFAULT 0,
          reminder_status TEXT NOT NULL DEFAULT 'not_due',
          reminder_sent_at TEXT,
          reminder_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_recipients_campaign ON recipients(campaign_id, stt);
        CREATE INDEX IF NOT EXISTS idx_recipients_email ON recipients(campaign_id, email);

        CREATE TABLE IF NOT EXISTS send_logs (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          recipient_email TEXT NOT NULL,
          recipient_name TEXT NOT NULL,
          round INTEGER NOT NULL,
          provider TEXT NOT NULL,
          sender_account_id TEXT,
          sender_account_email TEXT,
          subject TEXT NOT NULL,
          status TEXT NOT NULL,
          message_id TEXT,
          error_message TEXT,
          sent_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_send_logs_campaign ON send_logs(campaign_id, sent_at DESC);

        CREATE TABLE IF NOT EXISTS reconciliations (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          file_name TEXT NOT NULL,
          sheet_name TEXT NOT NULL,
          total_rows INTEGER NOT NULL DEFAULT 0,
          matched_count INTEGER NOT NULL DEFAULT 0,
          manual_check_count INTEGER NOT NULL DEFAULT 0,
          unlisted_count INTEGER NOT NULL DEFAULT 0,
          duplicate_count INTEGER NOT NULL DEFAULT 0,
          unlisted_entries_json TEXT NOT NULL DEFAULT '[]',
          imported_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reconciliations_campaign ON reconciliations(campaign_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS tracking_events (
          token TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          round INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          opened_at TEXT,
          open_count INTEGER NOT NULL DEFAULT 0,
          last_user_agent TEXT,
          likely_scanner INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_tracking_campaign ON tracking_events(campaign_id);
      `);
    },
  },
  {
    version: '003',
    name: 'dispatch_worker_and_ops',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS account_daily_usage (
          account_id TEXT NOT NULL,
          usage_date TEXT NOT NULL,
          sent_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (account_id, usage_date)
        );

        CREATE TABLE IF NOT EXISTS account_runtime_state (
          account_id TEXT PRIMARY KEY,
          rate_limited_until TEXT,
          last_rate_limit_error TEXT,
          last_rate_limited_at TEXT,
          cooldown_until TEXT,
          emails_in_current_batch INTEGER NOT NULL DEFAULT 0,
          batch_number INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS account_metadata_history (
          account_id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          display_name TEXT NOT NULL,
          provider TEXT NOT NULL,
          provider_subtype TEXT,
          auth_mode TEXT NOT NULL,
          deleted_at TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS dispatch_jobs (
          id TEXT PRIMARY KEY,
          owner_uid TEXT NOT NULL,
          campaign_id TEXT NOT NULL,
          campaign_code TEXT NOT NULL,
          campaign_name TEXT NOT NULL,
          survey_url TEXT NOT NULL,
          round INTEGER NOT NULL,
          strategy TEXT NOT NULL,
          single_account_id TEXT,
          status TEXT NOT NULL,
          total_count INTEGER NOT NULL DEFAULT 0,
          sent_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          needs_reconciliation_count INTEGER NOT NULL DEFAULT 0,
          queued_count INTEGER NOT NULL DEFAULT 0,
          sending_count INTEGER NOT NULL DEFAULT 0,
          cancelled_count INTEGER NOT NULL DEFAULT 0,
          current_account_id TEXT,
          current_account_email TEXT,
          current_account_name TEXT,
          current_batch_index INTEGER NOT NULL DEFAULT 1,
          last_rr_cursor INTEGER NOT NULL DEFAULT 0,
          schedule_at TEXT,
          wait_reason TEXT,
          next_send_at TEXT,
          last_error TEXT,
          template_json TEXT NOT NULL,
          attachments_json TEXT,
          base_url TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_campaign ON dispatch_jobs(campaign_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_status ON dispatch_jobs(status);

        CREATE TABLE IF NOT EXISTS dispatch_queue_items (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          campaign_id TEXT NOT NULL,
          round INTEGER NOT NULL,
          seq_index INTEGER NOT NULL,
          recipient_id TEXT NOT NULL,
          recipient_email TEXT NOT NULL,
          recipient_name TEXT NOT NULL,
          recipient_dept TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          assigned_account_id TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          locked_by TEXT,
          locked_at TEXT,
          started_at TEXT,
          completed_at TEXT,
          next_retry_at TEXT,
          message_id TEXT,
          tracking_token TEXT,
          provider_status_code TEXT,
          error_message TEXT,
          retried_at TEXT,
          resolved_by TEXT,
          resolved_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_queue_job_status_seq ON dispatch_queue_items(job_id, status, seq_index);
        CREATE INDEX IF NOT EXISTS idx_queue_campaign_round_rec ON dispatch_queue_items(campaign_id, round, recipient_id, status);

        CREATE TABLE IF NOT EXISTS dispatch_logs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          queue_item_id TEXT NOT NULL,
          campaign_id TEXT NOT NULL,
          campaign_code TEXT NOT NULL,
          round INTEGER NOT NULL,
          recipient_id TEXT NOT NULL,
          recipient_email TEXT NOT NULL,
          recipient_name TEXT NOT NULL,
          sender_account_id TEXT NOT NULL,
          sender_account_email TEXT NOT NULL,
          sender_display_name TEXT NOT NULL,
          provider TEXT NOT NULL,
          subject TEXT NOT NULL,
          status TEXT NOT NULL,
          provider_status_code TEXT,
          message_id TEXT,
          error_message TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 1,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          retried_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dispatch_logs_job ON dispatch_logs(job_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dispatch_logs_campaign ON dispatch_logs(campaign_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dispatch_logs_account ON dispatch_logs(sender_account_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS worker_status (
          id TEXT PRIMARY KEY,
          worker_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          last_started_at TEXT NOT NULL,
          last_heartbeat_at TEXT NOT NULL,
          lease_expires_at TEXT NOT NULL,
          last_job_at TEXT,
          last_error TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS worker_logs (
          id TEXT PRIMARY KEY,
          level TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          job_id TEXT,
          message TEXT NOT NULL,
          details TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_worker_logs_created ON worker_logs(created_at DESC);

        CREATE TABLE IF NOT EXISTS system_settings (
          id TEXT PRIMARY KEY,
          organization_name TEXT NOT NULL,
          department_name TEXT NOT NULL,
          logo_data_url TEXT NOT NULL DEFAULT '',
          retention_days INTEGER NOT NULL DEFAULT 365,
          saved_templates_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS server_db_config (
          id TEXT PRIMARY KEY,
          server_name TEXT NOT NULL,
          server_host TEXT NOT NULL,
          public_domain TEXT NOT NULL,
          port INTEGER NOT NULL,
          api_base_url TEXT NOT NULL,
          cors_origins TEXT NOT NULL DEFAULT '',
          timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
          db_type TEXT NOT NULL DEFAULT 'sqlite',
          sqlite_path TEXT NOT NULL DEFAULT '.data/app.db',
          db_host TEXT NOT NULL DEFAULT '127.0.0.1',
          db_port INTEGER NOT NULL DEFAULT 5432,
          db_name TEXT NOT NULL DEFAULT 'qa_email_survey',
          db_user TEXT NOT NULL DEFAULT '',
          db_password_enc TEXT NOT NULL DEFAULT '',
          db_schema TEXT NOT NULL DEFAULT 'public',
          db_ssl INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id TEXT PRIMARY KEY,
          actor_uid TEXT NOT NULL,
          actor_username TEXT NOT NULL DEFAULT '',
          actor_email TEXT NOT NULL,
          action TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          details TEXT NOT NULL,
          ip_address TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

        CREATE TABLE IF NOT EXISTS backup_history (
          id TEXT PRIMARY KEY,
          file_name TEXT NOT NULL,
          file_size INTEGER NOT NULL DEFAULT 0,
          db_type TEXT NOT NULL,
          created_by TEXT NOT NULL,
          notes TEXT NOT NULL DEFAULT '',
          restored_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_backup_history_created ON backup_history(created_at DESC);
      `);
    },
  },
  {
    version: '004',
    name: 'backup_config_and_tracking',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_config (
          id TEXT PRIMARY KEY,
          backup_dir TEXT NOT NULL DEFAULT '.data/backups',
          auto_enabled INTEGER NOT NULL DEFAULT 0,
          frequency TEXT NOT NULL DEFAULT 'daily',
          schedule_time TEXT NOT NULL DEFAULT '02:00',
          weekly_day INTEGER NOT NULL DEFAULT 0,
          monthly_day INTEGER NOT NULL DEFAULT 1,
          scope TEXT NOT NULL DEFAULT 'all',
          retention_days INTEGER NOT NULL DEFAULT 30,
          max_retained_backups INTEGER NOT NULL DEFAULT 15,
          auto_prune_enabled INTEGER NOT NULL DEFAULT 0,
          last_run_at TEXT,
          last_run_status TEXT NOT NULL DEFAULT 'idle',
          last_run_error TEXT,
          last_scheduled_key TEXT,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
];

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function importLegacyOrchestratorDataIfNeeded(db: DatabaseSync, legacyPath: string): void {
  if (!fs.existsSync(legacyPath)) return;
  const currentJobCnt = db
    .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_jobs`)
    .get() as { cnt: number };
  if (Number(currentJobCnt?.cnt || 0) > 0) return;

  try {
    const legacy = new DatabaseSync(legacyPath, { open: true });
    const tables = ['account_daily_usage', 'account_runtime_state', 'account_metadata_history', 'dispatch_jobs', 'dispatch_queue_items', 'dispatch_logs'];
    for (const tbl of tables) {
      const exists = legacy
        .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?`)
        .get(tbl) as { found?: number } | undefined;
      if (!exists) continue;
      const rows = legacy.prepare(`SELECT * FROM ${tbl}`).all() as Record<string, unknown>[];
      if (rows.length === 0) continue;
      const targetCols = (
        db.prepare(`PRAGMA table_info(${tbl})`).all() as { name: string }[]
      ).map((c) => c.name);
      const commonCols = Object.keys(rows[0]).filter((c) => targetCols.includes(c));
      if (commonCols.length === 0) continue;
      const placeholders = commonCols.map(() => '?').join(', ');
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO ${tbl} (${commonCols.join(', ')}) VALUES (${placeholders})`
      );
      for (const r of rows) {
        stmt.run(...commonCols.map((c) => (r[c] ?? null) as string | number | null));
      }
    }
    legacy.close();
  } catch {
    // Non-blocking if legacy file unavailable
  }
}

export function runSqliteMigrations(
  db: DatabaseSync,
  options: { seedSampleQaData?: boolean; sqlitePath?: string } = {}
): { newlyApplied: string[]; allApplied: AppliedMigration[] } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS database_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const existing = db
    .prepare(`SELECT version, name, applied_at FROM database_migrations ORDER BY version ASC`)
    .all() as unknown as AppliedMigration[];
  const existingSet = new Set(existing.map((m) => m.version));
  const newlyApplied: string[] = [];

  for (const mig of SQLITE_MIGRATIONS) {
    if (existingSet.has(mig.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      mig.up(db);
      db.prepare(
        `INSERT INTO database_migrations (version, name, applied_at) VALUES (?, ?, ?)`
      ).run(mig.version, mig.name, new Date().toISOString());
      db.exec('COMMIT');
      newlyApplied.push(`${mig.version}_${mig.name}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Ensure upgrade columns exist even if an older DB table was created prior to migration 003 refinement
  ensureColumn(db, 'dispatch_jobs', 'retry_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'dispatch_jobs', 'schedule_at', 'TEXT');
  ensureColumn(db, 'dispatch_queue_items', 'next_retry_at', 'TEXT');
  ensureColumn(db, 'dispatch_queue_items', 'resolved_by', 'TEXT');
  ensureColumn(db, 'dispatch_queue_items', 'resolved_at', 'TEXT');
  ensureColumn(db, 'server_db_config', 'db_instance', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'server_db_config', 'db_auth_type', "TEXT NOT NULL DEFAULT 'sql'");
  ensureColumn(db, 'server_db_config', 'db_trust_server_certificate', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'backup_history', 'status', "TEXT NOT NULL DEFAULT 'success'");
  ensureColumn(db, 'backup_history', 'trigger_type', "TEXT NOT NULL DEFAULT 'manual'");
  ensureColumn(db, 'backup_history', 'scope', "TEXT NOT NULL DEFAULT 'all'");
  ensureColumn(db, 'backup_history', 'checksum_sha256', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'backup_history', 'error_message', 'TEXT');

  // Seed default RBAC roles idempotently
  const now = new Date().toISOString();
  const insRole = db.prepare(
    `INSERT OR IGNORE INTO roles (id, code, name, description, default_scope, permissions_json, is_system, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const role of DEFAULT_ROLE_DEFINITIONS) {
    insRole.run(
      role.id,
      role.code,
      role.name,
      role.description,
      role.defaultScope,
      JSON.stringify(role.permissions),
      role.isSystem ? 1 : 0,
      now,
      now
    );
  }

  // Seed default system_settings if empty
  const sysCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM system_settings`).get() as { cnt: number };
  if (Number(sysCnt?.cnt || 0) === 0) {
    db.prepare(
      `INSERT INTO system_settings (id, organization_name, department_name, logo_data_url, retention_days, saved_templates_json, updated_at)
       VALUES ('default', ?, ?, ?, ?, ?, ?)`
    ).run(
      DEFAULT_SYSTEM_CONFIG.organizationName,
      DEFAULT_SYSTEM_CONFIG.departmentName,
      DEFAULT_SYSTEM_CONFIG.logoDataUrl,
      DEFAULT_SYSTEM_CONFIG.retentionDays,
      JSON.stringify(DEFAULT_SYSTEM_CONFIG.savedTemplates),
      now
    );
  }

  // Seed default backup_config if empty
  const bkpCfgCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM backup_config`).get() as { cnt: number };
  if (Number(bkpCfgCnt?.cnt || 0) === 0) {
    db.prepare(
      `INSERT INTO backup_config (
        id, backup_dir, auto_enabled, frequency, schedule_time, weekly_day, monthly_day,
        scope, retention_days, max_retained_backups, auto_prune_enabled, last_run_status, updated_at
      ) VALUES ('default', '.data/backups', 0, 'daily', '02:00', 0, 1, 'all', 30, 15, 0, 'idle', ?)`
    ).run(now);
  }

  // Seed default server_db_config if empty
  const srvCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM server_db_config`).get() as { cnt: number };
  if (Number(srvCnt?.cnt || 0) === 0) {
    const appUrl =
      process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
        ? process.env.APP_URL.replace(/\/$/, '')
        : `http://localhost:${Number(process.env.PORT || 3000)}`;
    db.prepare(
      `INSERT INTO server_db_config (
        id, server_name, server_host, public_domain, port, api_base_url, cors_origins, timezone,
        db_type, sqlite_path, db_host, db_port, db_instance, db_name, db_auth_type, db_user, db_password_enc, db_schema, db_ssl, db_trust_server_certificate, updated_at
      ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`
    ).run(
      'Máy chủ nội bộ Đảm bảo chất lượng',
      '0.0.0.0',
      appUrl,
      Number(process.env.PORT || 3000),
      `${appUrl}/api`,
      process.env.CORS_ALLOWED_ORIGINS || '',
      process.env.TZ || 'Asia/Ho_Chi_Minh',
      process.env.DB_TYPE || 'sqlite',
      options.sqlitePath || process.env.SQLITE_PATH || '.data/app.db',
      process.env.DB_HOST || '127.0.0.1',
      Number(process.env.DB_PORT || 5432),
      process.env.DB_INSTANCE || '',
      process.env.DB_NAME || 'qa_email_survey',
      process.env.DB_AUTH_TYPE === 'windows' ? 'windows' : 'sql',
      process.env.DB_USER || '',
      process.env.DB_SCHEMA || 'public',
      process.env.DB_SSL === 'true' ? 1 : 0,
      process.env.DB_TRUST_SERVER_CERTIFICATE === 'true' ? 1 : 0,
      now
    );
  }

  // Migrate legacy .data/orchestrator.db if upgrading
  if (!options.sqlitePath || path.basename(options.sqlitePath) !== 'orchestrator.db') {
    importLegacyOrchestratorDataIfNeeded(
      db,
      path.resolve(process.cwd(), '.data', 'orchestrator.db')
    );
  }

  // Seed initial QA academic years & sample campaigns once when DB is completely empty
  if (options.seedSampleQaData !== false) {
    const yearCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM academic_years`).get() as {
      cnt: number;
    };
    const campCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM survey_periods`).get() as {
      cnt: number;
    };
    if (Number(yearCnt?.cnt || 0) === 0 && Number(campCnt?.cnt || 0) === 0) {
      const seedOwner = 'system-init';
      const seedYears = createSeedAcademicYears(seedOwner);
      const insYear = db.prepare(
        `INSERT INTO academic_years (id, code, name, start_date, end_date, status, is_default, notes, owner_id, department, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
      );
      for (const y of seedYears) {
        insYear.run(
          y.id,
          y.code,
          y.name,
          y.startDate,
          y.endDate,
          y.status,
          y.isDefault ? 1 : 0,
          y.notes,
          y.ownerId,
          y.createdAt,
          y.updatedAt
        );
      }
      const { campaigns, recipientsByCampaign } = createSeedCampaigns(seedOwner);
      const insCamp = db.prepare(
        `INSERT INTO survey_periods (
          id, code, name, academic_year_id, academic_year_name, target_audience, year, start_date, end_date,
          purpose, survey_url, sender_provider, sender_account_id, sender_account_email, status, notes, owner_id,
          department, collaborator_uids_json, template_round1_json, template_round2_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '[]', ?, ?, ?, ?)`
      );
      for (const c of campaigns) {
        insCamp.run(
          c.id,
          c.code,
          c.name,
          c.academicYearId,
          c.academicYearName,
          c.targetAudience,
          c.year,
          c.startDate,
          c.endDate,
          c.purpose,
          c.surveyUrl,
          c.senderProvider || null,
          c.senderAccountId || null,
          c.senderAccountEmail || null,
          c.status,
          c.notes,
          c.ownerId,
          JSON.stringify(c.templateRound1),
          JSON.stringify(c.templateRound2),
          c.createdAt,
          c.updatedAt
        );
      }
      const insRec = db.prepare(
        `INSERT INTO recipients (
          id, campaign_id, owner_id, stt, full_name, email, is_valid_email, department, group_name, notes,
          send_status_1, sent_at_1, send_error_1, open_status, opened_at, response_status, responded_at,
          responded_before_reminder, manual_verified, reminder_status, reminder_sent_at, reminder_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const list of Object.values(recipientsByCampaign)) {
        for (const r of list) {
          insRec.run(
            r.id,
            r.campaignId,
            r.ownerId,
            r.stt,
            r.fullName,
            r.email,
            r.isValidEmail ? 1 : 0,
            r.department,
            r.group,
            r.notes,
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
            r.createdAt,
            r.updatedAt
          );
        }
      }
    }
  }

  const allApplied = db
    .prepare(`SELECT version, name, applied_at FROM database_migrations ORDER BY version ASC`)
    .all() as unknown as AppliedMigration[];

  return { newlyApplied, allApplied };
}
