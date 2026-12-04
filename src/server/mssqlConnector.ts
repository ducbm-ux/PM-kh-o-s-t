import crypto from 'crypto';
import sql from 'mssql';
import type {
  DbConnectionTestResult,
  DbDiagnosticCheckItem,
} from '../types/survey';
import type { ServerDbConfigInternal } from './internalDb';

export const EXPECTED_CORE_TABLES = [
  'database_migrations',
  'roles',
  'users',
  'user_sessions',
  'academic_years',
  'survey_periods',
  'recipients',
  'send_logs',
  'reconciliations',
  'tracking_events',
  'account_daily_usage',
  'account_runtime_state',
  'account_metadata_history',
  'dispatch_jobs',
  'dispatch_queue_items',
  'dispatch_logs',
  'worker_status',
  'worker_logs',
  'system_settings',
  'server_db_config',
  'audit_logs',
  'backup_history',
] as const;

export interface MssqlQueryResult<T = Record<string, unknown>> {
  recordset: T[];
  rowsAffected?: number[];
}

export interface MssqlRequestLike {
  input: (name: string, value: unknown) => MssqlRequestLike;
  query: <T = Record<string, unknown>>(command: string) => Promise<MssqlQueryResult<T>>;
}

export interface MssqlTransactionLike {
  begin: () => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
  request: () => MssqlRequestLike;
}

export interface MssqlPoolLike {
  connected: boolean;
  connect: () => Promise<MssqlPoolLike>;
  close: () => Promise<void>;
  request: () => MssqlRequestLike;
  transaction: () => MssqlTransactionLike;
}

export type MssqlPoolFactory = (driverConfig: sql.config) => MssqlPoolLike;

export function defaultMssqlPoolFactory(driverConfig: sql.config): MssqlPoolLike {
  const pool = new sql.ConnectionPool(driverConfig);
  return {
    get connected() {
      return pool.connected;
    },
    async connect() {
      await pool.connect();
      return this;
    },
    async close() {
      await pool.close();
    },
    request() {
      return wrapRequest(pool.request());
    },
    transaction() {
      const tx = new sql.Transaction(pool);
      return {
        begin: async () => {
          await tx.begin();
        },
        commit: () => tx.commit(),
        rollback: () => tx.rollback(),
        request: () => wrapRequest(tx.request()),
      };
    },
  };
}

function wrapRequest(req: sql.Request): MssqlRequestLike {
  const wrapper: MssqlRequestLike = {
    input(name: string, value: unknown) {
      req.input(name, value === undefined ? null : value);
      return wrapper;
    },
    async query<T = Record<string, unknown>>(command: string) {
      const res = await req.query<T>(command);
      return {
        recordset: Array.isArray(res.recordset) ? res.recordset : [],
        rowsAffected: res.rowsAffected,
      };
    },
  };
  return wrapper;
}

export function sanitizeMssqlIdentifier(name: string | undefined, fallback: string): string {
  const cleaned = (name || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
  return cleaned || fallback;
}

export function quoteMssqlIdent(ident: string, fallback: string): string {
  return `[${sanitizeMssqlIdentifier(ident, fallback)}]`;
}

export function buildMssqlDriverConfig(
  config: ServerDbConfigInternal,
  targetDatabaseOverride?: string
): sql.config {
  const host = (config.dbHost || '127.0.0.1').trim();
  const instanceName = (config.dbInstance || '').trim();
  const database = (targetDatabaseOverride ?? config.dbName ?? 'qa_email_survey').trim() || 'master';
  const authType = config.dbAuthType === 'windows' ? 'windows' : 'sql';
  const encrypt = Boolean(config.dbSsl);
  const trustServerCertificate = Boolean(config.dbTrustServerCertificate);

  const driverCfg: sql.config = {
    server: host,
    database,
    connectionTimeout: 6000,
    requestTimeout: 15000,
    pool: {
      max: 10,
      min: 0,
      idleTimeoutMillis: 30000,
    },
    options: {
      encrypt,
      trustServerCertificate,
      enableArithAbort: true,
      ...(instanceName ? { instanceName } : {}),
    },
  };

  if (!instanceName || (config.dbPort && Number(config.dbPort) !== 1433)) {
    driverCfg.port = Number(config.dbPort || 1433);
  }

  if (authType === 'windows') {
    const rawUser = (config.dbUser || '').trim();
    let domain = '';
    let userName = rawUser;
    if (rawUser.includes('\\')) {
      const idx = rawUser.indexOf('\\');
      domain = rawUser.slice(0, idx).trim();
      userName = rawUser.slice(idx + 1).trim();
    }
    driverCfg.authentication = {
      type: 'ntlm',
      options: {
        domain,
        userName,
        password: config.dbPasswordPlain || '',
      },
    };
  } else {
    driverCfg.user = (config.dbUser || '').trim();
    driverCfg.password = config.dbPasswordPlain || '';
  }

  return driverCfg;
}

function hashPoolKey(driverCfg: sql.config): string {
  const authSig = driverCfg.authentication
    ? `${driverCfg.authentication.type}:${JSON.stringify(driverCfg.authentication.options)}`
    : `${driverCfg.user || ''}:${driverCfg.password || ''}`;
  const raw = JSON.stringify({
    server: driverCfg.server,
    port: driverCfg.port,
    database: driverCfg.database,
    options: driverCfg.options,
    authSig,
  });
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

export function isTransientMssqlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string; originalError?: { code?: string; message?: string } };
  const code = String(e.code || e.originalError?.code || '').toUpperCase();
  const msg = String(e.message || e.originalError?.message || '').toLowerCase();
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNCLOSED' ||
    code === 'ESOCKET' ||
    code === 'EPIPE' ||
    code === 'ETIMEOUT' ||
    code === 'ENOTOPEN' ||
    msg.includes('connection is closed') ||
    msg.includes('connection lost') ||
    msg.includes('socket hang up') ||
    msg.includes('econnreset')
  );
}

export class MssqlPoolManager {
  private readonly pools = new Map<string, MssqlPoolLike>();
  private readonly factory: MssqlPoolFactory;

  constructor(factory: MssqlPoolFactory = defaultMssqlPoolFactory) {
    this.factory = factory;
  }

  public async getPool(
    config: ServerDbConfigInternal,
    targetDatabaseOverride?: string
  ): Promise<MssqlPoolLike> {
    const driverCfg = buildMssqlDriverConfig(config, targetDatabaseOverride);
    const key = hashPoolKey(driverCfg);
    const existing = this.pools.get(key);
    if (existing && existing.connected) {
      return existing;
    }
    if (existing) {
      await existing.close().catch(() => undefined);
      this.pools.delete(key);
    }
    const pool = this.factory(driverCfg);
    await pool.connect();
    this.pools.set(key, pool);
    return pool;
  }

  public async resetPool(
    config: ServerDbConfigInternal,
    targetDatabaseOverride?: string
  ): Promise<void> {
    const driverCfg = buildMssqlDriverConfig(config, targetDatabaseOverride);
    const key = hashPoolKey(driverCfg);
    const existing = this.pools.get(key);
    if (existing) {
      this.pools.delete(key);
      await existing.close().catch(() => undefined);
    }
  }

