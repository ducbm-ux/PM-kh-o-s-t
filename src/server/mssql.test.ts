import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type sql from 'mssql';
import { InternalDb, type ServerDbConfigInternal } from './internalDb';
import {
  buildMssqlDriverConfig,
  buildMssqlMigrations,
  classifyMssqlError,
  EXPECTED_CORE_TABLES,
  executeMssqlTransaction,
  initializeMssqlDatabase,
  MssqlDataRepository,
  MssqlPoolManager,
  redactSensitiveFromMessage,
  testMssqlConnection,
  type MssqlPoolLike,
  type MssqlQueryResult,
  type MssqlRequestLike,
  type MssqlTransactionLike,
} from './mssqlConnector';
import { createServerBackup, restoreBackupArchive } from './backupManager';

process.env.DISABLE_AUTO_LISTEN = 'true';

interface RecordedQuery {
  command: string;
  params: Record<string, unknown>;
  inTransaction: boolean;
}

class SimulatedMssqlDriver {
  public readonly queries: RecordedQuery[] = [];
  public readonly driverConfigs: sql.config[] = [];
  public connectAttempts = 0;
  public closedCount = 0;
  public transactionsBegun = 0;
  public transactionsCommitted = 0;
  public transactionsRolledBack = 0;

  public tables = new Set<string>();
  public migrations = new Map<string, { version: string; name: string; applied_at: string }>();
  public store: Record<string, Record<string, unknown>[]> = {
    academic_years: [],
    survey_periods: [],
    recipients: [],
    send_logs: [],
    reconciliations: [],
    tracking_events: [],
    system_settings: [],
    dispatch_jobs: [],
    dispatch_queue_items: [],
    dispatch_logs: [],
    account_daily_usage: [],
    account_metadata_history: [],
  };

  public permissions = {
    canSelect: 1,
    canInsert: 1,
    canUpdate: 1,
    canDelete: 1,
    canCreateTable: 1,
    canAlterSchema: 1,
  };
  public dbAccessible = true;
  public connectError: Error | null = null;
  public transientFailCount = 0;
  public failOnQuerySubstring: string | null = null;

