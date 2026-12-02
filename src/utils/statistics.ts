import type { Campaign, Recipient } from '../types/survey';

export interface CampaignMetrics {
  totalRecipients: number;
  validEmailCount: number;
  sentSuccess1: number;
  sentFailed1: number;
  bounced1: number;
  unsent1: number;
  pendingConfirm1: number;
  openedCount: number;
  notRecordedOpenCount: number;
  unknownOpenCount: number;
  respondedCount: number;
  notRespondedCount: number;
  manualCheckCount: number;
  sendSuccessRate: number;
  responseRate: number;

  // Reminder Round 2 metrics
  receivedRound1Count: number;
  respondedBeforeReminderCount: number;
  pendingReminderCount: number;
  reminderTargetCount: number;
  reminderSentSuccessCount: number;
  reminderSentFailedCount: number;
  respondedAfterReminderCount: number;
  stillNotRespondedAfterReminderCount: number;
  responseRateBeforeReminder: number;
  responseRateAfterReminder: number;
  additionalResponseRateAfterReminder: number;
}

export function computeCampaignMetrics(recipients: Recipient[]): CampaignMetrics {
  const totalRecipients = recipients.length;
  const validRecipients = recipients.filter((r) => r.isValidEmail);
  const validEmailCount = validRecipients.length;

  let sentSuccess1 = 0;
  let sentFailed1 = 0;
  let bounced1 = 0;
  let unsent1 = 0;
  let pendingConfirm1 = 0;

  let openedCount = 0;
  let notRecordedOpenCount = 0;
  let unknownOpenCount = 0;

  let respondedCount = 0;
  let notRespondedCount = 0;
  let manualCheckCount = 0;

  let respondedBeforeReminderCount = 0;
  let reminderSentSuccessCount = 0;
  let reminderSentFailedCount = 0;
  let respondedAfterReminderCount = 0;
  let stillNotRespondedAfterReminderCount = 0;
  let pendingReminderCount = 0;

  for (const r of recipients) {
    switch (r.sendStatus1) {
      case 'sent':
        sentSuccess1 += 1;
        break;
      case 'failed':
        sentFailed1 += 1;
        break;
      case 'bounced':
        bounced1 += 1;
        break;
      case 'pending_confirm':
        pendingConfirm1 += 1;
        break;
      default:
        unsent1 += 1;
        break;
    }

    if (r.openStatus === 'opened') openedCount += 1;
    else if (r.openStatus === 'not_recorded') notRecordedOpenCount += 1;
    else unknownOpenCount += 1;

    if (r.responseStatus === 'responded') {
      respondedCount += 1;
      if (r.reminderStatus === 'responded_after') {
        respondedAfterReminderCount += 1;
      } else {
        respondedBeforeReminderCount += 1;
      }
    } else if (r.responseStatus === 'manual_check') {
      manualCheckCount += 1;
    } else if (r.responseStatus === 'not_responded') {
      notRespondedCount += 1;
      if (r.sendStatus1 === 'sent' && r.reminderStatus === 'not_due') {
        pendingReminderCount += 1;
      }
    }

    if (
      r.reminderStatus === 'sent' ||
      r.reminderStatus === 'responded_after' ||
      r.reminderStatus === 'not_responded_after'
    ) {
      reminderSentSuccessCount += 1;
    }
    if (r.reminderStatus === 'failed') {
      reminderSentFailedCount += 1;
    }
    if (r.reminderStatus === 'not_responded_after' || (r.reminderStatus === 'sent' && r.responseStatus === 'not_responded')) {
      stillNotRespondedAfterReminderCount += 1;
    }
  }

  const sendSuccessRate =
    validEmailCount > 0 ? Number(((sentSuccess1 / validEmailCount) * 100).toFixed(1)) : 0;
  const responseRate =
    validEmailCount > 0 ? Number(((respondedCount / validEmailCount) * 100).toFixed(1)) : 0;

  const reminderTargetCount = reminderSentSuccessCount + reminderSentFailedCount;
  const responseRateBeforeReminder =
    validEmailCount > 0
      ? Number(((respondedBeforeReminderCount / validEmailCount) * 100).toFixed(1))
      : 0;
  const responseRateAfterReminder =
    validEmailCount > 0 ? Number(((respondedCount / validEmailCount) * 100).toFixed(1)) : 0;
  const additionalResponseRateAfterReminder =
    reminderSentSuccessCount > 0
      ? Number(((respondedAfterReminderCount / reminderSentSuccessCount) * 100).toFixed(1))
      : 0;

  return {
    totalRecipients,
    validEmailCount,
    sentSuccess1,
    sentFailed1,
    bounced1,
    unsent1,
    pendingConfirm1,
    openedCount,
    notRecordedOpenCount,
    unknownOpenCount,
    respondedCount,
    notRespondedCount,
    manualCheckCount,
    sendSuccessRate,
    responseRate,
    receivedRound1Count: sentSuccess1,
    respondedBeforeReminderCount,
    pendingReminderCount,
    reminderTargetCount,
    reminderSentSuccessCount,
    reminderSentFailedCount,
    respondedAfterReminderCount,
    stillNotRespondedAfterReminderCount,
    responseRateBeforeReminder,
    responseRateAfterReminder,
    additionalResponseRateAfterReminder,
  };
}