  public async withRetry<T>(
    config: ServerDbConfigInternal,
    fn: (pool: MssqlPoolLike) => Promise<T>,
    opts: { databaseOverride?: string; maxAttempts?: number } = {}
  ): Promise<T> {
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const pool = await this.getPool(config, opts.databaseOverride);
        return await fn(pool);
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts && isTransientMssqlError(err)) {
          await this.resetPool(config, opts.databaseOverride);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  public async closeAll(): Promise<void> {
    const entries = Array.from(this.pools.entries());
    this.pools.clear();
    await Promise.all(entries.map(([, p]) => p.close().catch(() => undefined)));
  }

  public getActivePoolCount(): number {
    return this.pools.size;
  }
}

export const sharedMssqlPoolManager = new MssqlPoolManager();

export function redactSensitiveFromMessage(raw: string, secrets: (string | undefined)[] = []): string {
  let out = raw || '';
  for (const s of secrets) {
    if (s && s.length >= 2) {
      out = out.split(s).join('***');
    }
  }
  out = out.replace(/password\s*=\s*[^;\s]+/gi, 'password=***');
  return out;
}

export function classifyMssqlError(
  err: unknown,
  config: Pick<ServerDbConfigInternal, 'dbHost' | 'dbPort' | 'dbInstance' | 'dbName' | 'dbUser' | 'dbAuthType' | 'dbPasswordPlain'>
): {
  errorCode: string;
  message: string;
  detail: string;
  failedStep: DbDiagnosticCheckItem['key'];
} {
  const e = (err || {}) as {
    code?: string;
    number?: number;
    message?: string;
    originalError?: { code?: string; number?: number; message?: string; info?: { number?: number; message?: string } };
  };
  const code = String(e.code || e.originalError?.code || '').toUpperCase();
  const num = Number(e.number || e.originalError?.number || e.originalError?.info?.number || 0);
  const rawMsg = String(
    e.originalError?.info?.message || e.originalError?.message || e.message || 'Lỗi kết nối SQL Server'
  );
  const safeDetail = redactSensitiveFromMessage(rawMsg, [config.dbPasswordPlain]);
  const lower = safeDetail.toLowerCase();

  // Certificate / TLS / Encryption errors
  if (
    lower.includes('certificate') ||
    lower.includes('self signed') ||
    lower.includes('self-signed') ||
    lower.includes('tls') ||
    lower.includes('ssl') ||
    lower.includes('unable to verify') ||
    lower.includes('altnames') ||
    code.includes('CERT')
  ) {
    return {
      errorCode: 'TLS_CERTIFICATE_ERROR',
      failedStep: 'connectivity',
      message:
        'Lỗi chứng chỉ hoặc mã hóa kết nối (TLS/SSL) tới Microsoft SQL Server. Hãy kiểm tra chứng chỉ máy chủ hoặc bật tùy chọn Trust Server Certificate theo chính sách bảo mật của đơn vị.',
      detail: safeDetail,
    };
  }

  // Authentication errors (SQL Server error 18456 or ELOGIN)
  if (
    code === 'ELOGIN' ||
    num === 18456 ||
    num === 18452 ||
    lower.includes('login failed') ||
    lower.includes('ntlm') ||
    lower.includes('sspi')
  ) {
    if (num === 4060 || lower.includes('cannot open database')) {
      return {
        errorCode: 'DATABASE_NOT_ACCESSIBLE',
        failedStep: 'database_access',
        message: `Không truy cập được Database "${config.dbName}" (Database chưa tồn tại hoặc tài khoản chưa được cấp quyền truy cập).`,
        detail: safeDetail,
      };
    }
    return {
      errorCode: 'AUTH_FAILED',
      failedStep: 'authentication',
      message:
        config.dbAuthType === 'windows'
          ? 'Xác thực Windows / Integrated Authentication thất bại. Kiểm tra tài khoản DOMAIN\\username, mật khẩu hoặc cấu hình xác thực của môi trường máy chủ.'
          : 'Sai tài khoản hoặc mật khẩu đăng nhập SQL Server.',
      detail: safeDetail,
    };
  }

  // Database does not exist / cannot open database (4060)
  if (num === 4060 || num === 911 || lower.includes('cannot open database') || lower.includes('does not exist')) {
    return {
      errorCode: 'DATABASE_NOT_ACCESSIBLE',
      failedStep: 'database_access',
      message: `Không truy cập được Database "${config.dbName}". Vui lòng yêu cầu Quản trị viên / cán bộ CNTT tạo trước Database và cấp quyền phù hợp.`,
      detail: safeDetail,
    };
  }

  // Permission errors
  if (num === 262 || num === 2760 || lower.includes('create table permission denied')) {
    return {
      errorCode: 'PERMISSION_DENIED_DDL',
      failedStep: 'schema_ddl',
      message: 'Tài khoản SQL Server không đủ quyền tạo hoặc cập nhật bảng (CREATE TABLE / ALTER).',
      detail: safeDetail,
    };
  }
  if (num === 229 || num === 230 || lower.includes('permission was denied')) {
    return {
      errorCode: 'PERMISSION_DENIED_RW',
      failedStep: 'read_write',
      message: 'Tài khoản SQL Server không đủ quyền đọc/ghi dữ liệu trên Database.',
      detail: safeDetail,
    };
  }

  // Unreachable host / port / instance
  if (
    code === 'ESOCKET' ||
    code === 'ETIMEOUT' ||
    code === 'EINSTLOOKUP' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    lower.includes('failed to connect') ||
    lower.includes('timeout') ||
    lower.includes('getaddrinfo')
  ) {
    return {
      errorCode: 'SERVER_UNREACHABLE',
      failedStep: 'connectivity',
      message: `Không tìm thấy hoặc không kết nối được tới Microsoft SQL Server (${config.dbHost}${
        config.dbInstance ? `\\${config.dbInstance}` : `:${config.dbPort || 1433}`
      }).`,
      detail: safeDetail,
    };
  }

  return {
    errorCode: code || 'MSSQL_ERROR',
    failedStep: 'connectivity',
    message: `Kết nối Microsoft SQL Server thất bại: ${safeDetail}`,
    detail: safeDetail,
  };
}

export async function executeMssqlTransaction<T>(
  pool: MssqlPoolLike,
  fn: (tx: MssqlTransactionLike) => Promise<T>
): Promise<T> {
  const tx = pool.transaction();
  await tx.begin();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

export interface MssqlDiagnosticResult extends DbConnectionTestResult {
  tables?: string[];
  appliedMigrations?: { version: string; name: string; applied_at: string }[];
}

export async function testMssqlConnection(
  config: ServerDbConfigInternal,
  poolManager: MssqlPoolManager = sharedMssqlPoolManager
): Promise<MssqlDiagnosticResult> {
  const started = Date.now();
  const checks: DbDiagnosticCheckItem[] = [];
  const safeSchema = sanitizeMssqlIdentifier(config.dbSchema || 'dbo', 'dbo');
  const targetDb = (config.dbName || 'qa_email_survey').trim();

  if (config.dbAuthType === 'windows' && !(config.dbUser || '').trim()) {
    return {
      ok: false,
      dbType: 'mssql',
      latencyMs: Date.now() - started,
      errorCode: 'AUTH_FAILED',
      checks: [
        {
          key: 'authentication',
          label: 'Phương thức xác thực Windows',
          ok: false,
          detail:
            'Cần nhập tài khoản Windows (DOMAIN\\username) và mật khẩu khi kết nối từ máy chủ Linux/Node.js qua NTLM, hoặc chuyển sang SQL Server Authentication.',
        },
      ],
      message:
        'Windows Authentication trên môi trường Node.js nội bộ yêu cầu thông tin DOMAIN\\username hoặc dịch vụ Kerberos/SSPI.',
    };
  }

  try {
    const diag = await poolManager.withRetry(config, async (pool) => {
      checks.push({
        key: 'connectivity',
        label: 'Kết nối máy chủ SQL Server',
        ok: true,
        detail: `${config.dbHost}${config.dbInstance ? `\\${config.dbInstance}` : `:${config.dbPort || 1433}`}`,
      });

      // 1. Auth & Version & Test query
      const infoRes = await pool
        .request()
        .input('targetDb', targetDb)
        .query<{
          okFlag: number;
          loginName: string;
          ver: string;
          currentDb: string;
          dbId: number | null;
          hasAccess: number | null;
        }>(
          `SELECT
             1 AS okFlag,
             SUSER_SNAME() AS loginName,
             @@VERSION AS ver,
             DB_NAME() AS currentDb,
             DB_ID(@targetDb) AS dbId,
             HAS_DBACCESS(@targetDb) AS hasAccess`
        );
      const info = infoRes.recordset[0];
      const serverVersion = String(info?.ver || 'Microsoft SQL Server').split('\n')[0].trim();

      checks.push({
        key: 'authentication',
        label: 'Xác thực tài khoản',
        ok: Boolean(info?.loginName),
        detail: info?.loginName ? `Đăng nhập thành công (${info.loginName})` : 'Đã xác thực',
      });
      checks.push({
        key: 'server_version',
        label: 'Phiên bản SQL Server',
        ok: true,
        detail: serverVersion,
      });
      checks.push({
        key: 'test_query',
        label: 'Truy vấn thử (SELECT 1)',
        ok: Number(info?.okFlag) === 1,
        detail: Number(info?.okFlag) === 1 ? 'Thành công' : 'Không phản hồi',
      });

      const dbAccessible = info?.dbId !== null && info?.dbId !== undefined && Number(info?.hasAccess ?? 1) === 1;
      checks.push({
        key: 'database_access',
        label: 'Truy cập Database',
        ok: dbAccessible,
        detail: dbAccessible
          ? `Database "${info?.currentDb || targetDb}" tồn tại và truy cập được`
          : `Database "${targetDb}" chưa tồn tại hoặc không có quyền truy cập`,
      });

      if (!dbAccessible) {
        return {
          ok: false,
          databaseExists: false,
          serverVersion,
          errorCode: 'DATABASE_NOT_ACCESSIBLE',
          message: `Không truy cập được Database "${targetDb}". Vui lòng nhờ Admin / cán bộ CNTT tạo Database và cấp quyền phù hợp.`,
          tables: [] as string[],
          appliedMigrations: [] as { version: string; name: string; applied_at: string }[],
          schemaSynced: false,
        };
      }

      // 2. Permissions check (SELECT/INSERT/UPDATE/DELETE + CREATE TABLE / ALTER)
      const permRes = await pool
        .request()
        .input('schemaName', safeSchema)
        .query<{
          canSelect: number;
          canInsert: number;
          canUpdate: number;
          canDelete: number;
          canCreateTable: number;
          canAlterSchema: number;
        }>(
          `SELECT
             ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'SELECT'), 0) AS canSelect,
             ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'INSERT'), 0) AS canInsert,
             ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'UPDATE'), 0) AS canUpdate,
             ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'DELETE'), 0) AS canDelete,
             ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE'), 0) AS canCreateTable,
             ISNULL(HAS_PERMS_BY_NAME(@schemaName, 'SCHEMA', 'ALTER'), 0) AS canAlterSchema`
        );
      const perm = permRes.recordset[0] || {
        canSelect: 0,
        canInsert: 0,
        canUpdate: 0,
        canDelete: 0,
        canCreateTable: 0,
        canAlterSchema: 0,
      };
      const rwOk =
        Number(perm.canSelect) === 1 &&
        Number(perm.canInsert) === 1 &&
        Number(perm.canUpdate) === 1 &&
        Number(perm.canDelete) === 1;
      const ddlOk = Number(perm.canCreateTable) === 1;

      checks.push({
        key: 'read_write',
        label: 'Quyền đọc và ghi dữ liệu',
        ok: rwOk,
        detail: rwOk
          ? 'Đủ quyền SELECT, INSERT, UPDATE, DELETE'
          : 'Thiếu một hoặc nhiều quyền đọc/ghi (SELECT/INSERT/UPDATE/DELETE)',
      });
      checks.push({
        key: 'schema_ddl',
        label: 'Quyền tạo / cập nhật bảng',
        ok: ddlOk,
        detail: ddlOk
          ? 'Đủ quyền CREATE TABLE / ALTER SCHEMA'
          : 'Thiếu quyền CREATE TABLE để khởi tạo/nâng cấp cấu trúc bảng',
      });

      // 3. Schema & table inspection
      const tblRes = await pool
        .request()
        .input('schemaName', safeSchema)
        .query<{ TABLE_NAME: string }>(
          `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @schemaName AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME ASC`
        );
      const tables = tblRes.recordset.map((r) => String(r.TABLE_NAME));
      const missingTables = EXPECTED_CORE_TABLES.filter(
        (t) => !tables.some((existing) => existing.toLowerCase() === t.toLowerCase())
      );

      let appliedMigrations: { version: string; name: string; applied_at: string }[] = [];
      if (tables.some((t) => t.toLowerCase() === 'database_migrations')) {
        const migRes = await pool
          .request()
          .query<{ version: string; name: string; applied_at: string }>(
            `SELECT version, name, CONVERT(NVARCHAR(40), applied_at, 127) AS applied_at FROM ${quoteMssqlIdent(safeSchema, 'dbo')}.[database_migrations] ORDER BY version ASC`
          );
        appliedMigrations = migRes.recordset;
      }

      const hasLatestMig = appliedMigrations.some((m) => m.version === '003');
      const schemaSynced = missingTables.length === 0 && hasLatestMig;
      checks.push({
        key: 'schema_sync',
        label: 'Đồng bộ cấu trúc bảng & Migration',
        ok: schemaSynced,
        detail: schemaSynced
          ? `Đã đồng bộ đầy đủ ${tables.length} bảng (Migration v003)`
          : tables.length === 0
          ? 'Database trống — cần nhấn "KHỞI TẠO CƠ SỞ DỮ LIỆU" để tạo bảng'
          : `Cấu trúc Database chưa đồng bộ (thiếu ${missingTables.length} bảng: ${missingTables.slice(0, 4).join(', ')}${missingTables.length > 4 ? '...' : ''})`,
      });

      if (!rwOk) {
        return {
          ok: false,
          databaseExists: true,
          serverVersion,
          schemaSynced,
          errorCode: 'PERMISSION_DENIED_RW',
          message: 'Kết nối được SQL Server nhưng tài khoản không đủ quyền đọc/ghi dữ liệu trên Database.',
          tables,
          appliedMigrations,
        };
      }
      if (!ddlOk && !schemaSynced) {
        return {
          ok: false,
          databaseExists: true,
          serverVersion,
          schemaSynced,
          errorCode: 'PERMISSION_DENIED_DDL',
          message: 'Tài khoản SQL Server không đủ quyền tạo bảng (CREATE TABLE) để khởi tạo cấu trúc dữ liệu.',
          tables,
          appliedMigrations,
        };
      }

      return {
        ok: true,
        databaseExists: true,
        serverVersion,
        schemaSynced,
        errorCode: schemaSynced ? undefined : 'SCHEMA_OUT_OF_SYNC',
        message: schemaSynced
          ? `Kết nối Microsoft SQL Server (${config.dbHost}/${targetDb}) thành công. Cấu trúc ${tables.length} bảng đã đồng bộ.`
          : `Kết nối Microsoft SQL Server thành công. Lưu ý: cấu trúc bảng chưa được khởi tạo/đồng bộ (${tables.length}/${EXPECTED_CORE_TABLES.length} bảng).`,
        tables,
        appliedMigrations,
      };
    });

    return {
      ok: diag.ok,
      dbType: 'mssql',
      latencyMs: Date.now() - started,
      serverVersion: diag.serverVersion,
      databaseExists: diag.databaseExists,
      schemaSynced: diag.schemaSynced,
      errorCode: diag.errorCode,
      checks,
      tables: diag.tables,
      appliedMigrations: diag.appliedMigrations,
      message: diag.message,
    };
  } catch (err) {
    const classified = classifyMssqlError(err, config);
    const failedSteps: DbDiagnosticCheckItem['key'][] = [
      'connectivity',
      'authentication',
      'database_access',
      'read_write',
      'schema_ddl',
    ];
    for (const key of failedSteps) {
      if (!checks.some((c) => c.key === key)) {
        checks.push({
          key,
          label:
            key === 'connectivity'
              ? 'Kết nối máy chủ SQL Server'
              : key === 'authentication'
              ? 'Xác thực tài khoản'
              : key === 'database_access'
              ? 'Truy cập Database'
              : key === 'read_write'
              ? 'Quyền đọc và ghi dữ liệu'
              : 'Quyền tạo / cập nhật bảng',
          ok: key !== classified.failedStep && checks.every((c) => c.ok),
          detail: key === classified.failedStep ? classified.detail : 'Chưa thể kiểm tra do lỗi trước đó',
        });
        if (key === classified.failedStep) break;
      }
    }
    return {
      ok: false,
      dbType: 'mssql',
      latencyMs: Date.now() - started,
      errorCode: classified.errorCode,
      checks,
      message: classified.message,
      details: classified.detail,
    };
  }
}

export function buildMssqlMigrations(schemaRaw = 'dbo'): {
  version: string;
  name: string;
  statements: string[];
}[] {
  const s = quoteMssqlIdent(schemaRaw, 'dbo');
  const sRaw = sanitizeMssqlIdentifier(schemaRaw, 'dbo');
  const tbl = (name: string) => `${s}.${quoteMssqlIdent(name, name)}`;
  const fullNameLiteral = (name: string) => `${sRaw}.${sanitizeMssqlIdentifier(name, name)}`;

  const createIfMissing = (table: string, body: string) => `
    IF OBJECT_ID(N'${fullNameLiteral(table)}', N'U') IS NULL
    BEGIN
      CREATE TABLE ${tbl(table)} (
        ${body}
      );
    END
  `;

  const createIndexIfMissing = (idx: string, table: string, cols: string) => `
    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'${idx}' AND object_id = OBJECT_ID(N'${fullNameLiteral(table)}')
    )
    BEGIN
      CREATE INDEX ${quoteMssqlIdent(idx, idx)} ON ${tbl(table)} (${cols});
    END
  `;

  return [
    {
      version: '001',
      name: 'auth_rbac_core',
      statements: [
        createIfMissing(
          'database_migrations',
          `[version] NVARCHAR(32) NOT NULL CONSTRAINT [PK_database_migrations] PRIMARY KEY,
           [name] NVARCHAR(128) NOT NULL,
           [applied_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'roles',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_roles] PRIMARY KEY,
           [code] NVARCHAR(64) NOT NULL CONSTRAINT [UQ_roles_code] UNIQUE,
           [name] NVARCHAR(150) NOT NULL,
           [description] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_roles_desc] DEFAULT N'',
           [default_scope] NVARCHAR(32) NOT NULL CONSTRAINT [DF_roles_scope] DEFAULT N'own',
           [permissions_json] NVARCHAR(MAX) NOT NULL,
           [is_system] BIT NOT NULL CONSTRAINT [DF_roles_sys] DEFAULT 0,
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'users',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_users] PRIMARY KEY,
           [username] NVARCHAR(100) NOT NULL CONSTRAINT [UQ_users_username] UNIQUE,
           [full_name] NVARCHAR(200) NOT NULL,
           [email] NVARCHAR(200) NOT NULL,
           [department] NVARCHAR(200) NOT NULL CONSTRAINT [DF_users_dept] DEFAULT N'',
           [role_id] NVARCHAR(64) NOT NULL,
           [custom_permissions_json] NVARCHAR(MAX) NULL,
           [data_scope] NVARCHAR(32) NOT NULL CONSTRAINT [DF_users_scope] DEFAULT N'own',
           [assigned_campaign_ids_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_users_camps] DEFAULT N'[]',
           [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_users_status] DEFAULT N'active',
           [password_hash] NVARCHAR(500) NOT NULL,
           [must_change_password] BIT NOT NULL CONSTRAINT [DF_users_mcp] DEFAULT 0,
           [last_login_at] NVARCHAR(40) NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [FK_users_role] FOREIGN KEY ([role_id]) REFERENCES ${tbl('roles')}([id])`
        ),
        createIndexIfMissing('idx_users_role', 'users', '[role_id]'),
        createIndexIfMissing('idx_users_status', 'users', '[status]'),
        createIfMissing(
          'user_sessions',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_user_sessions] PRIMARY KEY,
           [user_id] NVARCHAR(64) NOT NULL,
           [token_hash] NVARCHAR(128) NOT NULL CONSTRAINT [UQ_user_sessions_token] UNIQUE,
           [ip_address] NVARCHAR(80) NOT NULL CONSTRAINT [DF_sess_ip] DEFAULT N'',
           [user_agent] NVARCHAR(255) NOT NULL CONSTRAINT [DF_sess_ua] DEFAULT N'',
           [created_at] NVARCHAR(40) NOT NULL,
           [expires_at] NVARCHAR(40) NOT NULL,
           [revoked_at] NVARCHAR(40) NULL,
           CONSTRAINT [FK_sessions_user] FOREIGN KEY ([user_id]) REFERENCES ${tbl('users')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_sessions_user', 'user_sessions', '[user_id]'),
        createIndexIfMissing('idx_sessions_expires', 'user_sessions', '[expires_at]'),
      ],
    },
    {
      version: '002',
      name: 'qa_business_tables',
      statements: [
        createIfMissing(
          'academic_years',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_academic_years] PRIMARY KEY,
           [code] NVARCHAR(64) NOT NULL CONSTRAINT [UQ_academic_years_code] UNIQUE,
           [name] NVARCHAR(200) NOT NULL,
           [start_date] NVARCHAR(32) NOT NULL,
           [end_date] NVARCHAR(32) NOT NULL,
           [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_ay_status] DEFAULT N'active',
           [is_default] BIT NOT NULL CONSTRAINT [DF_ay_def] DEFAULT 0,
           [notes] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_ay_notes] DEFAULT N'',
           [owner_id] NVARCHAR(64) NOT NULL,
           [department] NVARCHAR(200) NOT NULL CONSTRAINT [DF_ay_dept] DEFAULT N'',
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'survey_periods',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_survey_periods] PRIMARY KEY,
           [code] NVARCHAR(64) NOT NULL CONSTRAINT [UQ_survey_periods_code] UNIQUE,
           [name] NVARCHAR(250) NOT NULL,
           [academic_year_id] NVARCHAR(64) NOT NULL,
           [academic_year_name] NVARCHAR(200) NOT NULL,
           [target_audience] NVARCHAR(200) NOT NULL,
           [year] INT NOT NULL,
           [start_date] NVARCHAR(32) NOT NULL,
           [end_date] NVARCHAR(32) NOT NULL,
           [purpose] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sp_purpose] DEFAULT N'',
           [survey_url] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sp_url] DEFAULT N'',
           [sender_provider] NVARCHAR(32) NULL,
           [sender_account_id] NVARCHAR(128) NULL,
           [sender_account_email] NVARCHAR(200) NULL,
           [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_sp_status] DEFAULT N'draft',
           [notes] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sp_notes] DEFAULT N'',
           [owner_id] NVARCHAR(64) NOT NULL,
           [department] NVARCHAR(200) NOT NULL CONSTRAINT [DF_sp_dept] DEFAULT N'',
           [collaborator_uids_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sp_collab] DEFAULT N'[]',
           [template_round1_json] NVARCHAR(MAX) NOT NULL,
           [template_round2_json] NVARCHAR(MAX) NOT NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [FK_sp_academic_year] FOREIGN KEY ([academic_year_id]) REFERENCES ${tbl('academic_years')}([id])`
        ),
        createIndexIfMissing('idx_survey_periods_year', 'survey_periods', '[academic_year_id]'),
        createIfMissing(
          'recipients',
          `[id] NVARCHAR(96) NOT NULL CONSTRAINT [PK_recipients] PRIMARY KEY,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [owner_id] NVARCHAR(64) NOT NULL,
           [stt] INT NOT NULL CONSTRAINT [DF_rec_stt] DEFAULT 1,
           [full_name] NVARCHAR(200) NOT NULL,
           [email] NVARCHAR(200) NOT NULL,
           [is_valid_email] BIT NOT NULL CONSTRAINT [DF_rec_valid] DEFAULT 1,
           [department] NVARCHAR(200) NOT NULL CONSTRAINT [DF_rec_dept] DEFAULT N'',
           [group_name] NVARCHAR(150) NOT NULL CONSTRAINT [DF_rec_grp] DEFAULT N'',
           [notes] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_rec_notes] DEFAULT N'',
           [send_status_1] NVARCHAR(32) NOT NULL CONSTRAINT [DF_rec_ss1] DEFAULT N'unsent',
           [sent_at_1] NVARCHAR(40) NULL,
           [send_error_1] NVARCHAR(MAX) NULL,
           [open_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_rec_open] DEFAULT N'unknown',
           [opened_at] NVARCHAR(40) NULL,
           [response_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_rec_resp] DEFAULT N'not_responded',
           [responded_at] NVARCHAR(40) NULL,
           [responded_before_reminder] BIT NULL,
           [manual_verified] BIT NOT NULL CONSTRAINT [DF_rec_mv] DEFAULT 0,
           [reminder_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_rec_rem] DEFAULT N'not_due',
           [reminder_sent_at] NVARCHAR(40) NULL,
           [reminder_error] NVARCHAR(MAX) NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [FK_recipients_campaign] FOREIGN KEY ([campaign_id]) REFERENCES ${tbl('survey_periods')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_recipients_campaign', 'recipients', '[campaign_id], [stt]'),
        createIndexIfMissing('idx_recipients_email', 'recipients', '[campaign_id], [email]'),
        createIfMissing(
          'send_logs',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_send_logs] PRIMARY KEY,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [owner_id] NVARCHAR(64) NOT NULL,
           [recipient_id] NVARCHAR(96) NOT NULL,
           [recipient_email] NVARCHAR(200) NOT NULL,
           [recipient_name] NVARCHAR(200) NOT NULL,
           [round] INT NOT NULL,
           [provider] NVARCHAR(32) NOT NULL,
           [sender_account_id] NVARCHAR(128) NULL,
           [sender_account_email] NVARCHAR(200) NULL,
           [subject] NVARCHAR(MAX) NOT NULL,
           [status] NVARCHAR(32) NOT NULL,
           [message_id] NVARCHAR(500) NULL,
           [error_message] NVARCHAR(MAX) NULL,
           [sent_at] NVARCHAR(40) NOT NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [FK_send_logs_campaign] FOREIGN KEY ([campaign_id]) REFERENCES ${tbl('survey_periods')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_send_logs_campaign', 'send_logs', '[campaign_id], [sent_at] DESC'),
        createIfMissing(
          'reconciliations',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_reconciliations] PRIMARY KEY,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [owner_id] NVARCHAR(64) NOT NULL,
           [file_name] NVARCHAR(255) NOT NULL,
           [sheet_name] NVARCHAR(150) NOT NULL,
           [total_rows] INT NOT NULL CONSTRAINT [DF_reco_tot] DEFAULT 0,
           [matched_count] INT NOT NULL CONSTRAINT [DF_reco_mat] DEFAULT 0,
           [manual_check_count] INT NOT NULL CONSTRAINT [DF_reco_mc] DEFAULT 0,
           [unlisted_count] INT NOT NULL CONSTRAINT [DF_reco_un] DEFAULT 0,
           [duplicate_count] INT NOT NULL CONSTRAINT [DF_reco_dup] DEFAULT 0,
           [unlisted_entries_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_reco_json] DEFAULT N'[]',
           [imported_by] NVARCHAR(150) NOT NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [FK_reconciliations_campaign] FOREIGN KEY ([campaign_id]) REFERENCES ${tbl('survey_periods')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_reconciliations_campaign', 'reconciliations', '[campaign_id], [created_at] DESC'),
        createIfMissing(
          'tracking_events',
          `[token] NVARCHAR(96) NOT NULL CONSTRAINT [PK_tracking_events] PRIMARY KEY,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [recipient_id] NVARCHAR(96) NOT NULL,
           [round] INT NOT NULL CONSTRAINT [DF_trk_round] DEFAULT 1,
           [created_at] NVARCHAR(40) NOT NULL,
           [opened_at] NVARCHAR(40) NULL,
           [open_count] INT NOT NULL CONSTRAINT [DF_trk_cnt] DEFAULT 0,
           [last_user_agent] NVARCHAR(255) NULL,
           [likely_scanner] BIT NOT NULL CONSTRAINT [DF_trk_scan] DEFAULT 0,
           CONSTRAINT [FK_tracking_campaign] FOREIGN KEY ([campaign_id]) REFERENCES ${tbl('survey_periods')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_tracking_campaign', 'tracking_events', '[campaign_id]'),
      ],
    },
    {
      version: '003',
      name: 'dispatch_worker_and_ops',
      statements: [
        createIfMissing(
          'account_daily_usage',
          `[account_id] NVARCHAR(128) NOT NULL,
           [usage_date] NVARCHAR(16) NOT NULL,
           [sent_count] INT NOT NULL CONSTRAINT [DF_adu_cnt] DEFAULT 0,
           [updated_at] NVARCHAR(40) NOT NULL,
           CONSTRAINT [PK_account_daily_usage] PRIMARY KEY ([account_id], [usage_date])`
        ),
        createIfMissing(
          'account_runtime_state',
          `[account_id] NVARCHAR(128) NOT NULL CONSTRAINT [PK_account_runtime_state] PRIMARY KEY,
           [rate_limited_until] NVARCHAR(40) NULL,
           [last_rate_limit_error] NVARCHAR(MAX) NULL,
           [last_rate_limited_at] NVARCHAR(40) NULL,
           [cooldown_until] NVARCHAR(40) NULL,
           [emails_in_current_batch] INT NOT NULL CONSTRAINT [DF_ars_eib] DEFAULT 0,
           [batch_number] INT NOT NULL CONSTRAINT [DF_ars_bn] DEFAULT 1,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'account_metadata_history',
          `[account_id] NVARCHAR(128) NOT NULL CONSTRAINT [PK_account_metadata_history] PRIMARY KEY,
           [email] NVARCHAR(200) NOT NULL,
           [display_name] NVARCHAR(200) NOT NULL,
           [provider] NVARCHAR(32) NOT NULL,
           [provider_subtype] NVARCHAR(32) NULL,
           [auth_mode] NVARCHAR(32) NOT NULL,
           [deleted_at] NVARCHAR(40) NULL,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'dispatch_jobs',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_dispatch_jobs] PRIMARY KEY,
           [owner_uid] NVARCHAR(64) NOT NULL,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [campaign_code] NVARCHAR(64) NOT NULL,
           [campaign_name] NVARCHAR(250) NOT NULL,
           [survey_url] NVARCHAR(MAX) NOT NULL,
           [round] INT NOT NULL,
           [strategy] NVARCHAR(32) NOT NULL,
           [single_account_id] NVARCHAR(128) NULL,
           [status] NVARCHAR(32) NOT NULL,
           [total_count] INT NOT NULL CONSTRAINT [DF_dj_tot] DEFAULT 0,
           [sent_count] INT NOT NULL CONSTRAINT [DF_dj_sent] DEFAULT 0,
           [failed_count] INT NOT NULL CONSTRAINT [DF_dj_fail] DEFAULT 0,
           [retry_count] INT NOT NULL CONSTRAINT [DF_dj_ret] DEFAULT 0,
           [needs_reconciliation_count] INT NOT NULL CONSTRAINT [DF_dj_nrc] DEFAULT 0,
           [queued_count] INT NOT NULL CONSTRAINT [DF_dj_q] DEFAULT 0,
           [sending_count] INT NOT NULL CONSTRAINT [DF_dj_snd] DEFAULT 0,
           [cancelled_count] INT NOT NULL CONSTRAINT [DF_dj_can] DEFAULT 0,
           [current_account_id] NVARCHAR(128) NULL,
           [current_account_email] NVARCHAR(200) NULL,
           [current_account_name] NVARCHAR(200) NULL,
           [current_batch_index] INT NOT NULL CONSTRAINT [DF_dj_cbi] DEFAULT 1,
           [last_rr_cursor] INT NOT NULL CONSTRAINT [DF_dj_rrc] DEFAULT 0,
           [schedule_at] NVARCHAR(40) NULL,
           [wait_reason] NVARCHAR(MAX) NULL,
           [next_send_at] NVARCHAR(40) NULL,
           [last_error] NVARCHAR(MAX) NULL,
           [template_json] NVARCHAR(MAX) NOT NULL,
           [attachments_json] NVARCHAR(MAX) NULL,
           [base_url] NVARCHAR(MAX) NOT NULL,
           [created_at] NVARCHAR(40) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL,
           [started_at] NVARCHAR(40) NULL,
           [completed_at] NVARCHAR(40) NULL`
        ),
        createIndexIfMissing('idx_dispatch_jobs_campaign', 'dispatch_jobs', '[campaign_id], [created_at] DESC'),
        createIndexIfMissing('idx_dispatch_jobs_status', 'dispatch_jobs', '[status]'),
        createIfMissing(
          'dispatch_queue_items',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_dispatch_queue_items] PRIMARY KEY,
           [job_id] NVARCHAR(64) NOT NULL,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [round] INT NOT NULL,
           [seq_index] INT NOT NULL,
           [recipient_id] NVARCHAR(96) NOT NULL,
           [recipient_email] NVARCHAR(200) NOT NULL,
           [recipient_name] NVARCHAR(200) NOT NULL,
           [recipient_dept] NVARCHAR(200) NOT NULL CONSTRAINT [DF_dqi_dept] DEFAULT N'',
           [status] NVARCHAR(32) NOT NULL,
           [assigned_account_id] NVARCHAR(128) NULL,
           [attempt_count] INT NOT NULL CONSTRAINT [DF_dqi_att] DEFAULT 0,
           [locked_by] NVARCHAR(64) NULL,
           [locked_at] NVARCHAR(40) NULL,
           [started_at] NVARCHAR(40) NULL,
           [completed_at] NVARCHAR(40) NULL,
           [next_retry_at] NVARCHAR(40) NULL,
           [message_id] NVARCHAR(500) NULL,
           [tracking_token] NVARCHAR(96) NULL,
           [provider_status_code] NVARCHAR(64) NULL,
           [error_message] NVARCHAR(MAX) NULL,
           [retried_at] NVARCHAR(40) NULL,
           [resolved_by] NVARCHAR(150) NULL,
           [resolved_at] NVARCHAR(40) NULL,
           CONSTRAINT [FK_queue_items_job] FOREIGN KEY ([job_id]) REFERENCES ${tbl('dispatch_jobs')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_queue_job_status_seq', 'dispatch_queue_items', '[job_id], [status], [seq_index]'),
        createIndexIfMissing('idx_queue_campaign_round_rec', 'dispatch_queue_items', '[campaign_id], [round], [recipient_id], [status]'),
        createIfMissing(
          'dispatch_logs',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_dispatch_logs] PRIMARY KEY,
           [job_id] NVARCHAR(64) NOT NULL,
           [queue_item_id] NVARCHAR(64) NOT NULL,
           [campaign_id] NVARCHAR(64) NOT NULL,
           [campaign_code] NVARCHAR(64) NOT NULL,
           [round] INT NOT NULL,
           [recipient_id] NVARCHAR(96) NOT NULL,
           [recipient_email] NVARCHAR(200) NOT NULL,
           [recipient_name] NVARCHAR(200) NOT NULL,
           [sender_account_id] NVARCHAR(128) NOT NULL,
           [sender_account_email] NVARCHAR(200) NOT NULL,
           [sender_display_name] NVARCHAR(200) NOT NULL,
           [provider] NVARCHAR(32) NOT NULL,
           [subject] NVARCHAR(MAX) NOT NULL,
           [status] NVARCHAR(32) NOT NULL,
           [provider_status_code] NVARCHAR(64) NULL,
           [message_id] NVARCHAR(500) NULL,
           [error_message] NVARCHAR(MAX) NULL,
           [attempt_count] INT NOT NULL CONSTRAINT [DF_dl_att] DEFAULT 1,
           [started_at] NVARCHAR(40) NOT NULL,
           [completed_at] NVARCHAR(40) NULL,
           [retried_at] NVARCHAR(40) NULL,
           CONSTRAINT [FK_dispatch_logs_job] FOREIGN KEY ([job_id]) REFERENCES ${tbl('dispatch_jobs')}([id]) ON DELETE CASCADE`
        ),
        createIndexIfMissing('idx_dispatch_logs_job', 'dispatch_logs', '[job_id], [started_at] DESC'),
        createIndexIfMissing('idx_dispatch_logs_campaign', 'dispatch_logs', '[campaign_id], [started_at] DESC'),
        createIndexIfMissing('idx_dispatch_logs_account', 'dispatch_logs', '[sender_account_id], [started_at] DESC'),
        createIfMissing(
          'worker_status',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_worker_status] PRIMARY KEY,
           [worker_id] NVARCHAR(64) NOT NULL,
           [pid] INT NOT NULL,
           [status] NVARCHAR(32) NOT NULL,
           [mode] NVARCHAR(32) NOT NULL,
           [last_started_at] NVARCHAR(40) NOT NULL,
           [last_heartbeat_at] NVARCHAR(40) NOT NULL,
           [lease_expires_at] NVARCHAR(40) NOT NULL,
           [last_job_at] NVARCHAR(40) NULL,
           [last_error] NVARCHAR(MAX) NULL,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'worker_logs',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_worker_logs] PRIMARY KEY,
           [level] NVARCHAR(16) NOT NULL,
           [worker_id] NVARCHAR(64) NOT NULL,
           [job_id] NVARCHAR(64) NULL,
           [message] NVARCHAR(MAX) NOT NULL,
           [details] NVARCHAR(MAX) NULL,
           [created_at] NVARCHAR(40) NOT NULL`
        ),
        createIndexIfMissing('idx_worker_logs_created', 'worker_logs', '[created_at] DESC'),
        createIfMissing(
          'system_settings',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_system_settings] PRIMARY KEY,
           [organization_name] NVARCHAR(255) NOT NULL,
           [department_name] NVARCHAR(255) NOT NULL,
           [logo_data_url] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_ss_logo] DEFAULT N'',
           [retention_days] INT NOT NULL CONSTRAINT [DF_ss_ret] DEFAULT 365,
           [saved_templates_json] NVARCHAR(MAX) NOT NULL,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'server_db_config',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_server_db_config] PRIMARY KEY,
           [server_name] NVARCHAR(200) NOT NULL,
           [server_host] NVARCHAR(120) NOT NULL,
           [public_domain] NVARCHAR(255) NOT NULL,
           [port] INT NOT NULL,
           [api_base_url] NVARCHAR(255) NOT NULL,
           [cors_origins] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sdc_cors] DEFAULT N'',
           [timezone] NVARCHAR(64) NOT NULL CONSTRAINT [DF_sdc_tz] DEFAULT N'Asia/Ho_Chi_Minh',
           [db_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_sdc_type] DEFAULT N'mssql',
           [sqlite_path] NVARCHAR(255) NOT NULL CONSTRAINT [DF_sdc_sq] DEFAULT N'.data/app.db',
           [db_host] NVARCHAR(200) NOT NULL CONSTRAINT [DF_sdc_host] DEFAULT N'127.0.0.1',
           [db_port] INT NOT NULL CONSTRAINT [DF_sdc_port] DEFAULT 1433,
           [db_instance] NVARCHAR(128) NOT NULL CONSTRAINT [DF_sdc_inst] DEFAULT N'',
           [db_name] NVARCHAR(128) NOT NULL CONSTRAINT [DF_sdc_name] DEFAULT N'qa_email_survey',
           [db_auth_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_sdc_auth] DEFAULT N'sql',
           [db_user] NVARCHAR(128) NOT NULL CONSTRAINT [DF_sdc_user] DEFAULT N'',
           [db_password_enc] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_sdc_pw] DEFAULT N'',
           [db_schema] NVARCHAR(64) NOT NULL CONSTRAINT [DF_sdc_sch] DEFAULT N'dbo',
           [db_ssl] BIT NOT NULL CONSTRAINT [DF_sdc_ssl] DEFAULT 0,
           [db_trust_server_certificate] BIT NOT NULL CONSTRAINT [DF_sdc_tsc] DEFAULT 0,
           [updated_at] NVARCHAR(40) NOT NULL`
        ),
        createIfMissing(
          'audit_logs',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_audit_logs] PRIMARY KEY,
           [actor_uid] NVARCHAR(64) NOT NULL,
           [actor_username] NVARCHAR(100) NOT NULL CONSTRAINT [DF_al_un] DEFAULT N'',
           [actor_email] NVARCHAR(200) NOT NULL,
           [action] NVARCHAR(100) NOT NULL,
           [target_type] NVARCHAR(64) NOT NULL,
           [target_id] NVARCHAR(128) NOT NULL,
           [details] NVARCHAR(MAX) NOT NULL,
           [ip_address] NVARCHAR(80) NOT NULL CONSTRAINT [DF_al_ip] DEFAULT N'',
           [created_at] NVARCHAR(40) NOT NULL`
        ),
        createIndexIfMissing('idx_audit_logs_created', 'audit_logs', '[created_at] DESC'),
        createIfMissing(
          'backup_history',
          `[id] NVARCHAR(64) NOT NULL CONSTRAINT [PK_backup_history] PRIMARY KEY,
           [file_name] NVARCHAR(255) NOT NULL,
           [file_size] INT NOT NULL CONSTRAINT [DF_bh_sz] DEFAULT 0,
           [db_type] NVARCHAR(32) NOT NULL,
           [created_by] NVARCHAR(150) NOT NULL,
           [notes] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_bh_notes] DEFAULT N'',
           [restored_at] NVARCHAR(40) NULL,
           [created_at] NVARCHAR(40) NOT NULL`
        ),
        createIndexIfMissing('idx_backup_history_created', 'backup_history', '[created_at] DESC'),
      ],
    },
  ];
}

