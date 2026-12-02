import type {
  ColumnMapping,
  Recipient,
  UnlistedResponseEntry,
} from '../types/survey';
import { normalizeEmail, normalizeVietnameseName } from './validation';

export interface ReconciliationSummary {
  updatedRecipients: Recipient[];
  matchedCount: number;
  manualCheckCount: number;
  unlistedCount: number;
  duplicateCount: number;
  unlistedEntries: UnlistedResponseEntry[];
}

export function reconcileSurveyResponses(
  recipients: Recipient[],
  responseRows: Record<string, unknown>[],
  mapping: ColumnMapping,
  options?: { isAfterReminderPhase?: boolean }
): ReconciliationSummary {
  const afterReminder = Boolean(options?.isAfterReminderPhase);
  const byEmail = new Map<string, Recipient[]>();
  const byName = new Map<string, Recipient[]>();

  for (const r of recipients) {
    const emailKey = normalizeEmail(r.email);
    if (emailKey) {
      const list = byEmail.get(emailKey) ?? [];
      list.push(r);
      byEmail.set(emailKey, list);
    }
    const nameKey = normalizeVietnameseName(r.fullName);
    if (nameKey) {
      const list = byName.get(nameKey) ?? [];
      list.push(r);
      byName.set(nameKey, list);
    }
  }

  const matchedRecipientIds = new Set<string>();
  const manualCheckRecipientIds = new Set<string>();
  const matchedRespondedAt = new Map<string, string>();

  const seenEmailsInFile = new Set<string>();
  const seenNamesInFile = new Set<string>();

  const unlistedEntries: UnlistedResponseEntry[] = [];
  let duplicateCount = 0;
  let unlistedCount = 0;

  for (const row of responseRows) {
    const email = mapping.email ? normalizeEmail(row[mapping.email]) : '';
    const fullNameRaw = mapping.fullName ? String(row[mapping.fullName] ?? '').trim() : '';
    const nameNorm = normalizeVietnameseName(fullNameRaw);
    const department = mapping.department ? String(row[mapping.department] ?? '').trim() : '';
    const respondedAtRaw = mapping.respondedAt ? String(row[mapping.respondedAt] ?? '').trim() : '';
    const respondedAt = respondedAtRaw || new Date().toISOString();

    if (!email && !nameNorm) {
      continue;
    }

    // Check duplicate entries inside the imported response file
    const dedupKeyEmail = email ? `e:${email}` : '';
    const dedupKeyName = !email && nameNorm ? `n:${nameNorm}` : '';
    if (
      (dedupKeyEmail && seenEmailsInFile.has(dedupKeyEmail)) ||
      (dedupKeyName && seenNamesInFile.has(dedupKeyName))
    ) {
      duplicateCount += 1;
      unlistedEntries.push({
        fullName: fullNameRaw || '(Không rõ tên)',
        email,
        department,
        respondedAt,
        reason: 'duplicate_in_response',
      });
      continue;
    }
    if (dedupKeyEmail) seenEmailsInFile.add(dedupKeyEmail);
    if (dedupKeyName) seenNamesInFile.add(dedupKeyName);

    // Priority 1: Exact normalized email match
    if (email && byEmail.has(email)) {
      const matches = byEmail.get(email)!;
      if (matches.length === 1) {
        const target = matches[0];
        matchedRecipientIds.add(target.id);
        matchedRespondedAt.set(target.id, respondedAt);
        continue;
      } else if (matches.length > 1) {
        matches.forEach((m) => manualCheckRecipientIds.add(m.id));
        continue;
      }
    }

    // Priority 2 & 3: Match by normalized Vietnamese full name
    if (nameNorm && byName.has(nameNorm)) {
      const matches = byName.get(nameNorm)!;
      if (matches.length === 1) {
        const target = matches[0];
        // If response file gave an email that differs from recipient's email,
        // require manual verification instead of blindly concluding.
        if (email && normalizeEmail(target.email) && email !== normalizeEmail(target.email)) {
          manualCheckRecipientIds.add(target.id);
        } else {
          matchedRecipientIds.add(target.id);
          matchedRespondedAt.set(target.id, respondedAt);
        }
        continue;
      } else if (matches.length > 1) {
        // Priority 3: Multiple people share the same name -> manual_check
        matches.forEach((m) => manualCheckRecipientIds.add(m.id));
        continue;
      }
    }

    // No match in recipient list -> unlisted response
    unlistedCount += 1;
    unlistedEntries.push({
      fullName: fullNameRaw || '(Không rõ tên)',
      email,
      department,
      respondedAt,
      reason: 'unlisted',
    });
  }

  let matchedCount = 0;
  let manualCheckCount = 0;

  const updatedRecipients: Recipient[] = recipients.map((r) => {
    // Rule 6.3: Never overwrite manually confirmed statuses
    if (r.manualVerified) {
      if (r.responseStatus === 'responded') matchedCount += 1;
      if (r.responseStatus === 'manual_check') manualCheckCount += 1;
      return r;
    }

    if (matchedRecipientIds.has(r.id)) {
      matchedCount += 1;
      const wasReminded =
        r.reminderStatus === 'sent' ||
        r.reminderStatus === 'not_responded_after' ||
        r.reminderStatus === 'responded_after';

      return {
        ...r,
        responseStatus: 'responded',
        respondedAt: r.respondedAt || matchedRespondedAt.get(r.id),
        respondedBeforeReminder:
          r.respondedBeforeReminder !== undefined
            ? r.respondedBeforeReminder
            : !afterReminder && !wasReminded,
        reminderStatus: wasReminded ? 'responded_after' : r.reminderStatus,
        updatedAt: new Date().toISOString(),
      };
    }

    if (manualCheckRecipientIds.has(r.id) && r.responseStatus !== 'responded') {
      manualCheckCount += 1;
      return {
        ...r,
        responseStatus: 'manual_check',
        updatedAt: new Date().toISOString(),
      };
    }

    if (r.responseStatus === 'responded') {
      matchedCount += 1;
    } else if (r.responseStatus === 'manual_check') {
      manualCheckCount += 1;
    }

    return r;
  });

  return {
    updatedRecipients,
    matchedCount,
    manualCheckCount,
    unlistedCount,
    duplicateCount,
    unlistedEntries,
  };
}