  public createPoolFactory(): (cfg: sql.config) => MssqlPoolLike {
    return (cfg: sql.config) => {
      this.driverConfigs.push(cfg);
      let connected = false;
      const driver = this;

      const makeRequest = (inTransaction: boolean): MssqlRequestLike => {
        const params: Record<string, unknown> = {};
        const req: MssqlRequestLike = {
          input(name: string, value: unknown) {
            params[name] = value;
            return req;
          },
          async query<T = Record<string, unknown>>(
            command: string
          ): Promise<MssqlQueryResult<T>> {
            driver.queries.push({ command, params: { ...params }, inTransaction });

            if (driver.transientFailCount > 0) {
              driver.transientFailCount -= 1;
              connected = false;
              const err = new Error('Connection lost (ECONNRESET)') as Error & { code?: string };
              err.code = 'ECONNRESET';
              throw err;
            }

            if (driver.failOnQuerySubstring && command.includes(driver.failOnQuerySubstring)) {
              throw new Error(`Simulated SQL failure on: ${driver.failOnQuerySubstring}`);
            }

            if (command.includes('@@VERSION')) {
              return {
                recordset: [
                  {
                    okFlag: 1,
                    loginName:
                      cfg.authentication?.type === 'ntlm'
                        ? `${cfg.authentication.options.domain || 'CORP'}\\${cfg.authentication.options.userName}`
                        : cfg.user || 'sa',
                    ver: 'Microsoft SQL Server 2022 (RTM-CU12) - 16.0.4115.5 (X64)',
                    currentDb: cfg.database,
                    dbId: driver.dbAccessible ? 5 : null,
                    hasAccess: driver.dbAccessible ? 1 : 0,
                  } as unknown as T,
                ],
              };
            }

            if (command.includes('HAS_DBACCESS')) {
              return {
                recordset: [
                  {
                    dbId: driver.dbAccessible ? 5 : null,
                    hasAccess: driver.dbAccessible ? 1 : 0,
                  } as unknown as T,
                ],
              };
            }

            if (command.includes('HAS_PERMS_BY_NAME')) {
              return {
                recordset: [{ ...driver.permissions } as unknown as T],
              };
            }

            if (command.includes('INFORMATION_SCHEMA.TABLES')) {
              const rows = Array.from(driver.tables)
                .sort()
                .map((t) => ({ TABLE_NAME: t }));
              return { recordset: rows as unknown as T[] };
            }

            if (command.includes('INFORMATION_SCHEMA.COLUMNS')) {
              const tbl = String(params.tableName || '');
              const colMap: Record<string, string[]> = {
                academic_years: ['id', 'code', 'name', 'start_date', 'end_date', 'status', 'is_default', 'notes', 'owner_id', 'department', 'created_at', 'updated_at'],
                survey_periods: ['id', 'code', 'name', 'academic_year_id', 'academic_year_name', 'target_audience', 'year', 'start_date', 'end_date', 'purpose', 'survey_url', 'status', 'notes', 'owner_id', 'department', 'collaborator_uids_json', 'template_round1_json', 'template_round2_json', 'created_at', 'updated_at'],
                recipients: ['id', 'campaign_id', 'owner_id', 'stt', 'full_name', 'email', 'is_valid_email', 'department', 'group_name', 'notes', 'created_at', 'updated_at'],
                send_logs: ['id', 'campaign_id', 'owner_id', 'recipient_id', 'recipient_email', 'recipient_name', 'round', 'provider', 'subject', 'status', 'sent_at', 'created_at'],
                reconciliations: ['id', 'campaign_id', 'owner_id', 'file_name', 'sheet_name', 'total_rows', 'matched_count', 'manual_check_count', 'unlisted_count', 'duplicate_count', 'unlisted_entries_json', 'imported_by', 'created_at'],
                tracking_events: ['token', 'campaign_id', 'recipient_id', 'round', 'created_at', 'opened_at', 'open_count', 'likely_scanner'],
                system_settings: ['id', 'organization_name', 'department_name', 'logo_data_url', 'retention_days', 'saved_templates_json', 'updated_at'],
                dispatch_jobs: ['id', 'owner_uid', 'campaign_id', 'campaign_code', 'campaign_name', 'survey_url', 'round', 'strategy', 'status', 'template_json', 'base_url', 'created_at', 'updated_at'],
                dispatch_queue_items: ['id', 'job_id', 'campaign_id', 'round', 'seq_index', 'recipient_id', 'recipient_email', 'recipient_name', 'status'],
                dispatch_logs: ['id', 'job_id', 'queue_item_id', 'campaign_id', 'campaign_code', 'round', 'recipient_id', 'recipient_email', 'recipient_name', 'sender_account_id', 'sender_account_email', 'sender_display_name', 'provider', 'subject', 'status', 'started_at'],
                account_daily_usage: ['account_id', 'usage_date', 'sent_count', 'updated_at'],
                account_metadata_history: ['account_id', 'email', 'display_name', 'provider', 'auth_mode', 'updated_at'],
              };
              const cols = (colMap[tbl] || []).map((COLUMN_NAME) => ({ COLUMN_NAME }));
              return { recordset: cols as unknown as T[] };
            }

            if (command.includes('CREATE TABLE')) {
              const matches = command.matchAll(/CREATE TABLE \[[^\]]+\]\.\[([^\]]+)\]/g);
              for (const m of matches) {
                driver.tables.add(m[1]);
              }
              return { recordset: [] };
            }

            if (command.includes('INSERT INTO') && command.includes('[database_migrations]')) {
              const ver = String(params.version || '');
              if (!driver.migrations.has(ver)) {
                driver.migrations.set(ver, {
                  version: ver,
                  name: String(params.name || ''),
                  applied_at: String(params.appliedAt || new Date().toISOString()),
                });
              }
              return { recordset: [], rowsAffected: [1] };
            }

            if (command.includes('SELECT version') && command.includes('[database_migrations]')) {
              const rows = Array.from(driver.migrations.values()).sort((a, b) =>
                a.version.localeCompare(b.version)
              );
              return { recordset: rows as unknown as T[] };
            }

            if (command.includes('MERGE') && command.includes('[academic_years]')) {
              const idx = driver.store.academic_years.findIndex((r) => r.id === params.id);
              const row = {
                id: params.id,
                code: params.code,
                name: params.name,
                start_date: params.startDate,
                end_date: params.endDate,
                status: params.status,
                is_default: params.isDefault,
                notes: params.notes,
                owner_id: params.ownerId,
                department: params.department,
                created_at: params.createdAt,
                updated_at: params.updatedAt,
              };
              if (idx >= 0) driver.store.academic_years[idx] = row;
              else driver.store.academic_years.push(row);
              return { recordset: [], rowsAffected: [1] };
            }

            if (command.startsWith('SELECT * FROM [') && command.includes('].[academic_years]')) {
              return { recordset: [...driver.store.academic_years] as unknown as T[] };
            }

            // Export SELECT * FROM [schema].[table]
            const selectAllMatch = command.match(/^SELECT \* FROM \[[^\]]+\]\.\[([a-z_]+)\]$/);
            if (selectAllMatch) {
              const tbl = selectAllMatch[1];
              return { recordset: [...(driver.store[tbl] || [])] as unknown as T[] };
            }

            // Delete from [schema].[table]
            const deleteAllMatch = command.match(/^DELETE FROM \[[^\]]+\]\.\[([a-z_]+)\]$/);
            if (deleteAllMatch) {
              const tbl = deleteAllMatch[1];
              const len = (driver.store[tbl] || []).length;
              driver.store[tbl] = [];
              return { recordset: [], rowsAffected: [len] };
            }

            // Parameterized backup INSERT INTO [schema].[table] ([c1], ...) VALUES (@p0, ...)
            const insertMatch = command.match(
              /^INSERT INTO \[[^\]]+\]\.\[([a-z_]+)\] \(([^)]+)\) VALUES \(([^)]+)\)$/
            );
            if (insertMatch) {
              const tbl = insertMatch[1];
              const cols = insertMatch[2].split(',').map((c) => c.trim().replace(/^\[|\]$/g, ''));
              const row: Record<string, unknown> = {};
              cols.forEach((col, i) => {
                row[col] = params[`p${i}`] ?? null;
              });
              driver.store[tbl] = driver.store[tbl] || [];
              driver.store[tbl].push(row);
              return { recordset: [], rowsAffected: [1] };
            }

            if (command.includes('INSERT INTO') && command.includes('[survey_periods]')) {
              driver.store.survey_periods.push({ ...params });
              return { recordset: [], rowsAffected: [1] };
            }

            if (command.includes('INSERT INTO') && command.includes('[recipients]')) {
              driver.store.recipients.push({ ...params });
              return { recordset: [], rowsAffected: [1] };
            }

            if (command.includes('UPDATE') && command.includes('[recipients]')) {
              let affected = 0;
              driver.store.recipients = driver.store.recipients.map((r) => {
                if (r.id === params.id) {
                  affected += 1;
                  return {
                    ...r,
                    send_status_1: params.sendStatus1,
                    response_status: params.responseStatus,
                    updated_at: params.updatedAt,
                  };
                }
                return r;
              });
              return { recordset: [], rowsAffected: [affected] };
            }

            if (command.includes('DELETE FROM') && command.includes('[survey_periods] WHERE')) {
              const before = driver.store.survey_periods.length;
              driver.store.survey_periods = driver.store.survey_periods.filter(
                (r) => r.id !== params.id
              );
              return { recordset: [], rowsAffected: [before - driver.store.survey_periods.length] };
            }

            return { recordset: [] };
          },
        };
        return req;
      };

      const pool: MssqlPoolLike = {
        get connected() {
          return connected;
        },
        async connect() {
          driver.connectAttempts += 1;
          if (driver.connectError) {
            throw driver.connectError;
          }
          connected = true;
          return pool;
        },
        async close() {
          connected = false;
          driver.closedCount += 1;
        },
        request() {
          return makeRequest(false);
        },
        transaction(): MssqlTransactionLike {
          return {
            async begin() {
              driver.transactionsBegun += 1;
            },
            async commit() {
              driver.transactionsCommitted += 1;
            },
            async rollback() {
              driver.transactionsRolledBack += 1;
            },
            request() {
              return makeRequest(true);
            },
          };
        },
      };
      return pool;
    };
  }
}

