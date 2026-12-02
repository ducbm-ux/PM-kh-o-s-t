import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Globe,
  Play,
  RefreshCw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Table2,
  Unplug,
  XCircle,
} from 'lucide-react';
import { ApiError, apiClient } from '../../../lib/apiClient';
import type {
  DatabaseAuthMethod,
  DatabaseEngineType,
  DbConnectionTestResult,
  DbDiagnosticCheckItem,
  ServerDatabaseConfigPublic,
} from '../../../types/survey';

interface ServerDatabaseConfigViewProps {
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const ENGINE_LABELS: Record<DatabaseEngineType, string> = {
  sqlite: 'SQLite nội bộ (Mặc định)',
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  mssql: 'Microsoft SQL Server',
};

export function ServerDatabaseConfigView({ onNotify }: ServerDatabaseConfigViewProps) {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<ServerDatabaseConfigPublic | null>(null);
  const [migrations, setMigrations] = useState<
    { version: string; name: string; applied_at: string }[]
  >([]);
  const [tables, setTables] = useState<string[]>([]);

  // Form fields
  const [serverName, setServerName] = useState('');
  const [serverHost, setServerHost] = useState('0.0.0.0');
  const [publicDomain, setPublicDomain] = useState('');
  const [port, setPort] = useState(3000);
  const [apiBaseUrl, setApiBaseUrl] = useState('/api');
  const [corsOrigins, setCorsOrigins] = useState('');
  const [timezone, setTimezone] = useState('Asia/Ho_Chi_Minh');

  const [dbType, setDbType] = useState<DatabaseEngineType>('sqlite');
  const [sqlitePath, setSqlitePath] = useState('.data/app.db');
  const [dbHost, setDbHost] = useState('127.0.0.1');
  const [dbPort, setDbPort] = useState(5432);
  const [dbInstance, setDbInstance] = useState('');
  const [dbName, setDbName] = useState('qa_email_survey');
  const [dbAuthType, setDbAuthType] = useState<DatabaseAuthMethod>('sql');
  const [dbUser, setDbUser] = useState('');
  const [dbPassword, setDbPassword] = useState('');
  const [dbSchema, setDbSchema] = useState('public');
  const [dbSsl, setDbSsl] = useState(false);
  const [dbTrustServerCertificate, setDbTrustServerCertificate] = useState(false);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
    serverVersion?: string;
    errorCode?: string;
    checks?: DbDiagnosticCheckItem[];
  } | null>(null);

  const applyConfigToForm = (cfg: ServerDatabaseConfigPublic) => {
    setConfig(cfg);
    setServerName(cfg.serverName);
    setServerHost(cfg.serverHost);
    setPublicDomain(cfg.publicDomain);
    setPort(cfg.port);
    setApiBaseUrl(cfg.apiBaseUrl);
    setCorsOrigins(cfg.corsOrigins);
    setTimezone(cfg.timezone);
    setDbType(cfg.dbType);
    setSqlitePath(cfg.sqlitePath);
    setDbHost(cfg.dbHost);
    setDbPort(cfg.dbPort);
    setDbInstance(cfg.dbInstance || '');
    setDbName(cfg.dbName);
    setDbAuthType(cfg.dbAuthType === 'windows' ? 'windows' : 'sql');
    setDbUser(cfg.dbUser);
    setDbPassword('');
    setDbSchema(cfg.dbSchema || (cfg.dbType === 'mssql' ? 'dbo' : 'public'));
    setDbSsl(cfg.dbSsl);
    setDbTrustServerCertificate(Boolean(cfg.dbTrustServerCertificate));
  };

  const loadConfig = async () => {
    setLoading(true);
    try {
      const res = await apiClient.getServerDbConfig();
      applyConfigToForm(res.config);
      setMigrations(res.migrations);
      setTables(res.tables);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không tải được cấu hình Server & Database.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadConfig();
  }, []);

