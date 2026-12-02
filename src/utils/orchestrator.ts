import type {
  DispatchStrategy,
  OrchestrationAccountAllocation,
  OrchestrationPlan,
  PublicSenderAccount,
} from '../types/survey';
import { normalizeAccountOperationalConfig } from './emailProviders';

export const ADMIN_QUOTA_DISCLAIMER =
  'Lưu ý: Hạn mức và độ trễ cấu hình trong hệ thống là ngưỡng điều phối vận hành do quản trị viên thiết lập nhằm giảm rủi ro bị chặn, không phải hạn mức đảm bảo tuyệt đối từ Gmail, Google Workspace, Outlook hay Microsoft 365.';

export interface TransportErrorClassification {
  category:
    | 'rate_limited'
    | 'expired'
    | 'bounce'
    | 'ambiguous_network'
    | 'auth_or_config'
    | 'other';
  statusCode: string;
  userMessage: string;
  retryAfterSec?: number;
  shouldPauseAccountCooldown: boolean;
  shouldMarkExpired: boolean;
  shouldMarkNeedsReconciliation: boolean;
}

export function parseRetryAfterSeconds(headerValue?: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const asInt = Number.parseInt(trimmed, 10);
  if (Number.isFinite(asInt) && asInt > 0 && String(asInt) === trimmed) {
    return asInt;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const diffSec = Math.ceil((parsedDateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 1;
  }
  return undefined;
}

export function classifyTransportError(
  err: unknown,
  opts: { httpStatus?: number; retryAfterHeader?: string | null; smtpCode?: number | string } = {}
): TransportErrorClassification {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Lỗi gửi email');
  const lower = rawMessage.toLowerCase();
  const httpStatus = opts.httpStatus;
  const smtpCodeNum =
    typeof opts.smtpCode === 'number'
      ? opts.smtpCode
      : typeof opts.smtpCode === 'string'
      ? Number.parseInt(opts.smtpCode, 10)
      : undefined;

  const statusCode =
    httpStatus !== undefined
      ? `HTTP_${httpStatus}`
      : smtpCodeNum && Number.isFinite(smtpCodeNum)
      ? `SMTP_${smtpCodeNum}`
      : (() => {
          const m = rawMessage.match(/\b(421|429|450|451|452|550|552|553|554|401|403)\b/);
          return m ? `CODE_${m[1]}` : 'TRANSPORT_ERR';
        })();

  const isRateLimited =
    httpStatus === 429 ||
    smtpCodeNum === 421 ||
    smtpCodeNum === 450 ||
    smtpCodeNum === 451 ||
    smtpCodeNum === 452 ||
    /\b(429|421|450|451|452)\b/.test(rawMessage) ||
    /rate.?limit|too many|throttl|applicationthrottled|mailboxconcurrency|daily.*quota|sending limit|try again later|temporarily deferred/i.test(
      lower
    );

  if (isRateLimited) {
    const headerRetry = parseRetryAfterSeconds(opts.retryAfterHeader);
    const msgRetryMatch = rawMessage.match(/(\d+)\s*(giây|seconds?|sec|s)\b/i);
    const parsedMsgRetry = msgRetryMatch ? Number.parseInt(msgRetryMatch[1], 10) : undefined;
    const retryAfterSec = Math.max(
      1,
      Math.min(3600, headerRetry || parsedMsgRetry || 30)
    );
    return {
      category: 'rate_limited',
      statusCode,
      userMessage: `Nhà cung cấp giới hạn tần suất gửi (${statusCode}). Tạm nghỉ tài khoản ${retryAfterSec} giây: ${rawMessage}`.slice(
        0,
        400
      ),
      retryAfterSec,
      shouldPauseAccountCooldown: true,
      shouldMarkExpired: false,
      shouldMarkNeedsReconciliation: false,
    };
  }

  const isExpired =
    httpStatus === 401 ||
    /hết hạn|expired|invalidauthenticationtoken|invalid_grant|interaction_required|unauthorized|535 5\.7\./i.test(
      lower
    );
  if (isExpired) {
    return {
      category: 'expired',
      statusCode,
      userMessage: `Xác thực tài khoản gửi hết hạn hoặc không hợp lệ (${statusCode}): ${rawMessage}`.slice(
        0,
        400
      ),
      shouldPauseAccountCooldown: false,
      shouldMarkExpired: true,
      shouldMarkNeedsReconciliation: false,
    };
  }

  const isBounce =
    /\b(550|551|553)\b/.test(rawMessage) ||
    /bounce|mailbox unavailable|unknown user|invalidrecipients|mailboxnotfound|user unknown|no such user/i.test(
      lower
    );
  if (isBounce) {
    return {
      category: 'bounce',
      statusCode,
      userMessage: `Địa chỉ người nhận bị từ chối / không tồn tại (${statusCode}): ${rawMessage}`.slice(
        0,
        400
      ),
      shouldPauseAccountCooldown: false,
      shouldMarkExpired: false,
      shouldMarkNeedsReconciliation: false,
    };
  }

  // Ambiguous network error where request may already have been accepted by provider before response arrived
  const isAmbiguous =
    /etimedout|econnreset|esocket|socket hang up|epipe|network.*timeout|aborted|connection closed unexpectedly|ambiguous/i.test(
      lower
    );
  if (isAmbiguous) {
    return {
      category: 'ambiguous_network',
      statusCode: 'NETWORK_AMBIGUOUS',
      userMessage: `Kết nối gián đoạn khi chờ xác nhận từ máy chủ gửi thư (${rawMessage}). Cần đối chiếu trước khi gửi lại để tránh trùng lặp.`.slice(
        0,
        400
      ),
      shouldPauseAccountCooldown: false,
      shouldMarkExpired: false,
      shouldMarkNeedsReconciliation: true,
    };
  }

  return {
    category: 'other',
    statusCode,
    userMessage: rawMessage.slice(0, 400),
    shouldPauseAccountCooldown: false,
    shouldMarkExpired: false,
    shouldMarkNeedsReconciliation: false,
  };
}

export function evaluateAccountEligibility(
  acc: PublicSenderAccount,
  options: {
    sentToday: number;
    alreadySentInCampaign?: number;
    nowMs?: number;
    gmailSessionConnected?: boolean;
  }
): { eligible: boolean; reason?: string; remainingToday: number; remainingCampaign: number } {
  const op = normalizeAccountOperationalConfig(acc, acc.priorityOrder);
  const nowMs = options.nowMs ?? Date.now();
  const sentToday = Math.max(0, options.sentToday);
  const remainingToday = Math.max(0, op.dailyLimit - sentToday);
  const remainingCampaign = Math.max(0, op.maxPerCampaign - (options.alreadySentInCampaign ?? 0));

  if (!op.isActive) {
    return {
      eligible: false,
      reason: 'Tài khoản đang tạm dừng sử dụng',
      remainingToday,
      remainingCampaign,
    };
  }

  const isGmailOAuthLive =
    acc.authMode === 'gmail_oauth' && options.gmailSessionConnected;
  const effectiveConnected = acc.status === 'connected' || isGmailOAuthLive;

  if (!effectiveConnected) {
    const labelMap: Record<PublicSenderAccount['status'], string> = {
      disconnected: 'Chưa kết nối tài khoản',
      connecting: 'Đang chờ hoàn tất kết nối',
      connected: 'Đã kết nối',
      error: acc.lastError ? `Lỗi kết nối: ${acc.lastError}` : 'Tài khoản đang lỗi kết nối',
      expired: 'Phiên xác thực đã hết hạn',
    };
    return {
      eligible: false,
      reason: labelMap[acc.status] || 'Tài khoản chưa sẵn sàng',
      remainingToday,
      remainingCampaign,
    };
  }

  if (acc.rateLimitedUntil) {
    const untilMs = Date.parse(acc.rateLimitedUntil);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      const waitSec = Math.ceil((untilMs - nowMs) / 1000);
      return {
        eligible: false,
        reason: `Đang tạm nghỉ do giới hạn nhà cung cấp (còn ${waitSec}s)`,
        remainingToday,
        remainingCampaign,
      };
    }
  }

  if (remainingToday <= 0) {
    return {
      eligible: false,
      reason: `Đã đạt hạn mức ngày (${sentToday}/${op.dailyLimit})`,
      remainingToday: 0,
      remainingCampaign,
    };
  }

  if (remainingCampaign <= 0) {
    return {
      eligible: false,
      reason: `Đã đạt hạn mức lần gửi (${op.maxPerCampaign})`,
      remainingToday,
      remainingCampaign: 0,
    };
  }

  return { eligible: true, remainingToday, remainingCampaign };
}

export function buildOrchestrationPlan(opts: {
  totalRecipients: number;
  strategy: DispatchStrategy;
  singleAccountId?: string;
  accounts: PublicSenderAccount[];
  dailyUsageByAccountId?: Record<string, number>;
  campaignSentByAccountId?: Record<string, number>;
  nowMs?: number;
  gmailSessionConnected?: boolean;
}): OrchestrationPlan {
  const nowMs = opts.nowMs ?? Date.now();
  const totalRecipients = Math.max(0, Math.floor(opts.totalRecipients));
  const ordered = [...opts.accounts].sort((a, b) => {
    const pDiff = (a.priorityOrder || 999) - (b.priorityOrder || 999);
    if (pDiff !== 0) return pDiff;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.email.localeCompare(b.email);
  });

  const warnings: string[] = [];
  const candidateAccounts =
    opts.strategy === 'single' && opts.singleAccountId
      ? ordered.filter((a) => a.id === opts.singleAccountId)
      : ordered;

  const evals = candidateAccounts.map((acc) => {
    const sentTodayBefore =
      opts.dailyUsageByAccountId?.[acc.id] ?? acc.sentToday ?? 0;
    const alreadySentInCampaign = opts.campaignSentByAccountId?.[acc.id] ?? 0;
    const ev = evaluateAccountEligibility(acc, {
      sentToday: sentTodayBefore,
      alreadySentInCampaign,
      nowMs,
      gmailSessionConnected: opts.gmailSessionConnected,
    });
    const op = normalizeAccountOperationalConfig(acc, acc.priorityOrder);
    return {
      acc,
      op,
      sentTodayBefore,
      ev,
      planned: 0,
    };
  });

  if (opts.strategy === 'single' && opts.singleAccountId && evals.length === 0) {
    warnings.push('Tài khoản đã chọn không tồn tại trong danh sách cấu hình.');
  }

  const eligibleEntries = evals.filter((e) => e.ev.eligible);
  for (const e of evals) {
    if (!e.ev.eligible && e.ev.reason) {
      warnings.push(`${e.acc.displayName} (${e.acc.email}): ${e.ev.reason}`);
    }
  }

  // Deterministic pre-send simulation of how the backend dispatcher will allocate recipients
  let remainingToAssign = totalRecipients;
  const capacityLeft = eligibleEntries.map((e) =>
    Math.min(e.ev.remainingToday, e.ev.remainingCampaign)
  );

  if (opts.strategy === 'remaining_quota' || opts.strategy === 'single') {
    // Remaining-quota strategy prioritizes active eligible accounts ordered by highest remaining capacity / priority
    const sortedIndices = eligibleEntries
      .map((_, idx) => idx)
      .sort((a, b) => {
        if (opts.strategy === 'remaining_quota') {
          const remDiff = capacityLeft[b] - capacityLeft[a];
          if (remDiff !== 0) return remDiff;
        }
        return (
          eligibleEntries[a].op.priorityOrder - eligibleEntries[b].op.priorityOrder
        );
      });

    for (const idx of sortedIndices) {
      if (remainingToAssign <= 0) break;
      const take = Math.min(remainingToAssign, capacityLeft[idx]);
      eligibleEntries[idx].planned += take;
      capacityLeft[idx] -= take;
      remainingToAssign -= take;
    }
  } else {
    // Round-robin: A -> B -> C -> A -> B -> C, skipping exhausted accounts
    let cursor = 0;
    while (remainingToAssign > 0) {
      let assignedAny = false;
      for (let step = 0; step < eligibleEntries.length; step += 1) {
        const idx = (cursor + step) % eligibleEntries.length;
        if (capacityLeft[idx] > 0) {
          eligibleEntries[idx].planned += 1;
          capacityLeft[idx] -= 1;
          remainingToAssign -= 1;
          cursor = (idx + 1) % eligibleEntries.length;
          assignedAny = true;
          break;
        }
      }
      if (!assignedAny) break;
    }
  }

  const allocatedCount = totalRecipients - remainingToAssign;
  const unallocatedCount = remainingToAssign;

  if (eligibleEntries.length === 0 && totalRecipients > 0) {
    warnings.push(
      'Hiện không có tài khoản nào đang kết nối, hoạt động và còn hạn mức gửi trong ngày.'
    );
  } else if (unallocatedCount > 0) {
    warnings.push(
      `Tổng hạn mức khả dụng hôm nay chỉ đủ gửi ${allocatedCount}/${totalRecipients} email. Còn ${unallocatedCount} email chưa thể phân bổ trong ngày.`
    );
  }

  let estimatedBatches = 0;
  let estimatedDurationSec = 0;
  for (const e of eligibleEntries) {
    if (e.planned <= 0) continue;
    const batchesForAcc = Math.ceil(e.planned / e.op.emailsPerBatch);
    estimatedBatches += batchesForAcc;
    const emailWaitSec = Math.max(0, e.planned - 1) * e.op.emailDelaySec;
    const cooldownCount = Math.max(0, batchesForAcc - 1);
    const batchWaitSec = cooldownCount * e.op.batchCooldownSec;
    estimatedDurationSec = Math.max(estimatedDurationSec, emailWaitSec + batchWaitSec);
  }

  const accounts: OrchestrationAccountAllocation[] = evals.map((e) => ({
    accountId: e.acc.id,
    displayName: e.acc.displayName,
    email: e.acc.email,
    provider: e.acc.provider,
    providerSubtype: e.op.providerSubtype,
    authMode: e.acc.authMode,
    priorityOrder: e.op.priorityOrder,
    status: e.acc.status,
    isActive: e.op.isActive,
    eligible: e.ev.eligible,
    excludedReason: e.ev.reason,
    dailyLimit: e.op.dailyLimit,
    maxPerCampaign: e.op.maxPerCampaign,
    sentTodayBefore: e.sentTodayBefore,
    remainingTodayBefore: e.ev.remainingToday,
    plannedSendCount: e.planned,
    projectedSentTodayAfter: e.sentTodayBefore + e.planned,
    projectedRemainingTodayAfter: Math.max(0, e.ev.remainingToday - e.planned),
    emailsPerBatch: e.op.emailsPerBatch,
    emailDelaySec: e.op.emailDelaySec,
    batchCooldownSec: e.op.batchCooldownSec,
    accountSwitchDelaySec: e.op.accountSwitchDelaySec,
  }));

  return {
    strategy: opts.strategy,
    totalRecipients,
    eligibleAccountCount: eligibleEntries.length,
    allocatedCount,
    unallocatedCount,
    estimatedBatches,
    estimatedDurationSec: Math.round(estimatedDurationSec),
    accounts,
    warnings,
    disclaimer: ADMIN_QUOTA_DISCLAIMER,
  };
}