function makeMssqlConfig(overrides: Partial<ServerDbConfigInternal> = {}): ServerDbConfigInternal {
  return {
    serverName: 'QA Portal',
    serverHost: '0.0.0.0',
    publicDomain: 'https://khaosat.university.edu.vn',
    port: 3000,
    apiBaseUrl: '/api',
    corsOrigins: '',
    timezone: 'Asia/Ho_Chi_Minh',
    dbType: 'mssql',
    sqlitePath: '.data/app.db',
    dbHost: 'sql.university.edu.vn',
    dbPort: 1433,
    dbInstance: 'QA_INSTANCE',
    dbName: 'qa_email_survey',
    dbAuthType: 'sql',
    dbUser: 'qa_service',
    hasDbPassword: true,
    dbPasswordPlain: 'SuperSecretMssql#2026',
    dbSchema: 'dbo',
    dbSsl: true,
    dbTrustServerCertificate: true,
    migrationsCount: 0,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('1. Save, encrypt, and preserve SQL Server config (including dbInstance, authType, trustServerCertificate) without leaking password', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mssql-cfg-'));
  const db = new InternalDb(path.join(dir, 'test.db'));
  try {
    const saved = db.saveServerDbConfig({
      serverName: 'HUS QA OnPrem',
      serverHost: '0.0.0.0',
      publicDomain: 'https://khaosat.hus.edu.vn',
      port: 3000,
      apiBaseUrl: '/api',
      corsOrigins: '',
      timezone: 'Asia/Ho_Chi_Minh',
      dbType: 'mssql',
      sqlitePath: '.data/app.db',
      dbHost: '10.10.2.50',
      dbPort: 1433,
      dbInstance: 'SQLEXPRESS',
      dbName: 'qa_survey_prod',
      dbAuthType: 'windows',
      dbUser: 'HUS\\qa_svc',
      dbPassword: 'VerySecretPassword!99',
      dbSchema: '',
      dbSsl: true,
      dbTrustServerCertificate: false,
    });

    assert.equal(saved.dbType, 'mssql');
    assert.equal(saved.dbInstance, 'SQLEXPRESS');
    assert.equal(saved.dbAuthType, 'windows');
    assert.equal(saved.dbSchema, 'dbo'); // automatic dbo default
    assert.equal(saved.hasDbPassword, true);
    assert.equal(saved.dbTrustServerCertificate, false);
    assert.equal((saved as { dbPasswordPlain?: string }).dbPasswordPlain, undefined);

    // Updating metadata without sending new password preserves encrypted password
    const saved2 = db.saveServerDbConfig({
      ...saved,
      dbPort: 14330,
      dbTrustServerCertificate: true,
    });
    assert.equal(saved2.dbPort, 14330);
    assert.equal(saved2.dbTrustServerCertificate, true);

    const internal = db.getServerDbConfigInternal();
    assert.equal(internal.dbPasswordPlain, 'VerySecretPassword!99');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Driver config builds SQL Auth vs Windows NTLM Auth, Named Instance, TLS options, and 8-point connection test passes', async () => {
  const driver = new SimulatedMssqlDriver();
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());

  // Windows Auth parsing
  const winCfg = makeMssqlConfig({
    dbAuthType: 'windows',
    dbUser: 'UNIVERSITY\\qa_svc',
    dbInstance: 'QA_NAMED',
    dbPort: 1433,
  });
  const winDriver = buildMssqlDriverConfig(winCfg);
  assert.equal(winDriver.authentication?.type, 'ntlm');
  assert.equal(winDriver.authentication?.options.domain, 'UNIVERSITY');
  assert.equal(winDriver.authentication?.options.userName, 'qa_svc');
  assert.equal(winDriver.options?.instanceName, 'QA_NAMED');
  assert.equal(winDriver.options?.encrypt, true);
  assert.equal(winDriver.options?.trustServerCertificate, true);

  // SQL Auth + 8-point diagnostics
  const sqlCfg = makeMssqlConfig({ dbAuthType: 'sql', dbUser: 'qa_admin' });
  const diag = await testMssqlConnection(sqlCfg, poolMgr);
  assert.equal(diag.ok, true);
  assert.equal(diag.dbType, 'mssql');
  assert.equal(diag.databaseExists, true);
  assert.ok(diag.serverVersion?.includes('Microsoft SQL Server 2022'));
  assert.equal(diag.checks?.length, 8);
  assert.equal(diag.schemaSynced, false);
  assert.equal(diag.errorCode, 'SCHEMA_OUT_OF_SYNC');

  await poolMgr.closeAll();
});

test('3. Error classification handles wrong auth, unreachable host, missing DB, TLS error, missing permissions, and never leaks password', async () => {
  const secretPw = 'TopSecretPass#8844';
  const cfg = makeMssqlConfig({ dbPasswordPlain: secretPw });

  // Redaction check
  const leaked = `Login failed for user 'qa_service' with password=${secretPw}`;
  const redacted = redactSensitiveFromMessage(leaked, [secretPw]);
  assert.ok(!redacted.includes(secretPw));
  assert.ok(redacted.includes('***'));

  // Auth failure (SQL error 18456)
  const driver = new SimulatedMssqlDriver();
  driver.connectError = Object.assign(
    new Error(`Login failed for user 'qa_service' password=${secretPw}`),
    { code: 'ELOGIN', number: 18456 }
  );
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());
  const authFail = await testMssqlConnection(cfg, poolMgr);
  assert.equal(authFail.ok, false);
  assert.equal(authFail.errorCode, 'AUTH_FAILED');
  assert.ok(!authFail.message.includes(secretPw));
  assert.ok(!String(authFail.details || '').includes(secretPw));

  // Unreachable server (ESOCKET)
  driver.connectError = Object.assign(new Error('Failed to connect to 10.0.0.99:1433'), {
    code: 'ESOCKET',
  });
  const netFail = await testMssqlConnection(cfg, poolMgr);
  assert.equal(netFail.ok, false);
  assert.equal(netFail.errorCode, 'SERVER_UNREACHABLE');

  // TLS error
  const tlsCls = classifyMssqlError(
    new Error('self-signed certificate in certificate chain'),
    cfg
  );
  assert.equal(tlsCls.errorCode, 'TLS_CERTIFICATE_ERROR');

  // DB missing / inaccessible
  driver.connectError = null;
  driver.dbAccessible = false;
  const dbMissing = await testMssqlConnection(cfg, poolMgr);
  assert.equal(dbMissing.ok, false);
  assert.equal(dbMissing.errorCode, 'DATABASE_NOT_ACCESSIBLE');

  // Missing read/write permissions
  driver.dbAccessible = true;
  driver.permissions.canDelete = 0;
  const rwFail = await testMssqlConnection(cfg, poolMgr);
  assert.equal(rwFail.ok, false);
  assert.equal(rwFail.errorCode, 'PERMISSION_DENIED_RW');

  await poolMgr.closeAll();
});

