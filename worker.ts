import 'dotenv/config';
import { InternalDb } from './src/server/internalDb';
import { OrchestratorDb } from './src/server/orchestratorDb';
import { DispatchEngine } from './src/server/dispatchEngine';
import { EmailWorkerService } from './src/server/workerCore';
import {
  executeServerEmailTransport,
  loadEncryptedAccountsVault,
  updateStoredAccount,
} from './src/server/emailVaultAndTransport';

function main() {
  const internalDb = new InternalDb();
  const orchestratorDb = new OrchestratorDb(internalDb.db);

  const engine = new DispatchEngine({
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
        workerId: `standalone_${process.pid}`,
        jobId,
        message,
      });
    },
    transport: (payload) => executeServerEmailTransport(payload),
  });

  const workerService = new EmailWorkerService({
    mode: 'standalone',
    internalDb,
    orchestratorDb,
    engine,
  });

  const leading = workerService.start();
  console.log(
    `[EmailWorker] Standalone worker started (PID=${process.pid}, id=${workerService.workerId}, activeLeader=${leading}).`
  );

  const handleExit = (signal: string) => {
    console.log(`[EmailWorker] Received ${signal}, shutting down cleanly...`);
    workerService.stop();
    internalDb.close();
    process.exit(0);
  };

  process.on('SIGINT', () => handleExit('SIGINT'));
  process.on('SIGTERM', () => handleExit('SIGTERM'));
}

main();