export async function initializeMssqlDatabase(
  config: ServerDbConfigInternal,
  poolManager: MssqlPoolManager = sharedMssqlPoolManager
): Promise<{
  ok: boolean;
  newlyApplied: string[];
  appliedMigrations: { version: string; name: string; applied_at: string }[];
  tables: string[];
  message: string;
}> {
  const safeSchema = sanitizeMssqlIdentifier(config.dbSchema || 'dbo', 'dbo');
  const qSchema = quoteMssqlIdent(safeSchema, 'dbo');
  const targetDb = (config.dbName || 'qa_email_survey').trim();

  try {
    return await poolManager.withRetry(config, async (pool) => {
      // Ensure database exists and is accessible; do NOT silently drop or auto-create if DBA didn't create it
      const dbCheck = await pool
        .request()
        .input('targetDb', targetDb)
        .query<{ dbId: number | null; hasAccess: number | null }>(
          `SELECT DB_ID(@targetDb) AS dbId, HAS_DBACCESS(@targetDb) AS hasAccess`
        );
      const row = dbCheck.recordset[0];
      if (!row || row.dbId === null || row.dbId === undefined || Number(row.hasAccess ?? 1) !== 1) {
        return {
          ok: false,
          newlyApplied: [],
          appliedMigrations: [],
          tables: [],
          message: `Database "${targetDb}" chưa tồn tại hoặc tài khoản chưa được cấp quyền truy cập. Vui lòng nhờ Admin / cán bộ CNTT tạo Database "${targetDb}" trên SQL Server và cấp quyền db_owner/DDL rồi nhấn Khởi tạo lại.`,
        };
      }

      if (safeSchema !== 'dbo') {
        await pool.request().query(`
          IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = N'${safeSchema}')
          BEGIN
            EXEC(N'CREATE SCHEMA ${qSchema}');
          END
        `);
      }

      // Ensure migration table exists first (idempotent)
      await pool.request().query(`
        IF OBJECT_ID(N'${safeSchema}.database_migrations', N'U') IS NULL
        BEGIN
          CREATE TABLE ${qSchema}.[database_migrations] (
            [version] NVARCHAR(32) NOT NULL CONSTRAINT [PK_database_migrations] PRIMARY KEY,
            [name] NVARCHAR(128) NOT NULL,
            [applied_at] NVARCHAR(40) NOT NULL
          );
        END
      `);

      const appliedRes = await pool
        .request()
        .query<{ version: string; name: string; applied_at: string }>(
          `SELECT version, name, applied_at FROM ${qSchema}.[database_migrations] ORDER BY version ASC`
        );
      const appliedSet = new Set(appliedRes.recordset.map((r) => String(r.version)));
      const migrations = buildMssqlMigrations(safeSchema);
      const newlyApplied: string[] = [];

      for (const mig of migrations) {
        if (appliedSet.has(mig.version)) continue;
        await executeMssqlTransaction(pool, async (tx) => {
          for (const stmt of mig.statements) {
            await tx.request().query(stmt);
          }
          await tx
            .request()
            .input('version', mig.version)
            .input('name', mig.name)
            .input('appliedAt', new Date().toISOString())
            .query(
              `IF NOT EXISTS (SELECT 1 FROM ${qSchema}.[database_migrations] WHERE [version] = @version)
               INSERT INTO ${qSchema}.[database_migrations] ([version], [name], [applied_at])
               VALUES (@version, @name, @appliedAt)`
            );
        });
        newlyApplied.push(`${mig.version}_${mig.name}`);
      }

      const finalMigs = await pool
        .request()
        .query<{ version: string; name: string; applied_at: string }>(
          `SELECT version, name, applied_at FROM ${qSchema}.[database_migrations] ORDER BY version ASC`
        );

      const tblRes = await pool
        .request()
        .input('schemaName', safeSchema)
        .query<{ TABLE_NAME: string }>(
          `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @schemaName AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME ASC`
        );
      const tables = tblRes.recordset.map((r) => String(r.TABLE_NAME));

      return {
        ok: true,
        newlyApplied,
        appliedMigrations: finalMigs.recordset,
        tables,
        message:
          newlyApplied.length > 0
            ? `Đã khởi tạo thành công ${newlyApplied.length} migration T-SQL và ${tables.length} bảng trên Microsoft SQL Server.`
            : `Database Microsoft SQL Server đã sẵn sàng và đồng bộ (${tables.length} bảng).`,
      };
    });
  } catch (err) {
    const classified = classifyMssqlError(err, config);
    return {
      ok: false,
      newlyApplied: [],
      appliedMigrations: [],
      tables: [],
      message: `Khởi tạo schema Microsoft SQL Server thất bại: ${classified.message}`,
    };
  }
}

