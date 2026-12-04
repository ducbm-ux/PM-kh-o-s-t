import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  getVnDateParts,
  isScheduledBackupDue,
  selectBackupsEligibleForPrune,
} from '../utils/backupPolicy';
import {
  computeBackupDataChecksum,
  resolveSafeBackupDirectory,
  resolveSafeBackupPath,
  runScheduledBackupIfDue,
  validateBackupArchive,
} from './backupManager';
import type { BackupHistoryRecord } from '../types/survey';

process.env.DISABLE_AUTO_LISTEN = 'true';

async function startIsolatedServer() {
  const { createConfiguredServer } = await import('../../server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-backup-e2e-'));
  const dbPath = path.join(dir, 'backup-e2e.db');
  const backupDir = path.join(dir, 'backups');
  const srv = createConfiguredServer({
    dbPath,
    enableEmbeddedWorker: false,
    seedSampleQaData: true,
  });
  // Point backupDir to isolated temp folder so workspace .data/backups is untouched
  srv.internalDb.saveBackupConfig({ backupDir });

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
    const text = await resp.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { rawText: text };
    }
    return { status: resp.status, data, text };
  };

  const cleanup = async () => {
    srv.shutdown();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, backupDir, baseUrl, srv, req, cleanup };
}

test('backupPolicy: isScheduledBackupDue respects daily/weekly/monthly schedule in VN timezone and prevents duplicate runs', () => {
  // 2026-12-06T03:00:00+07:00 is Sunday (weekday 0), 03:00 VN
  const sun0300 = Date.parse('2026-12-06T03:00:00+07:00');
  const parts = getVnDateParts(sun0300);
  assert.equal(parts.dateStr, '2026-12-06');
  assert.equal(parts.timeStr, '03:00');
  assert.equal(parts.weekday, 0);

  // Disabled -> not due
  assert.equal(
    isScheduledBackupDue(
      {
        autoEnabled: false,
        frequency: 'daily',
        scheduleTime: '02:00',
        weeklyDay: 0,
        monthlyDay: 1,
        lastRunStatus: 'idle',
      },
      sun0300
    ).due,
    false
  );

  // Daily 02:00 when current is 03:00 -> due
  const dailyDue = isScheduledBackupDue(
    {
      autoEnabled: true,
      frequency: 'daily',
      scheduleTime: '02:00',
      weeklyDay: 0,
      monthlyDay: 1,
      lastRunStatus: 'idle',
    },
    sun0300
  );
  assert.equal(dailyDue.due, true);
  assert.equal(dailyDue.periodKey, '2026-12-06');

  // Same periodKey already ran -> not due
  assert.equal(
    isScheduledBackupDue(
      {
        autoEnabled: true,
        frequency: 'daily',
        scheduleTime: '02:00',
        weeklyDay: 0,
        monthlyDay: 1,
        lastScheduledKey: '2026-12-06',
        lastRunStatus: 'success',
      },
      sun0300
    ).due,
    false
  );

  // Weekly Sunday (0) due, Monday (1) not due
  assert.equal(
    isScheduledBackupDue(
      {
        autoEnabled: true,
        frequency: 'weekly',
        scheduleTime: '02:30',
        weeklyDay: 0,
        monthlyDay: 1,
        lastRunStatus: 'idle',
      },
      sun0300
    ).due,
    true
  );
  assert.equal(
    isScheduledBackupDue(
      {
        autoEnabled: true,
        frequency: 'weekly',
        scheduleTime: '02:30',
        weeklyDay: 1,
        monthlyDay: 1,
        lastRunStatus: 'idle',
      },
      sun0300
    ).due,
    false
  );

  // Monthly day 6 due, day 15 not due
  assert.equal(
    isScheduledBackupDue(
      {
        autoEnabled: true,
        frequency: 'monthly',
        scheduleTime: '02:30',
        weeklyDay: 0,
        monthlyDay: 6,
        lastRunStatus: 'idle',
      },
      sun0300
    ).due,
    true
  );
});