test('4. T-SQL schema migrations initialize all 22 tables cleanly with PK/UQ/FK and are idempotent on re-run', async () => {
  const migrations = buildMssqlMigrations('dbo');
  assert.equal(migrations.length, 3);
  const allSql = migrations.flatMap((m) => m.statements).join('\n');
  assert.ok(allSql.includes('NVARCHAR('));
  assert.ok(allSql.includes('CONSTRAINT [FK_recipients_campaign] FOREIGN KEY'));
  assert.ok(allSql.includes('IF OBJECT_ID('));
  assert.ok(allSql.includes('SELECT 1 FROM sys.indexes'));

  const driver = new SimulatedMssqlDriver();
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());
  const cfg = makeMssqlConfig();

  const init1 = await initializeMssqlDatabase(cfg, poolMgr);
  assert.equal(init1.ok, true);
  assert.deepEqual(init1.newlyApplied, [
    '001_auth_rbac_core',
    '002_qa_business_tables',
    '003_dispatch_worker_and_ops',
  ]);
  assert.equal(init1.tables.length, EXPECTED_CORE_TABLES.length);
  assert.equal(driver.transactionsCommitted, 3);

  // Re-run is strictly idempotent and does not re-apply migrations
  const init2 = await initializeMssqlDatabase(cfg, poolMgr);
  assert.equal(init2.ok, true);
  assert.deepEqual(init2.newlyApplied, []);
  assert.equal(init2.tables.length, EXPECTED_CORE_TABLES.length);

  // Subsequent 8-point test reports schemaSynced = true
  const diag = await testMssqlConnection(cfg, poolMgr);
  assert.equal(diag.ok, true);
  assert.equal(diag.schemaSynced, true);
  assert.equal(diag.errorCode, undefined);

  await poolMgr.closeAll();
});