/**
 * Parameterized CRUD & Transaction Repository for Microsoft SQL Server.
 * Guarantees parameterized queries (@param), explicit Transaction boundaries,
 * and FK-safe ordering for data operations and backup/restore.
 */
export class MssqlDataRepository {
  private readonly config: ServerDbConfigInternal;
  private readonly poolManager: MssqlPoolManager;
  private readonly schema: string;

  constructor(
    config: ServerDbConfigInternal,
    poolManager: MssqlPoolManager = sharedMssqlPoolManager
  ) {
    this.config = config;
    this.poolManager = poolManager;
    this.schema = quoteMssqlIdent(config.dbSchema || 'dbo', 'dbo');
  }

  private tbl(name: string): string {
    return `${this.schema}.${quoteMssqlIdent(name, name)}`;
  }

  public async upsertAcademicYear(input: {
    id: string;
    code: string;
    name: string;
    startDate: string;
    endDate: string;
    status: string;
    isDefault: boolean;
    notes: string;
    ownerId: string;
    department: string;
    createdAt: string;
    updatedAt: string;
  }): Promise<void> {
    await this.poolManager.withRetry(this.config, async (pool) => {
      await executeMssqlTransaction(pool, async (tx) => {
        if (input.isDefault) {
          await tx
            .request()
            .input('updatedAt', input.updatedAt)
            .query(`UPDATE ${this.tbl('academic_years')} SET [is_default] = 0, [updated_at] = @updatedAt`);
        }
        await tx
          .request()
          .input('id', input.id)
          .input('code', input.code)
          .input('name', input.name)
          .input('startDate', input.startDate)
          .input('endDate', input.endDate)
          .input('status', input.status)
          .input('isDefault', input.isDefault ? 1 : 0)
          .input('notes', input.notes)
          .input('ownerId', input.ownerId)
          .input('department', input.department)
          .input('createdAt', input.createdAt)
          .input('updatedAt', input.updatedAt)
          .query(`
            MERGE ${this.tbl('academic_years')} AS target
            USING (SELECT @id AS id) AS src ON target.[id] = src.id
            WHEN MATCHED THEN
              UPDATE SET
                [code] = @code,
                [name] = @name,
                [start_date] = @startDate,
                [end_date] = @endDate,
                [status] = @status,
                [is_default] = @isDefault,
                [notes] = @notes,
                [department] = @department,
                [updated_at] = @updatedAt
            WHEN NOT MATCHED THEN
              INSERT ([id], [code], [name], [start_date], [end_date], [status], [is_default], [notes], [owner_id], [department], [created_at], [updated_at])
              VALUES (@id, @code, @name, @startDate, @endDate, @status, @isDefault, @notes, @ownerId, @department, @createdAt, @updatedAt);
          `);
      });
    });
  }

