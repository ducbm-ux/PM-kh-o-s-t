import type { ColumnMapping, Recipient } from '../types/survey';

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;

export function normalizeEmail(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase().replace(/\s+/g, '');
}

export function isValidEmailAddress(email: string): boolean {
  const normalized = normalizeEmail(email);
  if (!normalized || normalized.length > 200) return false;
  return EMAIL_REGEX.test(normalized);
}

export function normalizeVietnameseName(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function stripVietnameseDiacritics(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function normalizeHeaderKey(header: string): string {
  return stripVietnameseDiacritics(normalizeVietnameseName(header)).replace(/[^a-z0-9]/g, '');
}

export function autoMapColumns(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};

  for (const header of headers) {
    const key = normalizeHeaderKey(header);
    if (!key) continue;

    if (!mapping.stt && (key === 'stt' || key === 'sothutu' || key === 'no' || key === 'index')) {
      mapping.stt = header;
      continue;
    }
    if (
      !mapping.email &&
      (key.includes('email') || key.includes('thudientu') || key === 'mail' || key.includes('diachiemail'))
    ) {
      mapping.email = header;
      continue;
    }
    if (
      !mapping.fullName &&
      (key.includes('hovaten') ||
        key === 'hoten' ||
        key === 'ten' ||
        key === 'fullname' ||
        key === 'name' ||
        key.includes('nguoinhan') ||
        key.includes('nguoidanhgia'))
    ) {
      mapping.fullName = header;
      continue;
    }
    if (
      !mapping.department &&
      (key.includes('donvi') ||
        key.includes('khoa') ||
        key.includes('phong') ||
        key.includes('bomon') ||
        key.includes('coquan') ||
        key.includes('tochuc') ||
        key.includes('department') ||
        key.includes('unit'))
    ) {
      mapping.department = header;
      continue;
    }
    if (
      !mapping.group &&
      (key.includes('nhom') || key.includes('doituong') || key.includes('group') || key.includes('phanloai'))
    ) {
      mapping.group = header;
      continue;
    }
    if (
      !mapping.respondedAt &&
      (key.includes('thoigian') || key.includes('timestamp') || key.includes('ngayphanhoi') || key.includes('submitted'))
    ) {
      mapping.respondedAt = header;
      continue;
    }
    if (!mapping.notes && (key.includes('ghichu') || key.includes('note') || key.includes('remark'))) {
      mapping.notes = header;
    }
  }

  return mapping;
}

export interface ParsedRecipientRow {
  rowIndex: number;
  stt: number;
  fullName: string;
  email: string;
  department: string;
  group: string;
  notes: string;
  status: 'valid' | 'invalid' | 'duplicate';
  errorReason: string;
}

export interface RecipientImportValidationResult {
  validRows: ParsedRecipientRow[];
  invalidRows: ParsedRecipientRow[];
  duplicateRows: ParsedRecipientRow[];
  allPreviewRows: ParsedRecipientRow[];
}

export function validateAndNormalizeRecipients(
  rawRows: Record<string, unknown>[],
  mapping: ColumnMapping,
  existingRecipients: Pick<Recipient, 'email'>[]
): RecipientImportValidationResult {
  const existingEmailSet = new Set(
    existingRecipients.map((r) => normalizeEmail(r.email)).filter(Boolean)
  );
  const seenInFile = new Set<string>();

  const validRows: ParsedRecipientRow[] = [];
  const invalidRows: ParsedRecipientRow[] = [];
  const duplicateRows: ParsedRecipientRow[] = [];
  const allPreviewRows: ParsedRecipientRow[] = [];

  rawRows.forEach((raw, idx) => {
    const sttRaw = mapping.stt ? raw[mapping.stt] : undefined;
    const sttParsed = Number(sttRaw);
    const stt = Number.isFinite(sttParsed) && sttParsed > 0 ? sttParsed : idx + 1;

    const fullName = mapping.fullName ? String(raw[mapping.fullName] ?? '').trim().replace(/\s+/g, ' ') : '';
    const email = mapping.email ? normalizeEmail(raw[mapping.email]) : '';
    const department = mapping.department ? String(raw[mapping.department] ?? '').trim() : '';
    const group = mapping.group ? String(raw[mapping.group] ?? '').trim() : '';
    const notes = mapping.notes ? String(raw[mapping.notes] ?? '').trim() : '';

    // Skip completely blank trailing lines
    if (!fullName && !email && !department && !group && !notes) {
      return;
    }

    const errors: string[] = [];
    if (!fullName) {
      errors.push('Thiếu họ và tên');
    }
    if (!email) {
      errors.push('Thiếu địa chỉ email');
    } else if (!isValidEmailAddress(email)) {
      errors.push('Email không đúng định dạng');
    }

    if (errors.length > 0) {
      const row: ParsedRecipientRow = {
        rowIndex: idx + 1,
        stt,
        fullName,
        email,
        department,
        group,
        notes,
        status: 'invalid',
        errorReason: errors.join('; '),
      };
      invalidRows.push(row);
      allPreviewRows.push(row);
      return;
    }

    if (existingEmailSet.has(email) || seenInFile.has(email)) {
      const row: ParsedRecipientRow = {
        rowIndex: idx + 1,
        stt,
        fullName,
        email,
        department,
        group,
        notes,
        status: 'duplicate',
        errorReason: existingEmailSet.has(email)
          ? 'Email đã tồn tại trong kỳ khảo sát'
          : 'Email bị trùng lặp trong file tải lên',
      };
      duplicateRows.push(row);
      allPreviewRows.push(row);
      return;
    }

    seenInFile.add(email);
    const row: ParsedRecipientRow = {
      rowIndex: idx + 1,
      stt,
      fullName,
      email,
      department,
      group,
      notes,
      status: 'valid',
      errorReason: '',
    };
    validRows.push(row);
    allPreviewRows.push(row);
  });

  return { validRows, invalidRows, duplicateRows, allPreviewRows };
}
