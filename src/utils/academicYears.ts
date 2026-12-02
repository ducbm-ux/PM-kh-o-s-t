import type { AcademicYear, Campaign, Recipient, SystemConfig } from '../types/survey';

/**
 * Resolves the active Academic Year on startup:
 * - Always picks the year marked `isDefault: true` first.
 * - Never defaults to "all academic years".
 * - Falls back to the first `active` year, then the first year in the list.
 */
export function resolveDefaultAcademicYearId(years: AcademicYear[]): string {
  if (years.length === 0) return '';
  const flaggedDefault = years.find((y) => y.isDefault);
  if (flaggedDefault) return flaggedDefault.id;
  const firstActive = years.find((y) => y.status === 'active');
  if (firstActive) return firstActive.id;
  return years[0].id;
}

export function validateAcademicYearInput(
  input: Pick<AcademicYear, 'id' | 'code' | 'name' | 'startDate' | 'endDate'>,
  existingYears: AcademicYear[]
): string | null {
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code) return 'Vui lòng nhập Mã năm học (VD: NH-2026-2027).';
  if (!name) return 'Vui lòng nhập Tên năm học (VD: 2026–2027).';
  if (!input.startDate || !input.endDate) {
    return 'Vui lòng chọn đầy đủ ngày bắt đầu và ngày kết thúc năm học.';
  }
  if (input.endDate < input.startDate) {
    return 'Ngày kết thúc năm học phải lớn hơn hoặc bằng ngày bắt đầu.';
  }
  const dupCode = existingYears.find(
    (y) => y.id !== input.id && y.code.trim().toLowerCase() === code.toLowerCase()
  );
  if (dupCode) {
    return `Mã năm học "${code}" đã tồn tại.`;
  }
  const dupName = existingYears.find(
    (y) => y.id !== input.id && y.name.trim().toLowerCase() === name.toLowerCase()
  );
  if (dupName) {
    return `Tên năm học "${name}" đã tồn tại.`;
  }
  return null;
}

export function canDeleteAcademicYear(
  academicYearId: string,
  campaigns: Campaign[]
): { allowed: boolean; dependentCount: number; reason?: string } {
  const dependent = campaigns.filter((c) => c.academicYearId === academicYearId);
  if (dependent.length > 0) {
    return {
      allowed: false,
      dependentCount: dependent.length,
      reason: `Không thể xóa năm học này vì đang có ${dependent.length} kỳ lấy ý kiến liên quan. Vui lòng chuyển hoặc xóa các kỳ lấy ý kiến phụ thuộc trước.`,
    };
  }
  return { allowed: true, dependentCount: 0 };
}

export function filterCampaignsByAcademicYear(
  campaigns: Campaign[],
  academicYearId: string
): Campaign[] {
  if (!academicYearId) return campaigns;
  return campaigns.filter((c) => c.academicYearId === academicYearId);
}

export interface BackupRestorePlan {
  newAcademicYears: AcademicYear[];
  skippedAcademicYears: AcademicYear[];
  newCampaigns: Campaign[];
  skippedCampaigns: Campaign[];
  newRecipientsByCampaign: Record<string, Recipient[]>;
  skippedRecipientsCount: number;
  hasSystemConfig: boolean;
}

export function planSafeBackupRestore(
  payload: {
    systemConfig?: SystemConfig;
    academicYears?: AcademicYear[];
    campaigns?: Campaign[];
    recipientsByCampaign?: Record<string, Recipient[]>;
  },
  existingAcademicYears: AcademicYear[],
  existingCampaigns: Campaign[],
  existingRecipientsByCampaign: Record<string, Recipient[]>
): BackupRestorePlan {
  const existingYearIds = new Set(existingAcademicYears.map((y) => y.id));
  const existingCampaignIds = new Set(existingCampaigns.map((c) => c.id));

  const newAcademicYears: AcademicYear[] = [];
  const skippedAcademicYears: AcademicYear[] = [];
  for (const y of payload.academicYears ?? []) {
    if (!y?.id) continue;
    if (existingYearIds.has(y.id)) {
      skippedAcademicYears.push(y);
    } else {
      newAcademicYears.push(y);
    }
  }

  const newCampaigns: Campaign[] = [];
  const skippedCampaigns: Campaign[] = [];
  const newRecipientsByCampaign: Record<string, Recipient[]> = {};
  let skippedRecipientsCount = 0;

  for (const c of payload.campaigns ?? []) {
    if (!c?.id) continue;
    if (existingCampaignIds.has(c.id)) {
      skippedCampaigns.push(c);
    } else {
      newCampaigns.push(c);
    }

    const incomingRecs = payload.recipientsByCampaign?.[c.id] ?? [];
    const existingRecIds = new Set(
      (existingRecipientsByCampaign[c.id] ?? []).map((r) => r.id)
    );
    const toAdd: Recipient[] = [];
    for (const r of incomingRecs) {
      if (!r?.id) continue;
      if (existingRecIds.has(r.id)) {
        skippedRecipientsCount += 1;
      } else {
        toAdd.push(r);
      }
    }
    if (toAdd.length > 0) {
      newRecipientsByCampaign[c.id] = toAdd;
    }
  }

  return {
    newAcademicYears,
    skippedAcademicYears,
    newCampaigns,
    skippedCampaigns,
    newRecipientsByCampaign,
    skippedRecipientsCount,
    hasSystemConfig: Boolean(payload.systemConfig),
  };
}