  public async listAcademicYears(): Promise<Record<string, unknown>[]> {
    return this.poolManager.withRetry(this.config, async (pool) => {
      const res = await pool
        .request()
        .query(`SELECT * FROM ${this.tbl('academic_years')} ORDER BY [is_default] DESC, [start_date] DESC`);
      return res.recordset;
    });
  }

  public async insertCampaignWithRecipients(input: {
    campaign: {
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
      status: string;
      notes: string;
      ownerId: string;
      department: string;
      templateRound1Json: string;
      templateRound2Json: string;
      createdAt: string;
      updatedAt: string;
    };
    recipients: {
      id: string;
      stt: number;
      fullName: string;
      email: string;
      isValidEmail: boolean;
      department: string;
    }[];
  }): Promise<void> {
    await this.poolManager.withRetry(this.config, async (pool) => {
      await executeMssqlTransaction(pool, async (tx) => {
        const c = input.campaign;
        await tx
          .request()
          .input('id', c.id)
          .input('code', c.code)
          .input('name', c.name)
          .input('academicYearId', c.academicYearId)
          .input('academicYearName', c.academicYearName)
          .input('targetAudience', c.targetAudience)
          .input('year', c.year)
          .input('startDate', c.startDate)
          .input('endDate', c.endDate)
          .input('purpose', c.purpose)
          .input('surveyUrl', c.surveyUrl)
          .input('status', c.status)
          .input('notes', c.notes)
          .input('ownerId', c.ownerId)
          .input('department', c.department)
          .input('tpl1', c.templateRound1Json)
          .input('tpl2', c.templateRound2Json)
          .input('createdAt', c.createdAt)
          .input('updatedAt', c.updatedAt)
          .query(`
            INSERT INTO ${this.tbl('survey_periods')} (
              [id], [code], [name], [academic_year_id], [academic_year_name], [target_audience], [year],
              [start_date], [end_date], [purpose], [survey_url], [status], [notes], [owner_id], [department],
              [collaborator_uids_json], [template_round1_json], [template_round2_json], [created_at], [updated_at]
            ) VALUES (
              @id, @code, @name, @academicYearId, @academicYearName, @targetAudience, @year,
              @startDate, @endDate, @purpose, @surveyUrl, @status, @notes, @ownerId, @department,
              N'[]', @tpl1, @tpl2, @createdAt, @updatedAt
            )
          `);

        for (const r of input.recipients) {
          await tx
            .request()
            .input('id', r.id)
            .input('campaignId', c.id)
            .input('ownerId', c.ownerId)
            .input('stt', r.stt)
            .input('fullName', r.fullName)
            .input('email', r.email)
            .input('isValidEmail', r.isValidEmail ? 1 : 0)
            .input('department', r.department)
            .input('nowIso', c.updatedAt)
            .query(`
              INSERT INTO ${this.tbl('recipients')} (
                [id], [campaign_id], [owner_id], [stt], [full_name], [email], [is_valid_email],
                [department], [group_name], [notes], [created_at], [updated_at]
              ) VALUES (
                @id, @campaignId, @ownerId, @stt, @fullName, @email, @isValidEmail,
                @department, N'', N'', @nowIso, @nowIso
              )
            `);
        }
      });
    });
  }