test('5. Server-DB config save tests connection, automatically rolls back unreachable MSSQL config, and disconnects cleanly via HTTP API', async () => {
  const { createConfiguredServer } = await import('../../server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mssql-api-'));
  const srv = createConfiguredServer({
    dbPath: path.join(dir, 'api.db'),
    enableEmbeddedWorker: false,
    seedSampleQaData: true,
  });
  const httpServer = await new Promise<import('http').Server>((resolve) => {
    const s = srv.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (httpServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const bootResp = await fetch(`${baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin.mssql',
        fullName: 'Admin MSSQL',
        email: 'admin.mssql@university.edu.vn',
        department: 'CNTT',
        password: 'StrongPassword#2026',
      }),
    });
    const boot = (await bootResp.json()) as { token: string };
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${boot.token}`,
    };

    // Test MSSQL against unreachable local port -> structured Vietnamese diagnostics
    const testResp = await fetch(`${baseUrl}/api/admin/server-db/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dbType: 'mssql',
        dbHost: '127.0.0.1',
        dbPort: 59433,
        dbName: 'qa_email_survey',
        dbAuthType: 'sql',
        dbUser: 'sa',
        dbPassword: 'HiddenSecretPassword#99',
        dbSchema: 'dbo',
        dbSsl: false,
        dbTrustServerCertificate: true,
      }),
    });
    assert.equal(testResp.status, 400);
    const testData = (await testResp.json()) as {
      ok: boolean;
      errorCode?: string;
      checks?: unknown[];
      message: string;
    };
    assert.equal(testData.ok, false);
    assert.equal(testData.errorCode, 'SERVER_UNREACHABLE');
    assert.ok(Array.isArray(testData.checks) && testData.checks.length > 0);
    assert.ok(!JSON.stringify(testData).includes('HiddenSecretPassword#99'));

    // Save unreachable MSSQL config -> automatic rollback to sqlite
    const saveResp = await fetch(`${baseUrl}/api/admin/server-db/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        serverName: 'Failed MSSQL Save',
        serverHost: '0.0.0.0',
        publicDomain: 'https://khaosat.university.edu.vn',
        port: 3000,
        apiBaseUrl: '/api',
        corsOrigins: '',
        timezone: 'Asia/Ho_Chi_Minh',
        dbType: 'mssql',
        sqlitePath: '.data/app.db',
        dbHost: '127.0.0.1',
        dbPort: 59433,
        dbInstance: 'SQLEXPRESS',
        dbName: 'qa_email_survey',
        dbAuthType: 'sql',
        dbUser: 'sa',
        dbPassword: 'HiddenSecretPassword#99',
        dbSchema: 'dbo',
        dbSsl: false,
        dbTrustServerCertificate: true,
      }),
    });
    assert.equal(saveResp.status, 400);
    const saveData = (await saveResp.json()) as {
      rolledBack: boolean;
      config: { dbType: string };
    };
    assert.equal(saveData.rolledBack, true);
    assert.equal(saveData.config.dbType, 'sqlite');

    // Disconnect endpoint resets safely to SQLite without deleting campaigns
    const discResp = await fetch(`${baseUrl}/api/admin/server-db/disconnect`, {
      method: 'POST',
      headers,
    });
    assert.equal(discResp.status, 200);
    const discData = (await discResp.json()) as {
      ok: boolean;
      config: { dbType: string };
      tables: string[];
    };
    assert.equal(discData.ok, true);
    assert.equal(discData.config.dbType, 'sqlite');
    assert.ok(discData.tables.includes('survey_periods'));
  } finally {
    srv.shutdown();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6 & 7. MssqlDataRepository performs parameterized CRUD and rolls back transaction cleanly on failure', async () => {
  const driver = new SimulatedMssqlDriver();
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());
  const cfg = makeMssqlConfig();
  const repo = new MssqlDataRepository(cfg, poolMgr);

  const now = new Date().toISOString();
  const injectionPayload = `2026-2027'; DROP TABLE users; --`;
  await repo.upsertAcademicYear({
    id: 'ay_1',
    code: '2026-2027',
    name: injectionPayload,
    startDate: '2026-09-01',
    endDate: '2027-06-30',
    status: 'active',
    isDefault: true,
    notes: 'Parameterized check',
    ownerId: 'u1',
    department: 'ĐBCL',
    createdAt: now,
    updatedAt: now,
  });

  // Ensure SQL command uses @name parameter and never interpolates injectionPayload directly
  const mergeQuery = driver.queries.find((q) => q.command.includes('MERGE'));
  assert.ok(mergeQuery);
  assert.ok(!mergeQuery.command.includes('DROP TABLE'));
  assert.equal(mergeQuery.params.name, injectionPayload);

  const years = await repo.listAcademicYears();
  assert.equal(years.length, 1);

  // Insert campaign + recipients in one transaction
  await repo.insertCampaignWithRecipients({
    campaign: {
      id: 'c_1',
      code: 'KS-01',
      name: 'Khảo sát MSSQL',
      academicYearId: 'ay_1',
      academicYearName: '2026-2027',
      targetAudience: 'Sinh viên',
      year: 2026,
      startDate: '2026-10-01',
      endDate: '2026-10-30',
      purpose: 'Kiểm định',
      surveyUrl: 'https://survey.edu.vn',
      status: 'active',
      notes: '',
      ownerId: 'u1',
      department: 'CNTT',
      templateRound1Json: '{}',
      templateRound2Json: '{}',
      createdAt: now,
      updatedAt: now,
    },
    recipients: [
      { id: 'r_1', stt: 1, fullName: 'Nguyễn Văn A', email: 'a@edu.vn', isValidEmail: true, department: 'CNTT' },
      { id: 'r_2', stt: 2, fullName: 'Trần Thị B', email: 'b@edu.vn', isValidEmail: true, department: 'CNTT' },
    ],
  });
  assert.equal(driver.store.survey_periods.length, 1);
  assert.equal(driver.store.recipients.length, 2);

  // Update & Delete
  const updated = await repo.updateRecipientStatus({
    id: 'r_1',
    sendStatus1: 'sent',
    responseStatus: 'responded',
    updatedAt: now,
  });
  assert.equal(updated, 1);

  const deleted = await repo.deleteCampaign('c_1');
  assert.equal(deleted, 1);
  assert.equal(driver.store.survey_periods.length, 0);

  // Transaction rollback check when error occurs mid-transaction
  const pool = await poolMgr.getPool(cfg);
  await assert.rejects(
    executeMssqlTransaction(pool, async (tx) => {
      await tx.request().query(`SELECT 1`);
      throw new Error('Mid-transaction failure');
    }),
    /Mid-transaction failure/
  );
  assert.equal(driver.transactionsRolledBack, 1);

  await poolMgr.closeAll();
});

