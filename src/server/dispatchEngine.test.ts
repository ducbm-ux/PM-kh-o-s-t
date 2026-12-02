import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrchestratorDb, getUsageDateKey } from './orchestratorDb';
import { DispatchEngine } from './dispatchEngine';
import { InternalDb } from './internalDb';
import { EmailWorkerService } from './workerCore';
import type { ServerSenderAccountRecord } from '../utils/emailProviders';
import { buildOrchestrationPlan } from '../utils/orchestrator';

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qa-dispatch-${name}-`));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

function makeAccount(
  overrides: Partial<ServerSenderAccountRecord> & { id: string; email: string }
): ServerSenderAccountRecord {
  return {
    provider: 'gmail',
    providerSubtype: 'gmail',
    authMode: 'smtp',
    displayName: overrides.displayName ?? `Sender ${overrides.id}`,
    isDefault: false,
    isActive: true,
    priorityOrder: 1,
    maxPerCampaign: 100,
    dailyLimit: 500,
    emailsPerBatch: 10,
    emailDelaySec: 0,
    batchCooldownSec: 0,
    accountSwitchDelaySec: 0,
    status: 'connected',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: overrides.email,
    smtpPassword: 'enc_dummy',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeRecipients(count: number, prefix = 'r') {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}_${idx + 1}`,
    fullName: `Người nhận ${idx + 1}`,
    email: `${prefix}${idx + 1}@university.edu.vn`,
    department: idx % 2 === 0 ? 'Khoa CNTT' : 'Khoa Kinh tế',
  }));
}

const DEFAULT_TPL = {
  senderName: 'Phòng ĐBCL',
  senderEmail: 'qa@university.edu.vn',
  subject: 'Khảo sát {{ten_ky_khao_sat}}',
  htmlBody: '<p>Kính gửi {{ho_ten}}, vui lòng trả lời tại {{link_khao_sat}}</p>',
  signatureHtml: '<p>Trân trọng</p>',
  enableTrackingPixel: false,
};