  public async updateRecipientStatus(input: {
    id: string;
    sendStatus1: string;
    responseStatus: string;
    updatedAt: string;
  }): Promise<number> {
    return this.poolManager.withRetry(this.config, async (pool) => {
      const res = await pool
        .request()
        .input('id', input.id)
        .input('sendStatus1', input.sendStatus1)
        .input('responseStatus', input.responseStatus)
        .input('updatedAt', input.updatedAt)
        .query(`
          UPDATE ${this.tbl('recipients')}
          SET [send_status_1] = @sendStatus1,
              [response_status] = @responseStatus,
              [updated_at] = @updatedAt
          WHERE [id] = @id
        `);
      return res.rowsAffected?.[0] ?? 0;
    });
  }

  public async deleteCampaign(campaignId: string): Promise<number> {
    return this.poolManager.withRetry(this.config, async (pool) => {
      const res = await pool
        .request()
        .input('id', campaignId)
        .query(`DELETE FROM ${this.tbl('survey_periods')} WHERE [id] = @id`);
      return res.rowsAffected?.[0] ?? 0;
    });
  }

  public async exportBackupTables(): Promise<Record<string, Record<string, unknown>[]>> {
    const tableNames = [
      'academic_years',
      'survey_periods',
      'recipients',
      'send_logs',
      'reconciliations',
      'tracking_events',
      'system_settings',
      'dispatch_jobs',
      'dispatch_queue_items',
      'dispatch_logs',
      'account_daily_usage',
      'account_metadata_history',
    ] as const;

    return this.poolManager.withRetry(this.config, async (pool) => {
      const out: Record<string, Record<string, unknown>[]> = {};
      for (const name of tableNames) {
        const res = await pool.request().query(`SELECT * FROM ${this.tbl(name)}`);
        out[name] = res.recordset;
      }
      return out;
    });
  }

