import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

process.env.DISABLE_AUTO_LISTEN = 'true';

async function startTestServer() {
  const { createConfiguredServer } = await import('../../server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-onprem-e2e-'));
  const dbPath = path.join(dir, 'onprem.db');
  const srv = createConfiguredServer({
    dbPath,
    enableEmbeddedWorker: false,
    seedSampleQaData: true,
  });
  const httpServer = await new Promise<import('http').Server>((resolve) => {
    const s = srv.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (httpServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const req = async (
    route: string,
    opts: { method?: string; token?: string; body?: unknown } = {}
  ) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const resp = await fetch(`${baseUrl}${route}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  };

  const cleanup = async () => {
    srv.shutdown();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { baseUrl, srv, req, cleanup };
}

test('first-run admin bootstrap creates initial admin and locks endpoint afterwards (409)', async () => {
  const ctx = await startTestServer();
  try {
    const st1 = await ctx.req('/api/auth/bootstrap-status');
    assert.equal(st1.status, 200);
    assert.equal(st1.data.needsBootstrap, true);

    // Login before bootstrap returns 412
    const preLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'Password123' },
    });
    assert.equal(preLogin.status, 412);

    // Create first admin
    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'admin.qa',
        fullName: 'Quản trị viên ĐBCL',
        email: 'admin.qa@university.edu.vn',
        department: 'Phòng ĐBCL',
        password: 'StrongPassword#2026',
      },
    });
    assert.equal(boot.status, 200);
    assert.ok(boot.data.token);
    assert.equal(boot.data.user.role, 'admin');

    // Second bootstrap attempt is blocked with 409
    const boot2 = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'attacker',
        fullName: 'Attacker',
        email: 'att@university.edu.vn',
        department: 'Fake',
        password: 'StrongPassword#2026',
      },
    });
    assert.equal(boot2.status, 409);

    const st2 = await ctx.req('/api/auth/bootstrap-status');
    assert.equal(st2.data.needsBootstrap, false);
  } finally {
    await ctx.cleanup();
  }
});

test('auth gate, mustChangePassword enforcement, and lock revocation', async () => {
  const ctx = await startTestServer();
  try {
    // Unauthenticated access rejected
    const unauth = await ctx.req('/api/campaigns');
    assert.equal(unauth.status, 401);

    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'admin',
        fullName: 'Admin',
        email: 'admin@university.edu.vn',
        department: 'ĐBCL',
        password: 'AdminPass#2026',
      },
    });
    const adminToken = boot.data.token as string;

    // Create staff user with mustChangePassword = true
    const created = await ctx.req('/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        username: 'staff.a',
        fullName: 'Chuyên viên A',
        email: 'staff.a@university.edu.vn',
        department: 'Khoa CNTT',
        roleId: 'role_staff',
        dataScope: 'own',
        password: 'TempPass#2026',
        mustChangePassword: true,
      },
    });
    assert.equal(created.status, 200);
    const staffUid = created.data.user.uid as string;

    // Wrong password rejected
    const badLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'staff.a', password: 'WrongPassword!' },
    });
    assert.equal(badLogin.status, 401);

    // Valid login succeeds with mustChangePassword = true
    const staffLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'staff.a', password: 'TempPass#2026' },
    });
    assert.equal(staffLogin.status, 200);
    const staffToken = staffLogin.data.token as string;

    // Blocked from business routes until password is changed
    const blockedCampaigns = await ctx.req('/api/campaigns', { token: staffToken });
    assert.equal(blockedCampaigns.status, 403);
    assert.equal(blockedCampaigns.data.code, 'MUST_CHANGE_PASSWORD');

    // Change password succeeds and lifts gate
    const changed = await ctx.req('/api/auth/change-password', {
      method: 'POST',
      token: staffToken,
      body: {
        currentPassword: 'TempPass#2026',
        newPassword: 'NewStaffPass#2026',
      },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.user.mustChangePassword, false);

    const allowedCampaigns = await ctx.req('/api/campaigns', { token: staffToken });
    assert.equal(allowedCampaigns.status, 200);

    // Lock user -> session immediately revoked
    const lockRes = await ctx.req(`/api/admin/users/${staffUid}/toggle-lock`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(lockRes.status, 200);
    assert.equal(lockRes.data.user.status, 'locked');

    const afterLock = await ctx.req('/api/campaigns', { token: staffToken });
    assert.equal(afterLock.status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('RBAC permission checks (403) and dataScope filtering (own vs department vs all)', async () => {
  const ctx = await startTestServer();
  try {
    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'admin',
        fullName: 'Admin',
        email: 'admin@university.edu.vn',
        department: 'ĐBCL',
        password: 'AdminPass#2026',
      },
    });
    const adminToken = boot.data.token as string;

    // Create two campaigns in different departments
    const cIt = await ctx.req('/api/campaigns', {
      method: 'POST',
      token: adminToken,
      body: {
        id: 'camp_it_1',
        code: 'KS-IT-01',
        name: 'Khảo sát CNTT',
        academicYearId: 'ay_2026_2027',
        academicYearName: '2026–2027',
        targetAudience: 'Sinh viên',
        year: 2026,
        startDate: '2026-10-01',
        endDate: '2026-10-30',
        purpose: 'ĐBCL',
        surveyUrl: 'https://survey.edu.vn/it',
        status: 'active',
        notes: '',
        department: 'Khoa CNTT',
        templateRound1: { senderName: 'ĐBCL', senderEmail: 'qa@edu.vn', subject: 'S', htmlBody: '<p>B</p>', signatureHtml: '' },
        templateRound2: { senderName: 'ĐBCL', senderEmail: 'qa@edu.vn', subject: 'S2', htmlBody: '<p>B2</p>', signatureHtml: '' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(cIt.status, 200);

    const cEcon = await ctx.req('/api/campaigns', {
      method: 'POST',
      token: adminToken,
      body: {
        id: 'camp_econ_1',
        code: 'KS-ECON-01',
        name: 'Khảo sát Kinh tế',
        academicYearId: 'ay_2026_2027',
        academicYearName: '2026–2027',
        targetAudience: 'Sinh viên',
        year: 2026,
        startDate: '2026-10-01',
        endDate: '2026-10-30',
        purpose: 'ĐBCL',
        surveyUrl: 'https://survey.edu.vn/econ',
        status: 'active',
        notes: '',
        department: 'Khoa Kinh tế',
        templateRound1: { senderName: 'ĐBCL', senderEmail: 'qa@edu.vn', subject: 'S', htmlBody: '<p>B</p>', signatureHtml: '' },
        templateRound2: { senderName: 'ĐBCL', senderEmail: 'qa@edu.vn', subject: 'S2', htmlBody: '<p>B2</p>', signatureHtml: '' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(cEcon.status, 200);

    // Create manager scoped to Khoa CNTT
    await ctx.req('/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        username: 'mgr.cntt',
        fullName: 'Quản lý CNTT',
        email: 'mgr.cntt@university.edu.vn',
        department: 'Khoa CNTT',
        roleId: 'role_manager',
        dataScope: 'department',
        password: 'MgrPass#2026',
        mustChangePassword: false,
      },
    });

    // Create staff scoped to own with assigned camp_econ_1
    await ctx.req('/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        username: 'staff.econ',
        fullName: 'Chuyên viên Kinh tế',
        email: 'staff.econ@university.edu.vn',
        department: 'Khoa Kinh tế',
        roleId: 'role_staff',
        dataScope: 'own',
        assignedCampaignIds: ['camp_econ_1'],
        password: 'StaffPass#2026',
        mustChangePassword: false,
      },
    });

    const mgrLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'mgr.cntt', password: 'MgrPass#2026' },
    });
    const mgrToken = mgrLogin.data.token as string;

    const mgrCamps = await ctx.req('/api/campaigns', { token: mgrToken });
    const mgrIds = (mgrCamps.data.campaigns as { id: string }[]).map((c) => c.id);
    assert.ok(mgrIds.includes('camp_it_1'));
    assert.ok(!mgrIds.includes('camp_econ_1'));

    // Manager lacks admin:server_db -> 403
    const mgrForbidden = await ctx.req('/api/admin/server-db/config', { token: mgrToken });
    assert.equal(mgrForbidden.status, 403);

    const staffLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'staff.econ', password: 'StaffPass#2026' },
    });
    const staffToken = staffLogin.data.token as string;

    const staffCamps = await ctx.req('/api/campaigns', { token: staffToken });
    const staffIds = (staffCamps.data.campaigns as { id: string }[]).map((c) => c.id);
    assert.deepEqual(staffIds, ['camp_econ_1']);

    // Staff cannot access camp_it_1 subcollections -> 403
    const staffSubForbidden = await ctx.req('/api/campaigns/camp_it_1/subcollections', {
      token: staffToken,
    });
    assert.equal(staffSubForbidden.status, 403);
  } finally {
    await ctx.cleanup();
  }
});

test('server-db config test, automatic rollback on unreachable DB, and backup/restore round-trip', async () => {
  const ctx = await startTestServer();
  try {
    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'admin',
        fullName: 'Admin',
        email: 'admin@university.edu.vn',
        department: 'ĐBCL',
        password: 'AdminPass#2026',
      },
    });
    const adminToken = boot.data.token as string;

    // Test active SQLite connection succeeds
    const testOk = await ctx.req('/api/admin/server-db/test', {
      method: 'POST',
      token: adminToken,
      body: { dbType: 'sqlite', sqlitePath: ':memory:' },
    });
    assert.equal(testOk.status, 200);
    assert.equal(testOk.data.ok, true);

    // Attempt to save unreachable PostgreSQL config -> returns 400 and rolls back to sqlite
    const badSave = await ctx.req('/api/admin/server-db/config', {
      method: 'POST',
      token: adminToken,
      body: {
        serverName: 'Broken Server',
        serverHost: '0.0.0.0',
        publicDomain: 'https://khaosat.edu.vn',
        port: 3000,
        apiBaseUrl: '/api',
        corsOrigins: '',
        timezone: 'Asia/Ho_Chi_Minh',
        dbType: 'postgresql',
        sqlitePath: '.data/app.db',
        dbHost: '127.0.0.1',
        dbPort: 59999, // unreachable port
        dbName: 'qa_db',
        dbUser: 'qa',
        dbPassword: 'secret',
        dbSchema: 'public',
        dbSsl: false,
      },
    });
    assert.equal(badSave.status, 400);
    assert.equal(badSave.data.rolledBack, true);

    const cfgAfter = await ctx.req('/api/admin/server-db/config', { token: adminToken });
    assert.equal(cfgAfter.data.config.dbType, 'sqlite');

    // Create server backup -> validate -> restore with confirmOverwrite
    const createdBk = await ctx.req('/api/admin/backups/create', {
      method: 'POST',
      token: adminToken,
      body: { notes: 'Automated test backup' },
    });
    assert.equal(createdBk.status, 200);
    const fileName = createdBk.data.backup.fileName as string;

    const valRes = await ctx.req('/api/admin/backups/validate', {
      method: 'POST',
      token: adminToken,
      body: { fileName },
    });
    assert.equal(valRes.status, 200);
    assert.equal(valRes.data.valid, true);

    // Path traversal attempt blocked
    const travRes = await ctx.req('/api/admin/backups/..%2F..%2Fpackage.json/download', {
      token: adminToken,
    });
    assert.equal(travRes.status, 400);

    // Delete a campaign, then restore backup -> campaign returns
    const campsBefore = await ctx.req('/api/campaigns', { token: adminToken });
    const countBefore = (campsBefore.data.campaigns as unknown[]).length;
    assert.ok(countBefore > 0);
    const firstId = (campsBefore.data.campaigns as { id: string }[])[0].id;
    await ctx.req(`/api/campaigns/${firstId}`, { method: 'DELETE', token: adminToken });

    const campsMid = await ctx.req('/api/campaigns', { token: adminToken });
    assert.equal((campsMid.data.campaigns as unknown[]).length, countBefore - 1);

    const restoreRes = await ctx.req('/api/admin/backups/restore', {
      method: 'POST',
      token: adminToken,
      body: { fileName, confirmOverwrite: true },
    });
    assert.equal(restoreRes.status, 200);

    const campsRestored = await ctx.req('/api/campaigns', { token: adminToken });
    assert.equal((campsRestored.data.campaigns as unknown[]).length, countBefore);
  } finally {
    await ctx.cleanup();
  }
});

test('health telemetry, last-active-admin protection, payload validation, and login rate limiting', async () => {
  const ctx = await startTestServer();
  try {
    const health = await ctx.req('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.activeRuntimeDb, 'sqlite');
    assert.equal(health.data.configuredDbType, 'sqlite');

    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'sole.admin',
        fullName: 'Sole Admin',
        email: 'sole.admin@university.edu.vn',
        department: 'ĐBCL',
        password: 'AdminPass#2026',
      },
    });
    assert.equal(boot.status, 200);
    const admin1Token = boot.data.token as string;
    const admin1Uid = boot.data.user.uid as string;

    // Create a second admin to test protecting the last active admin via another admin
    const secondAdmin = await ctx.req('/api/admin/users', {
      method: 'POST',
      token: admin1Token,
      body: {
        username: 'second.admin',
        fullName: 'Second Admin',
        email: 'second.admin@university.edu.vn',
        department: 'ĐBCL',
        roleId: 'role_admin',
        dataScope: 'all',
        password: 'SecondAdmin#2026',
        mustChangePassword: false,
      },
    });
    assert.equal(secondAdmin.status, 200);
    const admin2Uid = secondAdmin.data.user.uid as string;
    const admin2Login = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'second.admin', password: 'SecondAdmin#2026' },
    });
    const admin2Token = admin2Login.data.token as string;

    // Lock second.admin first (2 -> 1 active admin remains)
    const lockSecond = await ctx.req(`/api/admin/users/${admin2Uid}/toggle-lock`, {
      method: 'POST',
      token: admin1Token,
    });
    assert.equal(lockSecond.status, 200);

    // Unlock second.admin and acquire a fresh session (locking revoked prior session)
    await ctx.req(`/api/admin/users/${admin2Uid}/toggle-lock`, {
      method: 'POST',
      token: admin1Token,
    });
    const admin2Relogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'second.admin', password: 'SecondAdmin#2026' },
    });
    assert.equal(admin2Relogin.status, 200);
    const activeAdmin2Token = admin2Relogin.data.token as string;
    const demoteAdmin1 = await ctx.req(`/api/admin/users/${admin1Uid}`, {
      method: 'PUT',
      token: activeAdmin2Token,
      body: { roleId: 'role_staff' },
    });
    assert.equal(demoteAdmin1.status, 200);

    // Now admin2 is the last active admin; even if another user had admin:users permission, locking or demoting admin2 is blocked
    const staffAdminManager = await ctx.req('/api/admin/users', {
      method: 'POST',
      token: activeAdmin2Token,
      body: {
        username: 'user.mgr',
        fullName: 'User Manager',
        email: 'user.mgr@university.edu.vn',
        department: 'ĐBCL',
        roleId: 'role_staff',
        customPermissions: ['admin:users'],
        dataScope: 'all',
        password: 'UserMgrPass#2026',
        mustChangePassword: false,
      },
    });
    assert.equal(staffAdminManager.status, 200);
    const mgrLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'user.mgr', password: 'UserMgrPass#2026' },
    });
    const mgrToken = mgrLogin.data.token as string;

    const lockLastAdmin = await ctx.req(`/api/admin/users/${admin2Uid}/toggle-lock`, {
      method: 'POST',
      token: mgrToken,
    });
    assert.equal(lockLastAdmin.status, 400);

    const demoteLastAdmin = await ctx.req(`/api/admin/users/${admin2Uid}`, {
      method: 'PUT',
      token: mgrToken,
      body: { roleId: 'role_staff' },
    });
    assert.equal(demoteLastAdmin.status, 400);

    // Zod validation rejects malformed academic year payload
    const badYear = await ctx.req('/api/academic-years', {
      method: 'POST',
      token: activeAdmin2Token,
      body: { id: 'ay-bad', code: '', name: '' },
    });
    assert.equal(badYear.status, 400);

    // Brute-force login protection triggers 429 after 10 failures
    for (let i = 0; i < 10; i++) {
      const fail = await ctx.req('/api/auth/login', {
        method: 'POST',
        body: { username: 'second.admin', password: `WrongPass#${i}` },
      });
      assert.equal(fail.status, 401);
    }
    const blocked = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'second.admin', password: 'SecondAdmin#2026' },
    });
    assert.equal(blocked.status, 429);
  } finally {
    await ctx.cleanup();
  }
});