test('8. MssqlPoolManager recovers automatically from transient disconnect (ECONNRESET) by resetting pool and retrying', async () => {
  const driver = new SimulatedMssqlDriver();
  driver.transientFailCount = 1; // First attempt simulates SQL Server restart / dropped socket
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());
  const cfg = makeMssqlConfig();

  const repo = new MssqlDataRepository(cfg, poolMgr);
  const years = await repo.listAcademicYears();
  assert.deepEqual(years, []);
  assert.equal(driver.connectAttempts, 2);
  assert.equal(driver.closedCount, 1);

  await poolMgr.closeAll();
});

test('9. MssqlDataRepository backup export and FK-safe transactional restore plus SQLite backup integration', async () => {
  const driver = new SimulatedMssqlDriver();
  const poolMgr = new MssqlPoolManager(driver.createPoolFactory());
  const cfg = makeMssqlConfig();
  const repo = new MssqlDataRepository(cfg, poolMgr);

  // Seed simulated SQL Server tables via transactional restore
  const counts = await repo.restoreBackupTables({
    academic_years: [
      { id: 'ay_bk', code: '2026', name: 'Năm học 2026', start_date: '2026-09-01', end_date: '2027-06-30', status: 'active', is_default: 1, notes: '', owner_id: 'u1', department: 'ĐBCL', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    ],
    survey_periods: [
      { id: 'c_bk', code: 'BK-01', name: 'Kỳ Backup', academic_year_id: 'ay_bk', academic_year_name: 'Năm học 2026', target_audience: 'SV', year: 2026, start_date: '2026-10-01', end_date: '2026-10-15', purpose: '', survey_url: 'https://s.edu', status: 'active', notes: '', owner_id: 'u1', department: 'ĐBCL', collaborator_uids_json: '[]', template_round1_json: '{}', template_round2_json: '{}', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    ],
    recipients: [
      { id: 'r_bk', campaign_id: 'c_bk', owner_id: 'u1', stt: 1, full_name: 'SV Test', email: 'sv@edu.vn', is_valid_email: 1, department: 'CNTT', group_name: '', notes: '', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    ],
  });
  assert.equal(counts.academic_years, 1);
  assert.equal(counts.survey_periods, 1);
  assert.equal(counts.recipients, 1);

  // Verify children deleted before parents and parents inserted before children
  const deleteCmds = driver.queries
    .filter((q) => q.command.startsWith('DELETE FROM [dbo].['))
    .map((q) => q.command.match(/\[([a-z_]+)\]$/)?.[1]);
  assert.ok(deleteCmds.indexOf('recipients') < deleteCmds.indexOf('survey_periods'));
  assert.ok(deleteCmds.indexOf('survey_periods') < deleteCmds.indexOf('academic_years'));

  const insertCmds = driver.queries
    .filter((q) => q.command.startsWith('INSERT INTO [dbo].['))
    .map((q) => q.command.match(/INSERT INTO \[dbo\]\.\[([a-z_]+)\]/)?.[1]);
  assert.ok(insertCmds.indexOf('academic_years') < insertCmds.indexOf('survey_periods'));
  assert.ok(insertCmds.indexOf('survey_periods') < insertCmds.indexOf('recipients'));

  const exported = await repo.exportBackupTables();
  assert.equal(exported.academic_years.length, 1);
  assert.equal(exported.survey_periods.length, 1);
  assert.equal(exported.recipients.length, 1);

  // Verify async backup/restore functions also work seamlessly for SQLite
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mssql-bk-'));
  const db = new InternalDb(path.join(dir, 'bk.db'), { seedSampleQaData: true });
  try {
    const rec = await createServerBackup(db, { createdBy: 'tester', notes: 'Async backup test' });
    assert.ok(rec.fileName.endsWith('.json'));
    const raw = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), '.data', 'backups', rec.fileName), 'utf8')
    );
    const restored = await restoreBackupArchive(db, raw, rec.fileName);
    assert.ok(restored.restoredCounts.surveyPeriods >= 1);
    fs.rmSync(path.join(process.cwd(), '.data', 'backups', rec.fileName), { force: true });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  await poolMgr.closeAll();
});