test('orchestrator plan allocates across active eligible accounts and warns when capacity is short', () => {
  const dbSetup = makeTempDbPath('plan');
  try {
    const engine = new DispatchEngine({
      db: new OrchestratorDb(dbSetup.dbPath),
      getAccounts: () => [
        makeAccount({ id: 'a1', email: 'a1@edu.vn', dailyLimit: 3, maxPerCampaign: 3, priorityOrder: 1 }),
        makeAccount({ id: 'a2', email: 'a2@edu.vn', dailyLimit: 2, maxPerCampaign: 2, priorityOrder: 2 }),
        makeAccount({ id: 'a3', email: 'a3@edu.vn', isActive: false, priorityOrder: 3 }),
      ],
      transport: async () => ({ messageId: 'm1' }),
    });

    const pub = engine.getPublicAccounts(false);
    const plan = buildOrchestrationPlan({
      accounts: pub,
      totalRecipients: 7,
      strategy: 'round_robin',
    });

    assert.equal(plan.eligibleAccountCount, 2);
    assert.equal(plan.allocatedCount, 5);
    assert.equal(plan.unallocatedCount, 2);
    assert.ok(plan.warnings.length > 0);
  } finally {
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('round_robin strategy distributes emails evenly across multiple accounts and tracks daily usage', async () => {
  const dbSetup = makeTempDbPath('rr');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  const sentByAccount: Record<string, number> = {};
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({ id: 'acc1', email: 'acc1@edu.vn', priorityOrder: 1 }),
        makeAccount({ id: 'acc2', email: 'acc2@edu.vn', priorityOrder: 2 }),
      ],
      transport: async (payload) => {
        sentByAccount[payload.account.id] = (sentByAccount[payload.account.id] ?? 0) + 1;
        return { messageId: `msg_${Math.random()}` };
      },
      sleepMs: async () => {},
    });

    const started = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_rr',
      campaignName: 'Kỳ khảo sát RR',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'round_robin',
      template: DEFAULT_TPL,
      recipients: makeRecipients(6),
      baseUrl: 'http://localhost:3000',
    });

    const done = await engine.waitForJobCompletion(started.jobId);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.sentCount, 6);
    assert.equal(sentByAccount.acc1, 3);
    assert.equal(sentByAccount.acc2, 3);

    const today = getUsageDateKey();
    assert.equal(odb.getAccountDailySent('acc1', today), 3);
    assert.equal(odb.getAccountDailySent('acc2', today), 3);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('remaining_quota strategy prioritizes account with higher remaining quota', async () => {
  const dbSetup = makeTempDbPath('rq');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  const sendOrder: string[] = [];
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({ id: 'low', email: 'low@edu.vn', dailyLimit: 5, maxPerCampaign: 5, priorityOrder: 1 }),
        makeAccount({ id: 'high', email: 'high@edu.vn', dailyLimit: 50, maxPerCampaign: 50, priorityOrder: 2 }),
      ],
      transport: async (payload) => {
        sendOrder.push(payload.account.id);
        return { messageId: `msg_${sendOrder.length}` };
      },
      sleepMs: async () => {},
    });

    const started = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_rq',
      campaignName: 'Kỳ khảo sát RQ',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'remaining_quota',
      template: DEFAULT_TPL,
      recipients: makeRecipients(4),
      baseUrl: 'http://localhost:3000',
    });

    const done = await engine.waitForJobCompletion(started.jobId);
    assert.equal(done?.status, 'completed');
    assert.deepEqual(sendOrder, ['high', 'high', 'high', 'high']);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('single account strategy uses only selected account and stops with error if quota exhausted', async () => {
  const dbSetup = makeTempDbPath('single');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({ id: 's1', email: 's1@edu.vn', dailyLimit: 2, maxPerCampaign: 2, priorityOrder: 1 }),
        makeAccount({ id: 's2', email: 's2@edu.vn', dailyLimit: 100, maxPerCampaign: 100, priorityOrder: 2 }),
      ],
      transport: async () => ({ messageId: 'ok' }),
      sleepMs: async () => {},
    });

    const started = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_single',
      campaignName: 'Single test',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 's1',
      template: DEFAULT_TPL,
      recipients: makeRecipients(3),
      baseUrl: 'http://localhost:3000',
    });

    const done = await engine.waitForJobCompletion(started.jobId);
    assert.equal(done?.sentCount, 2);
    assert.equal(done?.failedCount, 1);
    assert.equal(done?.queuedCount, 0);
    assert.equal(done?.status, 'completed');
    assert.ok(done?.lastError);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('batch cooldown and email delay invoke sleepMs with expected intervals', async () => {
  const dbSetup = makeTempDbPath('delay');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  const sleeps: number[] = [];
  let fakeNow = Date.parse('2026-12-01T09:00:00.000Z');
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({
          id: 'd1',
          email: 'd1@edu.vn',
          emailsPerBatch: 2,
          emailDelaySec: 3,
          batchCooldownSec: 15,
        }),
      ],
      transport: async () => ({ messageId: 'ok' }),
      nowMs: () => fakeNow,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });

    const started = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_delay',
      campaignName: 'Delay test',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 'd1',
      template: DEFAULT_TPL,
      recipients: makeRecipients(3),
      baseUrl: 'http://localhost:3000',
    });

    const done = await engine.waitForJobCompletion(started.jobId);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.sentCount, 3);
    assert.ok(sleeps.includes(3000), 'Expected 3s per-email delay');
    assert.ok(sleeps.includes(15000), 'Expected 15s batch cooldown after batch of 2');
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('429 rate-limit triggers account cooldown + failover to secondary account without losing message', async () => {
  const dbSetup = makeTempDbPath('rate429');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  const usedAccounts: string[] = [];
  let fakeNow = Date.parse('2026-12-01T09:00:00.000Z');
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({ id: 'primary', email: 'primary@edu.vn', priorityOrder: 1 }),
        makeAccount({ id: 'backup', email: 'backup@edu.vn', priorityOrder: 2 }),
      ],
      transport: async (payload) => {
        usedAccounts.push(payload.account.id);
        if (payload.account.id === 'primary') {
          throw new Error('HTTP 429 Too Many Requests: MailboxConcurrency exceeded');
        }
        return { messageId: `ok_${usedAccounts.length}` };
      },
      nowMs: () => fakeNow,
      sleepMs: async (ms) => {
        fakeNow += ms;
      },
    });

    const started = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_429',
      campaignName: '429 failover',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'round_robin',
      template: DEFAULT_TPL,
      recipients: makeRecipients(3),
      baseUrl: 'http://localhost:3000',
    });

    const done = await engine.waitForJobCompletion(started.jobId);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.sentCount, 3);
    assert.ok(usedAccounts.includes('backup'), 'Failover must use backup account');

    const rt = odb.getAccountRuntimeState('primary');
    assert.ok(rt?.rate_limited_until, 'Primary account must record rate_limited_until');
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('duplicate recipient prevention skips already-sent recipients in the same campaign and round', async () => {
  const dbSetup = makeTempDbPath('dedupe');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [makeAccount({ id: 'a1', email: 'a1@edu.vn' })],
      transport: async () => ({ messageId: 'ok' }),
      sleepMs: async () => {},
    });

    const r = makeRecipients(3);
    const job1 = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_dup',
      campaignName: 'Dup test',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 'a1',
      template: DEFAULT_TPL,
      recipients: r.slice(0, 2),
      baseUrl: 'http://localhost:3000',
    });
    await engine.waitForJobCompletion(job1.jobId);

    const job2 = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_dup',
      campaignName: 'Dup test',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 'a1',
      template: DEFAULT_TPL,
      recipients: r, // Includes r_1 and r_2 already sent
      baseUrl: 'http://localhost:3000',
    });
    assert.equal(job2.skippedDuplicates, 2);
    assert.equal(job2.total, 1);
    const done2 = await engine.waitForJobCompletion(job2.jobId);
    assert.equal(done2?.sentCount, 1);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('boot recovery transitions processing items to unknown (never auto-re-sent), resumes running jobs, keeps paused jobs paused, and preserves Asia/Ho_Chi_Minh daily quota', async () => {
  const dbSetup = makeTempDbPath('recovery');
  const odb1 = new OrchestratorDb(dbSetup.dbPath);
  const deliveredInSecondBoot: string[] = [];
  try {
    const engine1 = new DispatchEngine({
      db: odb1,
      getAccounts: () => [makeAccount({ id: 'a1', email: 'a1@edu.vn', dailyLimit: 20 })],
      transport: async () => ({ messageId: 'm_boot1' }),
      sleepMs: async () => {},
    });

    const r = makeRecipients(4);
    const jobRunning = engine1.startJob(
      {
        ownerUid: 'u1',
        campaignId: 'camp_rec',
        campaignName: 'Recovery running',
        surveyUrl: 'https://survey.edu.vn',
        round: 1,
        strategy: 'single',
        singleAccountId: 'a1',
        template: DEFAULT_TPL,
        recipients: r,
        baseUrl: 'http://localhost:3000',
      },
      false
    );

    const jobPaused = engine1.startJob(
      {
        ownerUid: 'u1',
        campaignId: 'camp_rec_paused',
        campaignName: 'Recovery paused',
        surveyUrl: 'https://survey.edu.vn',
        round: 1,
        strategy: 'single',
        singleAccountId: 'a1',
        template: DEFAULT_TPL,
        recipients: makeRecipients(2, 'p'),
        baseUrl: 'http://localhost:3000',
      },
      false
    );
    engine1.pauseJob(jobPaused.jobId);

    // Simulate crash right after claiming 1st item ('processing') and having sent 0 (plus record 2 prior daily sends)
    const items = odb1.getQueueItems(jobRunning.jobId, 'all');
    const claimed = odb1.claimNextQueueItem(jobRunning.jobId, 'a1', 'wrk_crashed', new Date().toISOString());
    assert.ok(claimed);
    const usageDate = getUsageDateKey();
    odb1.reserveAccountSendSlot({
      accountId: 'a1',
      usageDate,
      dailyLimit: 20,
      jobId: jobRunning.jobId,
      maxPerCampaign: 100,
      nowIso: new Date().toISOString(),
    });
    odb1.reserveAccountSendSlot({
      accountId: 'a1',
      usageDate,
      dailyLimit: 20,
      jobId: jobRunning.jobId,
      maxPerCampaign: 100,
      nowIso: new Date().toISOString(),
    });
    odb1.close();

    // Second boot (simulated server/worker restart)
    const odb2 = new OrchestratorDb(dbSetup.dbPath);
    const engine2 = new DispatchEngine({
      db: odb2,
      getAccounts: () => [makeAccount({ id: 'a1', email: 'a1@edu.vn', dailyLimit: 20 })],
      transport: async (payload) => {
        deliveredInSecondBoot.push(payload.to);
        return { messageId: `m_boot2_${deliveredInSecondBoot.length}` };
      },
      sleepMs: async () => {},
    });

    const rec = engine2.bootRecover(true);
    assert.equal(rec.reconciledItems, 1);
    assert.deepEqual(rec.resumedJobIds, [jobRunning.jobId]);

    const doneRunning = await engine2.waitForJobCompletion(jobRunning.jobId);
    // 1 item became unknown (not auto re-sent), remaining 3 sent cleanly
    assert.equal(deliveredInSecondBoot.length, 3);
    assert.ok(!deliveredInSecondBoot.includes(items[0].recipientEmail));
    assert.equal(doneRunning?.needsReconciliationCount, 1);
    assert.equal(doneRunning?.sentCount, 3);

    // Paused job stayed paused
    const pausedSnap = engine2.getJobSnapshot(jobPaused.jobId);
    assert.equal(pausedSnap?.status, 'paused');

    // Daily quota preserved across restart (2 prior + 3 new = 5)
    assert.equal(odb2.getAccountDailySent('a1', usageDate), 5);
    odb2.close();
  } finally {
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('Unknown reconciliation resolves item either to sent or back to retry and sends on retry', async () => {
  const dbSetup = makeTempDbPath('unknown-resolve');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  const retriedEmails: string[] = [];
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [makeAccount({ id: 'a1', email: 'a1@edu.vn' })],
      transport: async (payload) => {
        retriedEmails.push(payload.to);
        return { messageId: 'm_retry' };
      },
      sleepMs: async () => {},
    });

    const job = engine.startJob(
      {
        ownerUid: 'u1',
        campaignId: 'camp_unk',
        campaignName: 'Unknown test',
        surveyUrl: 'https://survey.edu.vn',
        round: 1,
        strategy: 'single',
        singleAccountId: 'a1',
        template: DEFAULT_TPL,
        recipients: makeRecipients(2),
        baseUrl: 'http://localhost:3000',
      },
      false
    );
    odb.claimNextQueueItem(job.jobId, 'a1', 'wrk1', new Date().toISOString());
    odb.claimNextQueueItem(job.jobId, 'a1', 'wrk1', new Date().toISOString());
    engine.bootRecover(false);

    const unknowns = odb.getQueueItems(job.jobId, 'unknown');
    assert.equal(unknowns.length, 2);

    // Resolve first as already sent
    const r1 = engine.resolveUnknownItem({
      jobId: job.jobId,
      itemId: unknowns[0].id,
      resolution: 'sent',
      resolvedBy: 'admin',
      startLoop: false,
    });
    assert.equal(r1?.snapshot.sentCount, 1);
    assert.equal(r1?.snapshot.needsReconciliationCount, 1);

    // Resolve second to retry and allow loop to run
    const r2 = engine.resolveUnknownItem({
      jobId: job.jobId,
      itemId: unknowns[1].id,
      resolution: 'retry',
      resolvedBy: 'admin',
      startLoop: true,
    });
    assert.equal(r2?.resolvedToRetry, true);

    const finalSnap = await engine.waitForJobCompletion(job.jobId);
    assert.equal(finalSnap?.status, 'completed');
    assert.equal(finalSnap?.sentCount, 2);
    assert.deepEqual(retriedEmails, [unknowns[1].recipientEmail]);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('scheduled waiting job promotes to running when scheduleAt is reached on worker tick', async () => {
  const dbSetup = makeTempDbPath('schedule');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  let fakeNow = Date.parse('2026-12-01T10:00:00.000Z');
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [makeAccount({ id: 'a1', email: 'a1@edu.vn' })],
      transport: async () => ({ messageId: 'm_sched' }),
      nowMs: () => fakeNow,
      sleepMs: async () => {},
    });

    const futureIso = new Date(fakeNow + 60_000).toISOString();
    const job = engine.startJob(
      {
        ownerUid: 'u1',
        campaignId: 'camp_sched',
        campaignName: 'Scheduled job',
        surveyUrl: 'https://survey.edu.vn',
        round: 1,
        strategy: 'single',
        singleAccountId: 'a1',
        scheduleAt: futureIso,
        template: DEFAULT_TPL,
        recipients: makeRecipients(2),
        baseUrl: 'http://localhost:3000',
      },
      true
    );

    assert.equal(job.snapshot.status, 'waiting');
    const tickEarly = engine.tick();
    assert.equal(tickEarly.promotedJobIds.length, 0);

    // Advance clock past scheduleAt
    fakeNow += 65_000;
    const tickDue = engine.tick();
    assert.deepEqual(tickDue.promotedJobIds, [job.jobId]);

    const done = await engine.waitForJobCompletion(job.jobId);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.sentCount, 2);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('concurrent jobs share global daily account quota without exceeding dailyLimit', async () => {
  const dbSetup = makeTempDbPath('concurrent-quota');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [
        makeAccount({ id: 'shared', email: 'shared@edu.vn', dailyLimit: 4, maxPerCampaign: 10 }),
      ],
      transport: async () => ({ messageId: 'm_conc' }),
      sleepMs: async () => {},
    });

    const j1 = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_c1',
      campaignName: 'Concurrent 1',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 'shared',
      template: DEFAULT_TPL,
      recipients: makeRecipients(3, 'c1'),
      baseUrl: 'http://localhost:3000',
    });

    const j2 = engine.startJob({
      ownerUid: 'u1',
      campaignId: 'camp_c2',
      campaignName: 'Concurrent 2',
      surveyUrl: 'https://survey.edu.vn',
      round: 1,
      strategy: 'single',
      singleAccountId: 'shared',
      template: DEFAULT_TPL,
      recipients: makeRecipients(3, 'c2'),
      baseUrl: 'http://localhost:3000',
    });

    const [s1, s2] = await Promise.all([
      engine.waitForJobCompletion(j1.jobId, 4000),
      engine.waitForJobCompletion(j2.jobId, 4000),
    ]);
    const totalSent = (s1?.sentCount ?? 0) + (s2?.sentCount ?? 0);
    assert.equal(totalSent, 4);
    assert.equal(odb.getAccountDailySent('shared', getUsageDateKey()), 4);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('single-active-worker lease blocks second worker while primary holds lease', () => {
  const dbSetup = makeTempDbPath('lease');
  const idb = new InternalDb(dbSetup.dbPath, { seedSampleQaData: false });
  const odb = new OrchestratorDb(idb.db);
  try {
    const engine = new DispatchEngine({
      db: odb,
      getAccounts: () => [],
      transport: async () => ({ messageId: 'none' }),
    });
    const w1 = new EmailWorkerService({
      mode: 'standalone',
      internalDb: idb,
      orchestratorDb: odb,
      engine,
      workerId: 'worker_primary',
    });
    const w2 = new EmailWorkerService({
      mode: 'embedded',
      internalDb: idb,
      orchestratorDb: odb,
      engine,
      workerId: 'worker_secondary',
    });

    const w1Ok = w1.start();
    const w2Ok = w2.start();
    assert.equal(w1Ok, true);
    assert.equal(w2Ok, false);
    assert.equal(w1.isLeading(), true);
    assert.equal(w2.isLeading(), false);

    w2.stop();
    w1.stop();
  } finally {
    idb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});

test('history metadata survives account deletion so past logs keep sender email', () => {
  const dbSetup = makeTempDbPath('history');
  const odb = new OrchestratorDb(dbSetup.dbPath);
  try {
    const acc = makeAccount({ id: 'del_acc', email: 'old.sender@edu.vn', displayName: 'Old Sender' });
    odb.upsertAccountMetadataHistory(acc, null);
    odb.markAccountDeletedInHistory('del_acc');

    const logsRow = odb.db
      .prepare(`SELECT * FROM account_metadata_history WHERE account_id = ?`)
      .get('del_acc') as { email: string; deleted_at: string | null } | undefined;
    assert.equal(logsRow?.email, 'old.sender@edu.vn');
    assert.ok(logsRow?.deleted_at);
  } finally {
    odb.close();
    fs.rmSync(dbSetup.dir, { recursive: true, force: true });
  }
});