export interface DepartmentStatRow {
  department: string;
  total: number;
  sent: number;
  responded: number;
  notResponded: number;
  responseRate: number;
}

export function computeDepartmentBreakdown(recipients: Recipient[]): DepartmentStatRow[] {
  const map = new Map<string, { total: number; sent: number; responded: number; notResponded: number }>();

  for (const r of recipients) {
    const dept = (r.department || 'Chưa phân đơn vị').trim();
    const cur = map.get(dept) ?? { total: 0, sent: 0, responded: 0, notResponded: 0 };
    cur.total += 1;
    if (r.sendStatus1 === 'sent') cur.sent += 1;
    if (r.responseStatus === 'responded') cur.responded += 1;
    else if (r.responseStatus === 'not_responded') cur.notResponded += 1;
    map.set(dept, cur);
  }

  return Array.from(map.entries())
    .map(([department, counts]) => ({
      department,
      ...counts,
      responseRate:
        counts.total > 0 ? Number(((counts.responded / counts.total) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.total - a.total);
}

export interface ResponseTimelinePoint {
  date: string;
  count: number;
  cumulative: number;
}

export function computeResponseTimeline(recipients: Recipient[]): ResponseTimelinePoint[] {
  const dayCounts = new Map<string, number>();

  for (const r of recipients) {
    if (r.responseStatus !== 'responded' || !r.respondedAt) continue;
    const day = r.respondedAt.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
  }

  const sortedDays = Array.from(dayCounts.keys()).sort();
  let cumulative = 0;
  return sortedDays.map((date) => {
    const count = dayCounts.get(date) ?? 0;
    cumulative += count;
    return { date, count, cumulative };
  });
}

export interface CampaignComparisonRow {
  campaignId: string;
  code: string;
  name: string;
  sendSuccessRate: number;
  responseRate: number;
  totalRecipients: number;
  respondedCount: number;
}

export function computeCampaignComparison(
  campaigns: Campaign[],
  recipientsByCampaign: Record<string, Recipient[]>
): CampaignComparisonRow[] {
  return campaigns.map((c) => {
    const metrics = computeCampaignMetrics(recipientsByCampaign[c.id] ?? []);
    return {
      campaignId: c.id,
      code: c.code,
      name: c.name.length > 26 ? `${c.name.slice(0, 26)}…` : c.name,
      sendSuccessRate: metrics.sendSuccessRate,
      responseRate: metrics.responseRate,
      totalRecipients: metrics.totalRecipients,
      respondedCount: metrics.respondedCount,
    };
  });
}