// Optional live SQL Server verification when MSSQL_TEST_HOST is provided in CI/On-Premises
test(
  '10. Optional live SQL Server E2E verification (runs only when MSSQL_TEST_HOST env is set)',
  { skip: !process.env.MSSQL_TEST_HOST },
  async () => {
    const liveCfg = makeMssqlConfig({
      dbHost: process.env.MSSQL_TEST_HOST!,
      dbPort: Number(process.env.MSSQL_TEST_PORT || 1433),
      dbInstance: process.env.MSSQL_TEST_INSTANCE || '',
      dbName: process.env.MSSQL_TEST_NAME || 'qa_email_survey_test',
      dbAuthType: process.env.MSSQL_TEST_AUTH === 'windows' ? 'windows' : 'sql',
      dbUser: process.env.MSSQL_TEST_USER || 'sa',
      dbPasswordPlain: process.env.MSSQL_TEST_PASSWORD || '',
      dbSchema: process.env.MSSQL_TEST_SCHEMA || 'dbo',
      dbSsl: process.env.MSSQL_TEST_SSL === 'true',
      dbTrustServerCertificate: process.env.MSSQL_TEST_TRUST_CERT !== 'false',
    });

    const diag = await testMssqlConnection(liveCfg);
    assert.equal(diag.ok, true, diag.message);
    const init = await initializeMssqlDatabase(liveCfg);
    assert.equal(init.ok, true, init.message);
    assert.equal(init.tables.length, EXPECTED_CORE_TABLES.length);
  }
);
