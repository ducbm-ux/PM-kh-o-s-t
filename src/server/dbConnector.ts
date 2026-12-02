import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { Client as PgClient } from 'pg';
import mysql from 'mysql2/promise';
import type { DatabaseEngineType, DbConnectionTestResult } from '../types/survey';
import type { InternalDb, ServerDbConfigInternal } from './internalDb';
import { runSqliteMigrations } from './migrations';
import {
  initializeMssqlDatabase,
  sharedMssqlPoolManager,
  testMssqlConnection,
} from './mssqlConnector';

export type { DbConnectionTestResult };

export interface DbInitResult {
  ok: boolean;
  dbType: DatabaseEngineType;
  newlyApplied: string[];
  tables: string[];
  appliedMigrations?: { version: string; name: string; applied_at: string }[];
  message: string;
  details?: string;
}

const POSTGRES_DDL: { version: string; name: string; sql: string }[] = [
  {
    version: '001',
    name: 'auth_rbac_core',
    sql: `
      CREATE TABLE IF NOT EXISTS database_migrations (
        version VARCHAR(32) PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS roles (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(150) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        default_scope VARCHAR(32) NOT NULL DEFAULT 'own',
        permissions_json TEXT NOT NULL,
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        role_id VARCHAR(64) NOT NULL,
        custom_permissions_json TEXT,
        data_scope VARCHAR(32) NOT NULL DEFAULT 'own',
        assigned_campaign_ids_json TEXT NOT NULL DEFAULT '[]',
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        password_hash TEXT NOT NULL,
        must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
        last_login_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_sessions (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        token_hash VARCHAR(128) UNIQUE NOT NULL,
        ip_address VARCHAR(80) NOT NULL DEFAULT '',
        user_agent VARCHAR(255) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      );
    `,
  },
  {
    version: '002',
    name: 'qa_business_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS academic_years (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(200) NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        notes TEXT NOT NULL DEFAULT '',
        owner_id VARCHAR(64) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS survey_periods (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(250) NOT NULL,
        academic_year_id VARCHAR(64) NOT NULL,
        academic_year_name VARCHAR(200) NOT NULL,
        target_audience VARCHAR(200) NOT NULL,
        year INTEGER NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        purpose TEXT NOT NULL DEFAULT '',
        survey_url TEXT NOT NULL DEFAULT '',
        sender_provider VARCHAR(32),
        sender_account_id VARCHAR(128),
        sender_account_email VARCHAR(200),
        status VARCHAR(32) NOT NULL DEFAULT 'draft',
        notes TEXT NOT NULL DEFAULT '',
        owner_id VARCHAR(64) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        collaborator_uids_json TEXT NOT NULL DEFAULT '[]',
        template_round1_json TEXT NOT NULL,
        template_round2_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recipients (
        id VARCHAR(96) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        stt INTEGER NOT NULL DEFAULT 1,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        is_valid_email BOOLEAN NOT NULL DEFAULT TRUE,
        department VARCHAR(200) NOT NULL DEFAULT '',
        group_name VARCHAR(150) NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        send_status_1 VARCHAR(32) NOT NULL DEFAULT 'unsent',
        sent_at_1 TIMESTAMPTZ,
        send_error_1 TEXT,
        open_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
        opened_at TIMESTAMPTZ,
        response_status VARCHAR(32) NOT NULL DEFAULT 'not_responded',
        responded_at TIMESTAMPTZ,
        responded_before_reminder BOOLEAN,
        manual_verified BOOLEAN NOT NULL DEFAULT FALSE,
        reminder_status VARCHAR(32) NOT NULL DEFAULT 'not_due',
        reminder_sent_at TIMESTAMPTZ,
        reminder_error TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS send_logs (
        id VARCHAR(64) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        round INTEGER NOT NULL,
        provider VARCHAR(32) NOT NULL,
        sender_account_id VARCHAR(128),
        sender_account_email VARCHAR(200),
        subject TEXT NOT NULL,
        status VARCHAR(32) NOT NULL,
        message_id TEXT,
        error_message TEXT,
        sent_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reconciliations (
        id VARCHAR(64) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        sheet_name VARCHAR(150) NOT NULL,
        total_rows INTEGER NOT NULL DEFAULT 0,
        matched_count INTEGER NOT NULL DEFAULT 0,
        manual_check_count INTEGER NOT NULL DEFAULT 0,
        unlisted_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        unlisted_entries_json TEXT NOT NULL DEFAULT '[]',
        imported_by VARCHAR(150) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tracking_events (
        token VARCHAR(96) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL,
        opened_at TIMESTAMPTZ,
        open_count INTEGER NOT NULL DEFAULT 0,
        last_user_agent VARCHAR(255),
        likely_scanner BOOLEAN NOT NULL DEFAULT FALSE
      );
    `,
  },
  {
    version: '003',
    name: 'dispatch_worker_and_ops',
    sql: `
      CREATE TABLE IF NOT EXISTS account_daily_usage (
        account_id VARCHAR(128) NOT NULL,
        usage_date VARCHAR(16) NOT NULL,
        sent_count INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (account_id, usage_date)
      );
      CREATE TABLE IF NOT EXISTS account_runtime_state (
        account_id VARCHAR(128) PRIMARY KEY,
        rate_limited_until TIMESTAMPTZ,
        last_rate_limit_error TEXT,
        last_rate_limited_at TIMESTAMPTZ,
        cooldown_until TIMESTAMPTZ,
        emails_in_current_batch INTEGER NOT NULL DEFAULT 0,
        batch_number INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_metadata_history (
        account_id VARCHAR(128) PRIMARY KEY,
        email VARCHAR(200) NOT NULL,
        display_name VARCHAR(200) NOT NULL,
        provider VARCHAR(32) NOT NULL,
        provider_subtype VARCHAR(32),
        auth_mode VARCHAR(32) NOT NULL,
        deleted_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_jobs (
        id VARCHAR(64) PRIMARY KEY,
        owner_uid VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        campaign_code VARCHAR(64) NOT NULL,
        campaign_name VARCHAR(250) NOT NULL,
        survey_url TEXT NOT NULL,
        round INTEGER NOT NULL,
        strategy VARCHAR(32) NOT NULL,
        single_account_id VARCHAR(128),
        status VARCHAR(32) NOT NULL,
        total_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        needs_reconciliation_count INTEGER NOT NULL DEFAULT 0,
        queued_count INTEGER NOT NULL DEFAULT 0,
        sending_count INTEGER NOT NULL DEFAULT 0,
        cancelled_count INTEGER NOT NULL DEFAULT 0,
        current_account_id VARCHAR(128),
        current_account_email VARCHAR(200),
        current_account_name VARCHAR(200),
        current_batch_index INTEGER NOT NULL DEFAULT 1,
        last_rr_cursor INTEGER NOT NULL DEFAULT 0,
        schedule_at TIMESTAMPTZ,
        wait_reason TEXT,
        next_send_at TIMESTAMPTZ,
        last_error TEXT,
        template_json TEXT NOT NULL,
        attachments_json TEXT,
        base_url TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS dispatch_queue_items (
        id VARCHAR(64) PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        round INTEGER NOT NULL,
        seq_index INTEGER NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        recipient_dept VARCHAR(200) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL,
        assigned_account_id VARCHAR(128),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        locked_by VARCHAR(64),
        locked_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        next_retry_at TIMESTAMPTZ,
        message_id TEXT,
        tracking_token VARCHAR(96),
        provider_status_code VARCHAR(64),
        error_message TEXT,
        retried_at TIMESTAMPTZ,
        resolved_by VARCHAR(150),
        resolved_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS dispatch_logs (
        id VARCHAR(64) PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        queue_item_id VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        campaign_code VARCHAR(64) NOT NULL,
        round INTEGER NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        sender_account_id VARCHAR(128) NOT NULL,
        sender_account_email VARCHAR(200) NOT NULL,
        sender_display_name VARCHAR(200) NOT NULL,
        provider VARCHAR(32) NOT NULL,
        subject TEXT NOT NULL,
        status VARCHAR(32) NOT NULL,
        provider_status_code VARCHAR(64),
        message_id TEXT,
        error_message TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        started_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ,
        retried_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS worker_status (
        id VARCHAR(64) PRIMARY KEY,
        worker_id VARCHAR(64) NOT NULL,
        pid INTEGER NOT NULL,
        status VARCHAR(32) NOT NULL,
        mode VARCHAR(32) NOT NULL,
        last_started_at TIMESTAMPTZ NOT NULL,
        last_heartbeat_at TIMESTAMPTZ NOT NULL,
        lease_expires_at TIMESTAMPTZ NOT NULL,
        last_job_at TIMESTAMPTZ,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_logs (
        id VARCHAR(64) PRIMARY KEY,
        level VARCHAR(16) NOT NULL,
        worker_id VARCHAR(64) NOT NULL,
        job_id VARCHAR(64),
        message TEXT NOT NULL,
        details TEXT,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS system_settings (
        id VARCHAR(64) PRIMARY KEY,
        organization_name VARCHAR(255) NOT NULL,
        department_name VARCHAR(255) NOT NULL,
        logo_data_url TEXT NOT NULL DEFAULT '',
        retention_days INTEGER NOT NULL DEFAULT 365,
        saved_templates_json TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS server_db_config (
        id VARCHAR(64) PRIMARY KEY,
        server_name VARCHAR(200) NOT NULL,
        server_host VARCHAR(120) NOT NULL,
        public_domain VARCHAR(255) NOT NULL,
        port INTEGER NOT NULL,
        api_base_url VARCHAR(255) NOT NULL,
        cors_origins TEXT NOT NULL DEFAULT '',
        timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
        db_type VARCHAR(32) NOT NULL DEFAULT 'sqlite',
        sqlite_path VARCHAR(255) NOT NULL DEFAULT '.data/app.db',
        db_host VARCHAR(200) NOT NULL DEFAULT '127.0.0.1',
        db_port INTEGER NOT NULL DEFAULT 5432,
        db_name VARCHAR(128) NOT NULL DEFAULT 'qa_email_survey',
        db_user VARCHAR(128) NOT NULL DEFAULT '',
        db_password_enc TEXT NOT NULL DEFAULT '',
        db_schema VARCHAR(64) NOT NULL DEFAULT 'public',
        db_ssl BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_logs (
        id VARCHAR(64) PRIMARY KEY,
        actor_uid VARCHAR(64) NOT NULL,
        actor_username VARCHAR(100) NOT NULL DEFAULT '',
        actor_email VARCHAR(200) NOT NULL,
        action VARCHAR(100) NOT NULL,
        target_type VARCHAR(64) NOT NULL,
        target_id VARCHAR(128) NOT NULL,
        details TEXT NOT NULL,
        ip_address VARCHAR(80) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backup_history (
        id VARCHAR(64) PRIMARY KEY,
        file_name VARCHAR(255) NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        db_type VARCHAR(32) NOT NULL,
        created_by VARCHAR(150) NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        restored_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL
      );
    `,
  },
];

const MYSQL_STATEMENTS: { version: string; name: string; statements: string[] }[] = [
  {
    version: '001',
    name: 'auth_rbac_core',
    statements: [
      `CREATE TABLE IF NOT EXISTS database_migrations (
        version VARCHAR(32) PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        applied_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS roles (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(150) NOT NULL,
        description TEXT NOT NULL,
        default_scope VARCHAR(32) NOT NULL DEFAULT 'own',
        permissions_json LONGTEXT NOT NULL,
        is_system TINYINT(1) NOT NULL DEFAULT 0,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        role_id VARCHAR(64) NOT NULL,
        custom_permissions_json LONGTEXT,
        data_scope VARCHAR(32) NOT NULL DEFAULT 'own',
        assigned_campaign_ids_json LONGTEXT NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        password_hash TEXT NOT NULL,
        must_change_password TINYINT(1) NOT NULL DEFAULT 0,
        last_login_at VARCHAR(40),
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        token_hash VARCHAR(128) UNIQUE NOT NULL,
        ip_address VARCHAR(80) NOT NULL DEFAULT '',
        user_agent VARCHAR(255) NOT NULL DEFAULT '',
        created_at VARCHAR(40) NOT NULL,
        expires_at VARCHAR(40) NOT NULL,
        revoked_at VARCHAR(40)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: '002',
    name: 'qa_business_tables',
    statements: [
      `CREATE TABLE IF NOT EXISTS academic_years (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(200) NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        notes TEXT NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS survey_periods (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(64) UNIQUE NOT NULL,
        name VARCHAR(250) NOT NULL,
        academic_year_id VARCHAR(64) NOT NULL,
        academic_year_name VARCHAR(200) NOT NULL,
        target_audience VARCHAR(200) NOT NULL,
        year INT NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        purpose TEXT NOT NULL,
        survey_url TEXT NOT NULL,
        sender_provider VARCHAR(32),
        sender_account_id VARCHAR(128),
        sender_account_email VARCHAR(200),
        status VARCHAR(32) NOT NULL DEFAULT 'draft',
        notes TEXT NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        department VARCHAR(200) NOT NULL DEFAULT '',
        collaborator_uids_json LONGTEXT NOT NULL,
        template_round1_json LONGTEXT NOT NULL,
        template_round2_json LONGTEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS recipients (
        id VARCHAR(96) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        stt INT NOT NULL DEFAULT 1,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        is_valid_email TINYINT(1) NOT NULL DEFAULT 1,
        department VARCHAR(200) NOT NULL DEFAULT '',
        group_name VARCHAR(150) NOT NULL DEFAULT '',
        notes TEXT NOT NULL,
        send_status_1 VARCHAR(32) NOT NULL DEFAULT 'unsent',
        sent_at_1 VARCHAR(40),
        send_error_1 TEXT,
        open_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
        opened_at VARCHAR(40),
        response_status VARCHAR(32) NOT NULL DEFAULT 'not_responded',
        responded_at VARCHAR(40),
        responded_before_reminder TINYINT(1),
        manual_verified TINYINT(1) NOT NULL DEFAULT 0,
        reminder_status VARCHAR(32) NOT NULL DEFAULT 'not_due',
        reminder_sent_at VARCHAR(40),
        reminder_error TEXT,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS send_logs (
        id VARCHAR(64) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        round INT NOT NULL,
        provider VARCHAR(32) NOT NULL,
        sender_account_id VARCHAR(128),
        sender_account_email VARCHAR(200),
        subject TEXT NOT NULL,
        status VARCHAR(32) NOT NULL,
        message_id TEXT,
        error_message TEXT,
        sent_at VARCHAR(40) NOT NULL,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS reconciliations (
        id VARCHAR(64) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        sheet_name VARCHAR(150) NOT NULL,
        total_rows INT NOT NULL DEFAULT 0,
        matched_count INT NOT NULL DEFAULT 0,
        manual_check_count INT NOT NULL DEFAULT 0,
        unlisted_count INT NOT NULL DEFAULT 0,
        duplicate_count INT NOT NULL DEFAULT 0,
        unlisted_entries_json LONGTEXT NOT NULL,
        imported_by VARCHAR(150) NOT NULL,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS tracking_events (
        token VARCHAR(96) PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        round INT NOT NULL DEFAULT 1,
        created_at VARCHAR(40) NOT NULL,
        opened_at VARCHAR(40),
        open_count INT NOT NULL DEFAULT 0,
        last_user_agent VARCHAR(255),
        likely_scanner TINYINT(1) NOT NULL DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    version: '003',
    name: 'dispatch_worker_and_ops',
    statements: [
      `CREATE TABLE IF NOT EXISTS account_daily_usage (
        account_id VARCHAR(128) NOT NULL,
        usage_date VARCHAR(16) NOT NULL,
        sent_count INT NOT NULL DEFAULT 0,
        updated_at VARCHAR(40) NOT NULL,
        PRIMARY KEY (account_id, usage_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS account_runtime_state (
        account_id VARCHAR(128) PRIMARY KEY,
        rate_limited_until VARCHAR(40),
        last_rate_limit_error TEXT,
        last_rate_limited_at VARCHAR(40),
        cooldown_until VARCHAR(40),
        emails_in_current_batch INT NOT NULL DEFAULT 0,
        batch_number INT NOT NULL DEFAULT 1,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS account_metadata_history (
        account_id VARCHAR(128) PRIMARY KEY,
        email VARCHAR(200) NOT NULL,
        display_name VARCHAR(200) NOT NULL,
        provider VARCHAR(32) NOT NULL,
        provider_subtype VARCHAR(32),
        auth_mode VARCHAR(32) NOT NULL,
        deleted_at VARCHAR(40),
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS dispatch_jobs (
        id VARCHAR(64) PRIMARY KEY,
        owner_uid VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        campaign_code VARCHAR(64) NOT NULL,
        campaign_name VARCHAR(250) NOT NULL,
        survey_url TEXT NOT NULL,
        round INT NOT NULL,
        strategy VARCHAR(32) NOT NULL,
        single_account_id VARCHAR(128),
        status VARCHAR(32) NOT NULL,
        total_count INT NOT NULL DEFAULT 0,
        sent_count INT NOT NULL DEFAULT 0,
        failed_count INT NOT NULL DEFAULT 0,
        retry_count INT NOT NULL DEFAULT 0,
        needs_reconciliation_count INT NOT NULL DEFAULT 0,
        queued_count INT NOT NULL DEFAULT 0,
        sending_count INT NOT NULL DEFAULT 0,
        cancelled_count INT NOT NULL DEFAULT 0,
        current_account_id VARCHAR(128),
        current_account_email VARCHAR(200),
        current_account_name VARCHAR(200),
        current_batch_index INT NOT NULL DEFAULT 1,
        last_rr_cursor INT NOT NULL DEFAULT 0,
        schedule_at VARCHAR(40),
        wait_reason TEXT,
        next_send_at VARCHAR(40),
        last_error TEXT,
        template_json LONGTEXT NOT NULL,
        attachments_json LONGTEXT,
        base_url TEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        started_at VARCHAR(40),
        completed_at VARCHAR(40)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS dispatch_queue_items (
        id VARCHAR(64) PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        round INT NOT NULL,
        seq_index INT NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        recipient_dept VARCHAR(200) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL,
        assigned_account_id VARCHAR(128),
        attempt_count INT NOT NULL DEFAULT 0,
        locked_by VARCHAR(64),
        locked_at VARCHAR(40),
        started_at VARCHAR(40),
        completed_at VARCHAR(40),
        next_retry_at VARCHAR(40),
        message_id TEXT,
        tracking_token VARCHAR(96),
        provider_status_code VARCHAR(64),
        error_message TEXT,
        retried_at VARCHAR(40),
        resolved_by VARCHAR(150),
        resolved_at VARCHAR(40)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS dispatch_logs (
        id VARCHAR(64) PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        queue_item_id VARCHAR(64) NOT NULL,
        campaign_id VARCHAR(64) NOT NULL,
        campaign_code VARCHAR(64) NOT NULL,
        round INT NOT NULL,
        recipient_id VARCHAR(96) NOT NULL,
        recipient_email VARCHAR(200) NOT NULL,
        recipient_name VARCHAR(200) NOT NULL,
        sender_account_id VARCHAR(128) NOT NULL,
        sender_account_email VARCHAR(200) NOT NULL,
        sender_display_name VARCHAR(200) NOT NULL,
        provider VARCHAR(32) NOT NULL,
        subject TEXT NOT NULL,
        status VARCHAR(32) NOT NULL,
        provider_status_code VARCHAR(64),
        message_id TEXT,
        error_message TEXT,
        attempt_count INT NOT NULL DEFAULT 1,
        started_at VARCHAR(40) NOT NULL,
        completed_at VARCHAR(40),
        retried_at VARCHAR(40)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS worker_status (
        id VARCHAR(64) PRIMARY KEY,
        worker_id VARCHAR(64) NOT NULL,
        pid INT NOT NULL,
        status VARCHAR(32) NOT NULL,
        mode VARCHAR(32) NOT NULL,
        last_started_at VARCHAR(40) NOT NULL,
        last_heartbeat_at VARCHAR(40) NOT NULL,
        lease_expires_at VARCHAR(40) NOT NULL,
        last_job_at VARCHAR(40),
        last_error TEXT,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS worker_logs (
        id VARCHAR(64) PRIMARY KEY,
        level VARCHAR(16) NOT NULL,
        worker_id VARCHAR(64) NOT NULL,
        job_id VARCHAR(64),
        message TEXT NOT NULL,
        details TEXT,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS system_settings (
        id VARCHAR(64) PRIMARY KEY,
        organization_name VARCHAR(255) NOT NULL,
        department_name VARCHAR(255) NOT NULL,
        logo_data_url LONGTEXT NOT NULL,
        retention_days INT NOT NULL DEFAULT 365,
        saved_templates_json LONGTEXT NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS server_db_config (
        id VARCHAR(64) PRIMARY KEY,
        server_name VARCHAR(200) NOT NULL,
        server_host VARCHAR(120) NOT NULL,
        public_domain VARCHAR(255) NOT NULL,
        port INT NOT NULL,
        api_base_url VARCHAR(255) NOT NULL,
        cors_origins TEXT NOT NULL,
        timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
        db_type VARCHAR(32) NOT NULL DEFAULT 'sqlite',
        sqlite_path VARCHAR(255) NOT NULL DEFAULT '.data/app.db',
        db_host VARCHAR(200) NOT NULL DEFAULT '127.0.0.1',
        db_port INT NOT NULL DEFAULT 5432,
        db_name VARCHAR(128) NOT NULL DEFAULT 'qa_email_survey',
        db_user VARCHAR(128) NOT NULL DEFAULT '',
        db_password_enc TEXT NOT NULL,
        db_schema VARCHAR(64) NOT NULL DEFAULT 'public',
        db_ssl TINYINT(1) NOT NULL DEFAULT 0,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id VARCHAR(64) PRIMARY KEY,
        actor_uid VARCHAR(64) NOT NULL,
        actor_username VARCHAR(100) NOT NULL DEFAULT '',
        actor_email VARCHAR(200) NOT NULL,
        action VARCHAR(100) NOT NULL,
        target_type VARCHAR(64) NOT NULL,
        target_id VARCHAR(128) NOT NULL,
        details TEXT NOT NULL,
        ip_address VARCHAR(80) NOT NULL DEFAULT '',
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS backup_history (
        id VARCHAR(64) PRIMARY KEY,
        file_name VARCHAR(255) NOT NULL,
        file_size INT NOT NULL DEFAULT 0,
        db_type VARCHAR(32) NOT NULL,
        created_by VARCHAR(150) NOT NULL,
        notes TEXT NOT NULL,
        restored_at VARCHAR(40),
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
];

function sanitizeSqlIdentifier(name: string, fallback: string): string {
  const cleaned = (name || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
  return cleaned || fallback;
}

export async function testDatabaseConnection(
  config: ServerDbConfigInternal
): Promise<DbConnectionTestResult> {
  const started = Date.now();
  if (config.dbType === 'sqlite') {
    const resolved = path.resolve(process.cwd(), config.sqlitePath || '.data/app.db');
    try {
      const dir = path.dirname(resolved);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const db = new DatabaseSync(resolved);
      const row = db.prepare(`SELECT sqlite_version() AS ver`).get() as { ver: string };
      db.close();
      return {
        ok: true,
        dbType: 'sqlite',
        latencyMs: Date.now() - started,
        serverVersion: `SQLite ${row?.ver || ''}`,
        databaseExists: true,
        message: `Kết nối SQLite nội bộ thành công (${resolved}).`,
      };
    } catch (err) {
      return {
        ok: false,
        dbType: 'sqlite',
        latencyMs: Date.now() - started,
        message: `Không thể mở tệp SQLite: ${err instanceof Error ? err.message : 'Lỗi I/O'}`,
      };
    }
  }

  if (config.dbType === 'postgresql') {
    const client = new PgClient({
      host: config.dbHost,
      port: Number(config.dbPort || 5432),
      database: config.dbName || 'postgres',
      user: config.dbUser,
      password: config.dbPasswordPlain || '',
      ssl: config.dbSsl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 5000,
    });
    try {
      await client.connect();
      const verRes = await client.query(`SELECT version() AS ver`);
      await client.end();
      return {
        ok: true,
        dbType: 'postgresql',
        latencyMs: Date.now() - started,
        serverVersion: String(verRes.rows?.[0]?.ver || 'PostgreSQL').split(',')[0],
        databaseExists: true,
        message: `Kết nối PostgreSQL (${config.dbHost}:${config.dbPort}/${config.dbName}) thành công.`,
      };
    } catch (err) {
      try {
        await client.end();
      } catch {
        // Ignore close error
      }
      return {
        ok: false,
        dbType: 'postgresql',
        latencyMs: Date.now() - started,
        message: `Kết nối PostgreSQL thất bại: ${err instanceof Error ? err.message : 'Lỗi kết nối'}`,
      };
    }
  }

  if (config.dbType === 'mssql') {
    return testMssqlConnection(config);
  }

  // mysql / mariadb
  const engineType: DatabaseEngineType = config.dbType === 'mariadb' ? 'mariadb' : 'mysql';
  const engineLabel = engineType === 'mariadb' ? 'MariaDB' : 'MySQL';
  let conn: mysql.Connection | null = null;
  try {
    conn = await mysql.createConnection({
      host: config.dbHost,
      port: Number(config.dbPort || 3306),
      database: config.dbName,
      user: config.dbUser,
      password: config.dbPasswordPlain || '',
      ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
      connectTimeout: 5000,
    });
    const [rows] = await conn.query(`SELECT VERSION() AS ver`);
    const ver = Array.isArray(rows) && rows[0] ? String((rows[0] as { ver: string }).ver) : '';
    await conn.end();
    return {
      ok: true,
      dbType: engineType,
      latencyMs: Date.now() - started,
      serverVersion: `${engineLabel} ${ver}`,
      databaseExists: true,
      message: `Kết nối ${engineLabel} (${config.dbHost}:${config.dbPort}/${config.dbName}) thành công.`,
    };
  } catch (err) {
    if (conn) {
      try {
        await conn.end();
      } catch {
        // Ignore
      }
    }
    return {
      ok: false,
      dbType: engineType,
      latencyMs: Date.now() - started,
      message: `Kết nối ${engineLabel} thất bại: ${err instanceof Error ? err.message : 'Lỗi kết nối'}`,
    };
  }
}

export async function initializeExternalDatabase(
  config: ServerDbConfigInternal,
  internalDb: InternalDb
): Promise<DbInitResult> {
  if (config.dbType === 'sqlite') {
    const resolved = path.resolve(process.cwd(), config.sqlitePath || '.data/app.db');
    if (path.resolve(internalDb.dbPath) === resolved) {
      const mig = runSqliteMigrations(internalDb.db, {
        seedSampleQaData: true,
        sqlitePath: resolved,
      });
      return {
        ok: true,
        dbType: 'sqlite',
        newlyApplied: mig.newlyApplied,
        tables: internalDb.listTables(),
        message:
          mig.newlyApplied.length > 0
            ? `Đã khởi tạo và chạy ${mig.newlyApplied.length} migration trên SQLite.`
            : 'Cơ sở dữ liệu SQLite đã được khởi tạo đầy đủ bảng và phiên bản schema mới nhất.',
      };
    }
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ext = new DatabaseSync(resolved);
    ext.exec('PRAGMA journal_mode = WAL;');
    const mig = runSqliteMigrations(ext, { seedSampleQaData: true, sqlitePath: resolved });
    const tables = (
      ext
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .all() as { name: string }[]
    ).map((r) => r.name);
    ext.close();
    return {
      ok: true,
      dbType: 'sqlite',
      newlyApplied: mig.newlyApplied,
      tables,
      message: `Đã kiểm tra và khởi tạo schema SQLite tại ${resolved}.`,
    };
  }

  if (config.dbType === 'postgresql') {
    const safeDbName = sanitizeSqlIdentifier(config.dbName, 'qa_email_survey');
    const safeSchema = sanitizeSqlIdentifier(config.dbSchema || 'public', 'public');

    // Step 1: Attempt direct connection to target database; if 3D000 (database does not exist), try connecting to 'postgres' to CREATE DATABASE safely
    let client = new PgClient({
      host: config.dbHost,
      port: Number(config.dbPort || 5432),
      database: safeDbName,
      user: config.dbUser,
      password: config.dbPasswordPlain || '',
      ssl: config.dbSsl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 5000,
    });

    try {
      await client.connect();
    } catch (err: unknown) {
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === '3D000') {
        const adminClient = new PgClient({
          host: config.dbHost,
          port: Number(config.dbPort || 5432),
          database: 'postgres',
          user: config.dbUser,
          password: config.dbPasswordPlain || '',
          ssl: config.dbSsl ? { rejectUnauthorized: false } : false,
          connectionTimeoutMillis: 5000,
        });
        try {
          await adminClient.connect();
          await adminClient.query(`CREATE DATABASE "${safeDbName}"`);
          await adminClient.end();
        } catch (createErr: unknown) {
          try {
            await adminClient.end();
          } catch {
            // ignore
          }
          const cErrCode = (createErr as { code?: string })?.code;
          const msg =
            cErrCode === '42501'
              ? `Tài khoản DB "${config.dbUser}" không có quyền CREATE DATABASE. Vui lòng nhờ quản trị DBA tạo trước database "${safeDbName}" rồi nhấn Khởi tạo lại.`
              : `Không thể tự động tạo database "${safeDbName}": ${
                  createErr instanceof Error ? createErr.message : 'Lỗi PostgreSQL'
                }`;
          return {
            ok: false,
            dbType: 'postgresql',
            newlyApplied: [],
            tables: [],
            message: msg,
          };
        }
        client = new PgClient({
          host: config.dbHost,
          port: Number(config.dbPort || 5432),
          database: safeDbName,
          user: config.dbUser,
          password: config.dbPasswordPlain || '',
          ssl: config.dbSsl ? { rejectUnauthorized: false } : false,
          connectionTimeoutMillis: 5000,
        });
        await client.connect();
      } else {
        return {
          ok: false,
          dbType: 'postgresql',
          newlyApplied: [],
          tables: [],
          message: `Không thể kết nối PostgreSQL: ${err instanceof Error ? err.message : 'Lỗi kết nối'}`,
        };
      }
    }

    try {
      if (safeSchema !== 'public') {
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}"`);
        await client.query(`SET search_path TO "${safeSchema}", public`);
      }
      await client.query(`
        CREATE TABLE IF NOT EXISTS database_migrations (
          version VARCHAR(32) PRIMARY KEY,
          name VARCHAR(128) NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const appliedRes = await client.query(`SELECT version FROM database_migrations`);
      const appliedSet = new Set(appliedRes.rows.map((r) => String(r.version)));
      const newlyApplied: string[] = [];

      for (const mig of POSTGRES_DDL) {
        if (appliedSet.has(mig.version)) continue;
        await client.query('BEGIN');
        try {
          await client.query(mig.sql);
          await client.query(
            `INSERT INTO database_migrations (version, name, applied_at) VALUES ($1, $2, NOW()) ON CONFLICT (version) DO NOTHING`,
            [mig.version, mig.name]
          );
          await client.query('COMMIT');
          newlyApplied.push(`${mig.version}_${mig.name}`);
        } catch (migErr) {
          await client.query('ROLLBACK');
          throw migErr;
        }
      }

      const tblRes = await client.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`,
        [safeSchema]
      );
      const tables = tblRes.rows.map((r) => String(r.tablename));
      await client.end();
      return {
        ok: true,
        dbType: 'postgresql',
        newlyApplied,
        tables,
        message:
          newlyApplied.length > 0
            ? `Đã khởi tạo thành công ${newlyApplied.length} migration và ${tables.length} bảng trên PostgreSQL.`
            : `Database PostgreSQL đã sẵn sàng (${tables.length} bảng).`,
      };
    } catch (err) {
      try {
        await client.end();
      } catch {
        // ignore
      }
      return {
        ok: false,
        dbType: 'postgresql',
        newlyApplied: [],
        tables: [],
        message: `Khởi tạo schema PostgreSQL thất bại: ${err instanceof Error ? err.message : 'Lỗi SQL'}`,
      };
    }
  }

  if (config.dbType === 'mssql') {
    const res = await initializeMssqlDatabase(config);
    return {
      ok: res.ok,
      dbType: 'mssql',
      newlyApplied: res.newlyApplied,
      tables: res.tables,
      appliedMigrations: res.appliedMigrations,
      message: res.message,
    };
  }

  // MySQL / MariaDB
  const engineType: DatabaseEngineType = config.dbType === 'mariadb' ? 'mariadb' : 'mysql';
  const engineLabel = engineType === 'mariadb' ? 'MariaDB' : 'MySQL';
  const safeDbName = sanitizeSqlIdentifier(config.dbName, 'qa_email_survey');
  let conn: mysql.Connection | null = null;
  try {
    try {
      conn = await mysql.createConnection({
        host: config.dbHost,
        port: Number(config.dbPort || 3306),
        database: safeDbName,
        user: config.dbUser,
        password: config.dbPasswordPlain || '',
        ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
        connectTimeout: 5000,
      });
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'ER_BAD_DB_ERROR') {
        const rootConn = await mysql.createConnection({
          host: config.dbHost,
          port: Number(config.dbPort || 3306),
          user: config.dbUser,
          password: config.dbPasswordPlain || '',
          ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
          connectTimeout: 5000,
        });
        try {
          await rootConn.query(
            `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
          );
          await rootConn.end();
        } catch (createErr) {
          await rootConn.end().catch(() => undefined);
          return {
            ok: false,
            dbType: engineType,
            newlyApplied: [],
            tables: [],
            message: `Tài khoản DB không có quyền CREATE DATABASE "${safeDbName}". Vui lòng tạo trước database trên ${engineLabel} rồi thử lại (${
              createErr instanceof Error ? createErr.message : 'Permission denied'
            }).`,
          };
        }
        conn = await mysql.createConnection({
          host: config.dbHost,
          port: Number(config.dbPort || 3306),
          database: safeDbName,
          user: config.dbUser,
          password: config.dbPasswordPlain || '',
          ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
          connectTimeout: 5000,
        });
      } else {
        throw err;
      }
    }

    await conn.query(`CREATE TABLE IF NOT EXISTS database_migrations (
      version VARCHAR(32) PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      applied_at VARCHAR(40) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const [appliedRows] = await conn.query(`SELECT version FROM database_migrations`);
    const appliedSet = new Set(
      Array.isArray(appliedRows)
        ? appliedRows.map((r) => String((r as { version: string }).version))
        : []
    );
    const newlyApplied: string[] = [];

    for (const mig of MYSQL_STATEMENTS) {
      if (appliedSet.has(mig.version)) continue;
      for (const stmt of mig.statements) {
        await conn.query(stmt);
      }
      await conn.query(
        `INSERT IGNORE INTO database_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
        [mig.version, mig.name, new Date().toISOString()]
      );
      newlyApplied.push(`${mig.version}_${mig.name}`);
    }

    const [tblRows] = await conn.query(`SHOW TABLES`);
    const tables = Array.isArray(tblRows)
      ? tblRows.map((r) => String(Object.values(r as Record<string, unknown>)[0]))
      : [];
    await conn.end();
    return {
      ok: true,
      dbType: engineType,
      newlyApplied,
      tables,
      message:
        newlyApplied.length > 0
          ? `Đã khởi tạo ${newlyApplied.length} migration và ${tables.length} bảng trên ${engineLabel}.`
          : `Database ${engineLabel} đã sẵn sàng (${tables.length} bảng).`,
    };
  } catch (err) {
    if (conn) await conn.end().catch(() => undefined);
    return {
      ok: false,
      dbType: engineType,
      newlyApplied: [],
      tables: [],
      message: `Khởi tạo schema ${engineLabel} thất bại: ${err instanceof Error ? err.message : 'Lỗi SQL'}`,
    };
  }
}

export async function saveServerDbConfigWithTestAndRollback(
  internalDb: InternalDb,
  nextPatch: Partial<ServerDbConfigInternal>
): Promise<{
  ok: boolean;
  rolledBack: boolean;
  testResult: DbConnectionTestResult;
  config: ServerDbConfigInternal;
  message: string;
}> {
  const previous = internalDb.getServerDbConfigInternal();
  const candidate: ServerDbConfigInternal = {
    ...previous,
    ...nextPatch,
    dbPasswordPlain:
      nextPatch.dbPasswordPlain !== undefined && nextPatch.dbPasswordPlain.length > 0
        ? nextPatch.dbPasswordPlain
        : previous.dbPasswordPlain,
  };

  if (previous.dbType === 'mssql') {
    await sharedMssqlPoolManager.resetPool(previous).catch(() => undefined);
  }

  const testResult = await testDatabaseConnection(candidate);
  if (!testResult.ok) {
    return {
      ok: false,
      rolledBack: true,
      testResult,
      config: previous,
      message: `Kiểm tra kết nối thất bại nên hệ thống đã hoàn tác (rollback) về cấu hình trước đó. Chi tiết: ${testResult.message}`,
    };
  }

  const saved = internalDb.saveServerDbConfig({
    ...candidate,
    dbPassword: nextPatch.dbPasswordPlain,
  });

  return {
    ok: true,
    rolledBack: false,
    testResult,
    config: { ...saved, dbPasswordPlain: candidate.dbPasswordPlain },
    message: 'Đã kiểm tra kết nối thành công và lưu cấu hình Server & Database.',
  };
}

export async function disconnectExternalDatabase(
  internalDb: InternalDb
): Promise<{
  ok: boolean;
  config: ServerDbConfigInternal;
  message: string;
}> {
  await sharedMssqlPoolManager.closeAll().catch(() => undefined);
  const previous = internalDb.getServerDbConfigInternal();
  const saved = internalDb.saveServerDbConfig({
    ...previous,
    dbType: 'sqlite',
  });
  return {
    ok: true,
    config: { ...saved, dbPasswordPlain: previous.dbPasswordPlain },
    message:
      'Đã ngắt kết nối cơ sở dữ liệu ngoài và chuyển hệ thống về SQLite nội bộ mặc định (dữ liệu hiện có được giữ nguyên).',
  };
}