  public async restoreBackupTables(
    data: Record<string, Record<string, unknown>[] | undefined>
  ): Promise<Record<string, number>> {
    // Delete children before parents (FK-safe), then insert parents before children inside a single Transaction
    const deleteOrder = [
      'dispatch_logs',
      'dispatch_queue_items',
      'dispatch_jobs',
      'tracking_events',
      'reconciliations',
      'send_logs',
      'recipients',
      'survey_periods',
      'academic_years',
      'system_settings',
      'account_daily_usage',
      'account_metadata_history',
    ] as const;

    const insertOrder = [
      'academic_years',
      'survey_periods',
      'recipients',
      'send_logs',
      'reconciliations',
      'tracking_events',
      'system_settings',
      'dispatch_jobs',
      'dispatch_queue_items',
      'dispatch_logs',
      'account_daily_usage',
      'account_metadata_history',
    ] as const;

    return this.poolManager.withRetry(this.config, async (pool) => {
      return executeMssqlTransaction(pool, async (tx) => {
        const safeSchema = sanitizeMssqlIdentifier(this.config.dbSchema || 'dbo', 'dbo');

        for (const t of deleteOrder) {
          if (!Object.prototype.hasOwnProperty.call(data, t) || data[t] === undefined) {
            continue;
          }
          await tx.request().query(`DELETE FROM ${this.tbl(t)}`);
        }

        const counts: Record<string, number> = {};
        for (const t of insertOrder) {
          if (!Object.prototype.hasOwnProperty.call(data, t) || data[t] === undefined) {
            continue;
          }
          const rows = data[t];
          if (!rows || rows.length === 0) {
            counts[t] = 0;
            continue;
          }
          const colRes = await tx
            .request()
            .input('schemaName', safeSchema)
            .input('tableName', t)
            .query<{ COLUMN_NAME: string }>(
              `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @schemaName AND TABLE_NAME = @tableName`
            );
          const validCols = colRes.recordset.map((c) => String(c.COLUMN_NAME));
          const cols = Object.keys(rows[0]).filter((c) => validCols.includes(c));
          if (cols.length === 0) {
            counts[t] = 0;
            continue;
          }

          const colSql = cols.map((c) => quoteMssqlIdent(c, c)).join(', ');
          const paramSql = cols.map((_, idx) => `@p${idx}`).join(', ');
          const insertSql = `INSERT INTO ${this.tbl(t)} (${colSql}) VALUES (${paramSql})`;

          for (const r of rows) {
            const req = tx.request();
            cols.forEach((c, idx) => {
              req.input(`p${idx}`, r[c] ?? null);
            });
            await req.query(insertSql);
          }
          counts[t] = rows.length;
        }
        return counts;
      });
    });
  }
}