  const handleEngineChange = (nextType: DatabaseEngineType) => {
    setDbType(nextType);
    setTestOutcome(null);
    if (nextType === 'postgresql') {
      if (dbPort === 3306 || dbPort === 1433) setDbPort(5432);
      if (!dbSchema || dbSchema === 'dbo') setDbSchema('public');
    } else if (nextType === 'mysql' || nextType === 'mariadb') {
      if (dbPort === 5432 || dbPort === 1433) setDbPort(3306);
      if (dbSchema === 'dbo') setDbSchema('public');
    } else if (nextType === 'mssql') {
      if (dbPort === 5432 || dbPort === 3306) setDbPort(1433);
      if (!dbSchema || dbSchema === 'public') setDbSchema('dbo');
    }
  };

  const extractTestPayload = (err: unknown): DbConnectionTestResult | null => {
    if (err instanceof ApiError && err.details && typeof err.details === 'object') {
      return err.details as DbConnectionTestResult;
    }
    return null;
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestOutcome(null);
    try {
      const res = await apiClient.testServerDbConnection({
        dbType,
        sqlitePath: sqlitePath.trim(),
        dbHost: dbHost.trim(),
        dbPort: Number(dbPort),
        dbInstance: dbInstance.trim(),
        dbName: dbName.trim(),
        dbAuthType,
        dbUser: dbUser.trim(),
        dbPassword: dbPassword || undefined,
        dbSchema: dbSchema.trim(),
        dbSsl,
        dbTrustServerCertificate,
      });
      setTestOutcome({
        ok: res.ok,
        message: res.message,
        latencyMs: res.latencyMs,
        serverVersion: res.serverVersion,
        errorCode: res.errorCode,
        checks: res.checks,
      });
      if (res.tables && res.tables.length > 0) setTables(res.tables);
      if (res.appliedMigrations && res.appliedMigrations.length > 0) {
        setMigrations(res.appliedMigrations);
      }
      onNotify('success', res.message);
    } catch (err) {
      const details = extractTestPayload(err);
      const msg =
        details?.message || (err instanceof Error ? err.message : 'Kiểm tra kết nối thất bại.');
      setTestOutcome({
        ok: false,
        message: msg,
        latencyMs: details?.latencyMs,
        serverVersion: details?.serverVersion,
        errorCode: details?.errorCode,
        checks: details?.checks,
      });
      onNotify('error', msg);
    } finally {
      setTesting(false);
    }
  };

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await apiClient.saveServerDbConfig({
        serverName: serverName.trim(),
        serverHost: serverHost.trim(),
        publicDomain: publicDomain.trim(),
        port: Number(port),
        apiBaseUrl: apiBaseUrl.trim(),
        corsOrigins: corsOrigins.trim(),
        timezone: timezone.trim(),
        dbType,
        sqlitePath: sqlitePath.trim(),
        dbHost: dbHost.trim(),
        dbPort: Number(dbPort),
        dbInstance: dbInstance.trim(),
        dbName: dbName.trim(),
        dbAuthType,
        dbUser: dbUser.trim(),
        dbPassword: dbPassword || undefined,
        dbSchema: dbSchema.trim() || (dbType === 'mssql' ? 'dbo' : 'public'),
        dbSsl,
        dbTrustServerCertificate,
      });
      applyConfigToForm(res.config);
      setTestOutcome({
        ok: true,
        message: res.message,
        latencyMs: res.testResult?.latencyMs,
        serverVersion: res.testResult?.serverVersion,
        checks: res.testResult?.checks,
      });
      if (res.testResult?.tables) setTables(res.testResult.tables);
      if (res.testResult?.appliedMigrations) setMigrations(res.testResult.appliedMigrations);
      onNotify('success', res.message);
    } catch (err) {
      const details = extractTestPayload(err);
      const msg =
        err instanceof Error
          ? err.message
          : 'Không thể lưu cấu hình Server & Database (đã rollback cấu hình cũ).';
      setTestOutcome({
        ok: false,
        message: msg,
        latencyMs: details?.latencyMs,
        serverVersion: details?.serverVersion,
        errorCode: details?.errorCode,
        checks: details?.checks,
      });
      onNotify('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleInitDatabase = async () => {
    setInitializing(true);
    try {
      const res = await apiClient.initServerDatabase({
        dbType,
        sqlitePath: sqlitePath.trim(),
        dbHost: dbHost.trim(),
        dbPort: Number(dbPort),
        dbInstance: dbInstance.trim(),
        dbName: dbName.trim(),
        dbAuthType,
        dbUser: dbUser.trim(),
        dbPassword: dbPassword || undefined,
        dbSchema: dbSchema.trim() || (dbType === 'mssql' ? 'dbo' : 'public'),
        dbSsl,
        dbTrustServerCertificate,
      });
      setMigrations(res.migrations);
      setTables(res.tables);
      onNotify('success', res.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Khởi tạo cơ sở dữ liệu thất bại.');
    } finally {
      setInitializing(false);
    }
  };

  const handleDisconnectDb = async () => {
    setDisconnecting(true);
    try {
      const res = await apiClient.disconnectServerDb();
      applyConfigToForm(res.config);
      setMigrations(res.migrations);
      setTables(res.tables);
      setTestOutcome({ ok: true, message: res.message });
      onNotify('info', res.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể ngắt kết nối CSDL.');
    } finally {
      setDisconnecting(false);
    }
  };

  if (loading && !config) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
        Đang tải cấu hình Server & Cơ sở dữ liệu...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold text-[#1E293B]">
              Cấu hình Server, Tên miền & Cơ sở dữ liệu nội bộ
            </h2>
            {config && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-semibold text-[#0F172A]">
                Đang dùng: {ENGINE_LABELS[config.dbType] || config.dbType}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Hỗ trợ PostgreSQL, MySQL, MariaDB, Microsoft SQL Server và SQLite nội bộ. Hệ thống sử dụng duy nhất một CSDL chính thức trên mỗi lần triển khai, tự kiểm tra trước khi lưu và hoàn tác (rollback) nếu lỗi.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {config && config.dbType !== 'sqlite' && (
            <button
              type="button"
              disabled={disconnecting}
              onClick={() => void handleDisconnectDb()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-md hover:bg-amber-100 disabled:opacity-60"
            >
              <Unplug className="w-3.5 h-3.5" />
              {disconnecting ? 'Đang ngắt...' : 'Ngắt kết nối CSDL ngoài'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadConfig()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Tải lại
          </button>
        </div>
      </div>

      <form onSubmit={handleSaveConfig} className="space-y-6">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Server Configuration */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
              <Server className="w-4 h-4 text-[#2563EB]" />
              <h3 className="text-sm font-semibold text-[#1E293B]">Thông số Máy chủ & Tên miền</h3>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Tên máy chủ / Hệ thống
              </label>
              <input
                type="text"
                required
                value={serverName}
                onChange={(e) => setServerName(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Server Bind Host / IP
                </label>
                <input
                  type="text"
                  required
                  value={serverHost}
                  onChange={(e) => setServerHost(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Port lắng nghe</label>
                <input
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Tên miền / Public Base URL (dùng cho Tracking Pixel & OAuth Redirect)
              </label>
              <div className="relative">
                <Globe className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  value={publicDomain}
                  onChange={(e) => setPublicDomain(e.target.value)}
                  placeholder="https://khaosat.university.edu.vn"
                  className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">API Base URL</label>
                <input
                  type="text"
                  required
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Múi giờ chuẩn (Quota reset)
                </label>
                <input
                  type="text"
                  required
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                CORS Allowed Origins (phân tách bằng dấu phẩy)
              </label>
              <input
                type="text"
                value={corsOrigins}
                onChange={(e) => setCorsOrigins(e.target.value)}
                placeholder="https://khaosat.university.edu.vn, http://localhost:3000"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
              />
            </div>
          </div>

          {/* Database Configuration */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
              <Database className="w-4 h-4 text-[#0D9488]" />
              <h3 className="text-sm font-semibold text-[#1E293B]">Kết nối Cơ sở dữ liệu</h3>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Hệ quản trị cơ sở dữ liệu
              </label>
              <select
                value={dbType}
                onChange={(e) => handleEngineChange(e.target.value as DatabaseEngineType)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white font-medium"
              >
                <option value="sqlite">SQLite nội bộ (Mặc định, không cần cài server ngoài)</option>
                <option value="postgresql">PostgreSQL (Khuyến nghị triển khai quy mô trường)</option>
                <option value="mysql">MySQL</option>
                <option value="mariadb">MariaDB</option>
                <option value="mssql">Microsoft SQL Server (SQL Server 2016+ / Windows / Linux)</option>
              </select>
            </div>

            {dbType === 'sqlite' ? (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Đường dẫn tệp CSDL SQLite
                </label>
                <input
                  type="text"
                  value={sqlitePath}
                  onChange={(e) => setSqlitePath(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Tệp được lưu an toàn trên ổ đĩa máy chủ với chế độ WAL và khóa toàn vẹn dữ liệu.
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      {dbType === 'mssql' ? 'Tên máy chủ / IP (Server Host) *' : 'Database Host *'}
                    </label>
                    <input
                      type="text"
                      required
                      value={dbHost}
                      onChange={(e) => setDbHost(e.target.value)}
                      placeholder={dbType === 'mssql' ? 'sql.university.edu.vn hoặc 10.0.0.15' : '127.0.0.1'}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Cổng kết nối *
                    </label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={65535}
                      value={dbPort}
                      onChange={(e) => setDbPort(Number(e.target.value))}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                </div>

                {dbType === 'mssql' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Tên Instance (Named Instance, tùy chọn)
                      </label>
                      <input
                        type="text"
                        value={dbInstance}
                        onChange={(e) => setDbInstance(e.target.value)}
                        placeholder="Ví dụ: SQLEXPRESS hoặc MSSQLSERVER"
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Phương thức xác thực SQL Server
                      </label>
                      <select
                        value={dbAuthType}
                        onChange={(e) => setDbAuthType(e.target.value as DatabaseAuthMethod)}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
                      >
                        <option value="sql">SQL Server Authentication</option>
                        <option value="windows">Windows / Integrated Authentication (NTLM)</option>
                      </select>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Tên Database *
                    </label>
                    <input
                      type="text"
                      required
                      value={dbName}
                      onChange={(e) => setDbName(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Schema {dbType === 'mssql' ? '(Mặc định dbo)' : dbType === 'postgresql' ? '(PostgreSQL)' : '(Tùy chọn)'}
                    </label>
                    <input
                      type="text"
                      value={dbSchema}
                      onChange={(e) => setDbSchema(e.target.value)}
                      placeholder={dbType === 'mssql' ? 'dbo' : 'public'}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      {dbType === 'mssql' && dbAuthType === 'windows'
                        ? 'Tài khoản Windows (DOMAIN\\username) *'
                        : 'Tài khoản đăng nhập DB *'}
                    </label>
                    <input
                      type="text"
                      required
                      value={dbUser}
                      onChange={(e) => setDbUser(e.target.value)}
                      placeholder={
                        dbType === 'mssql'
                          ? dbAuthType === 'windows'
                            ? 'UNIVERSITY\\qa_service'
                            : 'qa_app_user'
                          : 'postgres'
                      }
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Mật khẩu DB{' '}
                      {config?.hasDbPassword && (
                        <span className="text-[#0D9488] font-normal">(Đã lưu mã hóa)</span>
                      )}
                    </label>
                    <input
                      type="password"
                      value={dbPassword}
                      onChange={(e) => setDbPassword(e.target.value)}
                      placeholder={config?.hasDbPassword ? 'Để trống nếu giữ mật khẩu cũ' : ''}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                    />
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={dbSsl}
                      onChange={(e) => setDbSsl(e.target.checked)}
                    />
                    {dbType === 'mssql'
                      ? 'Mã hóa kết nối TLS/SSL (Encrypt)'
                      : 'Bật kết nối mã hóa SSL/TLS tới máy chủ cơ sở dữ liệu'}
                  </label>

                  {dbType === 'mssql' && (
                    <div className="space-y-1.5">
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={dbTrustServerCertificate}
                          onChange={(e) => setDbTrustServerCertificate(e.target.checked)}
                        />
                        Tin cậy chứng chỉ máy chủ tự ký (Trust Server Certificate)
                      </label>
                      <div className="flex items-start gap-1.5 px-2.5 py-2 rounded bg-slate-50 border border-slate-200 text-[11px] text-slate-600">
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                        <span>
                          Chỉ bật <strong>Trust Server Certificate</strong> trong mạng nội bộ dùng chứng chỉ tự ký. Môi trường Production khuyến nghị dùng chứng chỉ hợp lệ và bật Encrypt.
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {testOutcome && (
              <div
                className={`p-3 rounded-md border text-xs space-y-2 ${
                  testOutcome.ok
                    ? 'bg-teal-50 border-teal-200 text-[#0D9488]'
                    : 'bg-red-50 border-red-200 text-[#DC2626]'
                }`}
              >
                <div className="flex items-start gap-2">
                  {testOutcome.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold">{testOutcome.message}</div>
                    <div className="flex flex-wrap gap-3 text-[11px] opacity-90 mt-0.5">
                      {testOutcome.serverVersion && (
                        <span>Phiên bản: {testOutcome.serverVersion}</span>
                      )}
                      {typeof testOutcome.latencyMs === 'number' && (
                        <span>Độ trễ: {testOutcome.latencyMs} ms</span>
                      )}
                      {testOutcome.errorCode && (
                        <span className="font-mono">Mã: {testOutcome.errorCode}</span>
                      )}
                    </div>
                  </div>
                </div>

                {testOutcome.checks && testOutcome.checks.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-2 border-t border-black/10">
                    {testOutcome.checks.map((chk) => (
                      <div
                        key={chk.key}
                        className="flex items-start gap-1.5 bg-white/80 rounded px-2 py-1.5 text-[11px] text-slate-700 border border-black/5"
                      >
                        {chk.ok ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#0D9488] shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-3.5 h-3.5 text-[#DC2626] shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-800">{chk.label}</div>
                          <div className="text-slate-600 break-words">{chk.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testing}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1E293B] bg-slate-100 border border-slate-300 rounded-md hover:bg-slate-200 disabled:opacity-60"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-[#0D9488]" />
                {testing ? 'Đang kiểm tra...' : 'KIỂM TRA KẾT NỐI'}
              </button>

              <button
                type="button"
                onClick={() => void handleInitDatabase()}
                disabled={initializing}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#0D9488] bg-teal-50 border border-teal-200 rounded-md hover:bg-teal-100 disabled:opacity-60"
              >
                <Play className="w-3.5 h-3.5" />
                {initializing ? 'Đang khởi tạo...' : 'KHỞI TẠO CƠ SỞ DỮ LIỆU'}
              </button>

              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-60 ml-auto"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? 'Đang kiểm tra & lưu...' : 'Lưu & Áp dụng cấu hình'}
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Migrations & Tables */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center gap-2 mb-3">
            <Table2 className="w-4 h-4 text-[#2563EB]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Lịch sử Migration đã áp dụng ({migrations.length})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Phiên bản</th>
                  <th className="py-2 px-3">Tên Migration</th>
                  <th className="py-2 px-3">Thời điểm</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {migrations.map((m) => (
                  <tr key={m.version}>
                    <td className="py-2 px-3 font-mono font-semibold text-[#2563EB]">
                      v{m.version}
                    </td>
                    <td className="py-2 px-3 text-slate-700">{m.name}</td>
                    <td className="py-2 px-3 text-slate-500">
                      {new Date(m.applied_at).toLocaleString('vi-VN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center gap-2 mb-3">
            <Database className="w-4 h-4 text-[#0D9488]" />
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Các bảng dữ liệu hiện có ({tables.length})
            </h3>
          </div>
          <div className="flex flex-wrap gap-2">
            {tables.map((t) => (
              <span
                key={t}
                className="px-2.5 py-1 bg-slate-100 border border-slate-200 rounded text-xs font-mono text-slate-700"
              >
                {t}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