export interface ReminderFilterResult {
  eligibleForReminder: Recipient[];
  alreadyResponded: Recipient[];
  manualCheckNeeded: Recipient[];
  failedRound1: Recipient[];
  notSentRound1: Recipient[];
}

export function filterEligibleReminderRecipients(
  recipients: Recipient[]
): ReminderFilterResult {
  const eligibleForReminder: Recipient[] = [];
  const alreadyResponded: Recipient[] = [];
  const manualCheckNeeded: Recipient[] = [];
  const failedRound1: Recipient[] = [];
  const notSentRound1: Recipient[] = [];

  for (const r of recipients) {
    if (r.responseStatus === 'responded') {
      alreadyResponded.push(r);
      continue;
    }
    if (r.responseStatus === 'manual_check') {
      manualCheckNeeded.push(r);
      continue;
    }
    if (r.sendStatus1 === 'failed' || r.sendStatus1 === 'bounced') {
      failedRound1.push(r);
      continue;
    }
    if (r.sendStatus1 !== 'sent') {
      notSentRound1.push(r);
      continue;
    }
    if (r.isValidEmail && r.responseStatus === 'not_responded') {
      eligibleForReminder.push(r);
    }
  }

  return {
    eligibleForReminder,
    alreadyResponded,
    manualCheckNeeded,
    failedRound1,
    notSentRound1,
  };
}

export function verifyBeforeReminderSend(
  latestRecipients: Recipient[],
  candidateIds: string[]
): { approvedRecipients: Recipient[]; excludedRecipients: Recipient[] } {
  const selectedSet = new Set(candidateIds);
  const approvedRecipients: Recipient[] = [];
  const excludedRecipients: Recipient[] = [];

  for (const r of latestRecipients) {
    if (!selectedSet.has(r.id)) continue;
    const canSendReminderStatus =
      r.reminderStatus === 'not_due' ||
      r.reminderStatus === 'failed' ||
      r.reminderStatus === 'pending_confirm';
    if (
      r.isValidEmail &&
      r.responseStatus === 'not_responded' &&
      r.sendStatus1 === 'sent' &&
      canSendReminderStatus
    ) {
      approvedRecipients.push(r);
    } else {
      excludedRecipients.push(r);
    }
  }

  return { approvedRecipients, excludedRecipients };
}