test('backupPolicy: selectBackupsEligibleForPrune never deletes backups inside maxRetainedBackups or within retentionDays', () => {
  const nowMs = Date.parse('2026-12-10T00:00:00Z');
  const day = 86_400_000;
  const makeRec = (id: string, daysAgo: number, status: 'success' | 'failed' | 'running' = 'success'): BackupHistoryRecord => ({
    id,
    fileName: `${id}.json`,
    fileSize: 100,
    dbType: 'sqlite',
    createdBy: 'admin',
    notes: '',
    status,
    triggerType: 'manual',
    scope: 'all',
    createdAt: new Date(nowMs - daysAgo * day).toISOString(),
  });

  const records: BackupHistoryRecord[] = [
    makeRec('b_new_1', 1),
    makeRec('b_new_2', 5),
    makeRec('b_mid_3', 20), // within 30 days
    makeRec('b_old_4', 45), // older than 30 days, outside top 2
    makeRec('b_old_5', 60), // older than 30 days, outside top 2
    makeRec('b_running', 90, 'running'), // never prune non-success/running
  ];

  // Keep at least 2 AND within 30 days -> only b_old_4 and b_old_5 eligible
  const victims = selectBackupsEligibleForPrune(records, { retentionDays: 30, maxRetainedBackups: 2 }, nowMs);
  assert.deepEqual(
    victims.map((v) => v.id),
    ['b_old_4', 'b_old_5']
  );

  // Keep at least 4 -> b_old_4 is protected as 4th newest, only b_old_5 eligible
  const victims4 = selectBackupsEligibleForPrune(records, { retentionDays: 30, maxRetainedBackups: 4 }, nowMs);
  assert.deepEqual(
    victims4.map((v) => v.id),
    ['b_old_5']
  );
});

test('backupManager: SHA-256 verification catches tampered archive & path guards reject traversal', () => {
  assert.throws(() => resolveSafeBackupDirectory('../outside'));
  assert.throws(() => resolveSafeBackupDirectory('/etc/backups'));
  assert.throws(() => resolveSafeBackupPath('../../secret.json'));

  const data = {
    academicYears: [{ id: 'ny1', name: '2025-2026' }],
    surveyPeriods: [{ id: 'sp1', name: 'HK1' }],
    recipients: [],
  };
  const checksumSha256 = computeBackupDataChecksum(data);

  const validCheck = validateBackupArchive({
    manifest: {
      format: 'qa-email-survey-backup',
      version: 3,
      exportedAt: new Date().toISOString(),
      exportedBy: 'admin',
      dbType: 'sqlite',
      scope: 'business_only',
      checksumSha256,
      notes: '',
      counts: { academicYears: 1, campaigns: 1 },
    },
    data,
  });
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.manifest?.integrityStatus, 'verified');

  // Tamper data without updating hash -> mismatch
  const tamperedCheck = validateBackupArchive({
    manifest: {
      format: 'qa-email-survey-backup',
      version: 3,
      exportedAt: new Date().toISOString(),
      exportedBy: 'admin',
      dbType: 'sqlite',
      scope: 'business_only',
      checksumSha256,
      notes: '',
      counts: { academicYears: 1, campaigns: 1 },
    },
    data: {
      ...data,
      academicYears: [{ id: 'ny1', name: 'TAMPERED' }],
    },
  });
  assert.equal(tamperedCheck.valid, false);
  assert.equal(tamperedCheck.manifest?.integrityStatus, 'mismatch');

  // Legacy archive without checksumSha256 -> valid with legacy_unhashed
  const legacyCheck = validateBackupArchive({
    manifest: {
      format: 'qa-email-survey-backup',
      version: 2,
      exportedAt: new Date().toISOString(),
      exportedBy: 'admin',
      dbType: 'sqlite',
      notes: '',
      counts: { academicYears: 1, campaigns: 1 },
    },
    data,
  });
  assert.equal(legacyCheck.valid, true);
  assert.equal(legacyCheck.manifest?.integrityStatus, 'legacy_unhashed');
});

test('E2E unified backup & restore workflow: RBAC, config, scoped backup, download, safety snapshot restore, prune, and audit logs', async () => {
  const ctx = await startIsolatedServer();
  try {
    // 1. Bootstrap admin & create non-admin staff
    const boot = await ctx.req('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username: 'admin.bk',
        fullName: 'Quản trị Backup',
        email: 'admin.bk@university.edu.vn',
        department: 'ĐBCL',
        password: 'BackupPass#2026',
      },
    });
    assert.equal(boot.status, 200);
    const adminToken = boot.data.token as string;

    const createStaff = await ctx.req('/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        username: 'staff.bk',
        fullName: 'Nhân viên',
        email: 'staff.bk@university.edu.vn',
        department: 'ĐBCL',
        roleId: 'role_staff',
        dataScope: 'own',
        password: 'StaffPass#2026',
        mustChangePassword: false,
      },
    });
    assert.equal(createStaff.status, 200);

    const staffLogin = await ctx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'staff.bk', password: 'StaffPass#2026' },
    });
    assert.equal(staffLogin.status, 200);
    const staffToken = staffLogin.data.token as string;

    // 2. Non-admin gets 403 on all backup/config/restore/prune endpoints
    for (const [method, route, body] of [
      ['GET', '/api/admin/backups', undefined],
      ['GET', '/api/admin/backups/config', undefined],
      ['PUT', '/api/admin/backups/config', { backupDir: ctx.backupDir }],
      ['POST', '/api/admin/backups/create', { notes: 'x' }],
      ['POST', '/api/admin/backups/prune', { confirmPrune: true }],
      ['POST', '/api/admin/backups/restore', { confirmOverwrite: true }],
    ] as const) {
      const r = await ctx.req(route, { method, token: staffToken, body });
      assert.equal(r.status, 403, `Expected 403 for staff on ${method} ${route}`);
    }

    // 3. Admin reads backup dashboard (config + storage + empty history)
    const initialDash = await ctx.req('/api/admin/backups', { token: adminToken });
    assert.equal(initialDash.status, 200);
    assert.equal((initialDash.data.storage as { writable: boolean }).writable, true);
    assert.equal((initialDash.data.storage as { activeDbType: string }).activeDbType, 'sqlite');

    // Reject autoPruneEnabled without confirmAutoPrune
    const badPruneCfg = await ctx.req('/api/admin/backups/config', {
      method: 'PUT',
      token: adminToken,
      body: {
        backupDir: ctx.backupDir,
        autoEnabled: true,
        frequency: 'daily',
        scheduleTime: '02:00',
        weeklyDay: 0,
        monthlyDay: 1,
        scope: 'all',
        retentionDays: 30,
        maxRetainedBackups: 10,
        autoPruneEnabled: true,
      },
    });
    assert.equal(badPruneCfg.status, 400);

    // Reject dangerous system directory
    const badDirCfg = await ctx.req('/api/admin/backups/config', {
      method: 'PUT',
      token: adminToken,
      body: {
        backupDir: '/etc/qa_backups',
        autoEnabled: false,
        frequency: 'daily',
        scheduleTime: '02:00',
        weeklyDay: 0,
        monthlyDay: 1,
        scope: 'all',
        retentionDays: 30,
        maxRetainedBackups: 10,
        autoPruneEnabled: false,
      },
    });
    assert.equal(badDirCfg.status, 400);

    // Valid config save
    const goodCfg = await ctx.req('/api/admin/backups/config', {
      method: 'PUT',
      token: adminToken,
      body: {
        backupDir: ctx.backupDir,
        autoEnabled: true,
        frequency: 'daily',
        scheduleTime: '01:00',
        weeklyDay: 0,
        monthlyDay: 1,
        scope: 'business_only',
        retentionDays: 30,
        maxRetainedBackups: 5,
        autoPruneEnabled: true,
        confirmAutoPrune: true,
      },
    });
    assert.equal(goodCfg.status, 200);
    assert.equal((goodCfg.data.config as { autoEnabled: boolean }).autoEnabled, true);

    // 4. Create manual backup (scope: all) before adding an extra academic year
    const createdBk = await ctx.req('/api/admin/backups/create', {
      method: 'POST',
      token: adminToken,
      body: { notes: 'Snapshot trước khi thêm năm học mới', scope: 'all' },
    });
    assert.equal(createdBk.status, 200);
    const bkFile = (createdBk.data.backup as BackupHistoryRecord).fileName;
    assert.ok(bkFile.endsWith('.json'));
    assert.equal((createdBk.data.backup as BackupHistoryRecord).status, 'success');
    assert.ok((createdBk.data.backup as BackupHistoryRecord).checksumSha256);

    // Download backup file
    const dl = await ctx.req(`/api/admin/backups/${encodeURIComponent(bkFile)}/download`, {
      token: adminToken,
    });
    assert.equal(dl.status, 200);
    assert.equal(
      ((dl.data.manifest as { checksumSha256?: string }).checksumSha256 || '').length,
      64
    );

    // Add a new academic year AFTER backup
    const addYear = await ctx.req('/api/academic-years', {
      method: 'POST',
      token: adminToken,
      body: {
        id: 'ny_temp_restore_test',
        code: 'NH-TEMP-9999',
        name: 'Năm học tạm trước khi restore',
        startDate: '2029-09-01',
        endDate: '2030-06-30',
        status: 'active',
        isDefault: false,
        notes: '',
        ownerId: 'u',
        department: 'ĐBCL',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(addYear.status, 200);

    // Validate before restore
    const val = await ctx.req('/api/admin/backups/validate', {
      method: 'POST',
      token: adminToken,
      body: { fileName: bkFile },
    });
    assert.equal(val.status, 200);
    assert.equal(val.data.valid, true);
    assert.equal((val.data.manifest as { integrityStatus: string }).integrityStatus, 'verified');

    // Restore requires confirmOverwrite: true
    const noConfirm = await ctx.req('/api/admin/backups/restore', {
      method: 'POST',
      token: adminToken,
      body: { fileName: bkFile, confirmOverwrite: false },
    });
    assert.equal(noConfirm.status, 400);

    // Execute restore -> creates automatic pre_restore safety snapshot + reverts NH-TEMP-9999
    const restored = await ctx.req('/api/admin/backups/restore', {
      method: 'POST',
      token: adminToken,
      body: { fileName: bkFile, confirmOverwrite: true },
    });
    assert.equal(restored.status, 200);
    assert.equal((restored.data.safetyBackup as BackupHistoryRecord).triggerType, 'pre_restore');
    assert.equal((restored.data.safetyBackup as BackupHistoryRecord).status, 'success');

    // Verify NH-TEMP-9999 is reverted in live DB
    const yearsAfter = await ctx.req('/api/academic-years', { token: adminToken });
    const yearIds = (yearsAfter.data.academicYears as { id: string }[]).map((y) => y.id);
    assert.equal(yearIds.includes('ny_temp_restore_test'), false);

    // Manual prune respects retention policy (does NOT delete recent backups)
    const pruneRes = await ctx.req('/api/admin/backups/prune', {
      method: 'POST',
      token: adminToken,
      body: { confirmPrune: true },
    });
    assert.equal(pruneRes.status, 200);
    assert.equal(pruneRes.data.deletedCount, 0);

    // Scheduled backup runner runs once when due and skips duplicate run in same period
    const dueTime = Date.parse('2026-12-10T02:15:00+07:00');
    const sched1 = await runScheduledBackupIfDue(ctx.srv.internalDb, dueTime);
    assert.equal(sched1.ran, true);
    assert.equal(sched1.reason, 'success');
    assert.equal(sched1.backup?.triggerType, 'scheduled');
    assert.equal(sched1.backup?.scope, 'business_only');

    const sched2 = await runScheduledBackupIfDue(ctx.srv.internalDb, dueTime + 60_000);
    assert.equal(sched2.ran, false);
    assert.equal(sched2.reason, 'already_ran_for_period');

    // Audit logs recorded all operations
    const finalDash = await ctx.req('/api/admin/backups', { token: adminToken });
    const auditActions = (finalDash.data.backupAuditLogs as { action: string }[]).map(
      (l) => l.action
    );
    assert.ok(auditActions.includes('UPDATE_BACKUP_CONFIG'));
    assert.ok(auditActions.includes('CREATE_BACKUP'));
    assert.ok(auditActions.includes('DOWNLOAD_BACKUP'));
    assert.ok(auditActions.includes('RESTORE_BACKUP'));
    assert.ok(auditActions.includes('PRUNE_BACKUPS'));
    assert.ok(auditActions.includes('AUTO_BACKUP_SUCCESS'));
  } finally {
    await ctx.cleanup();
  }
});
