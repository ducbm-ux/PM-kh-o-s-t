import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoMapColumns,
  isValidEmailAddress,
  normalizeEmail,
  normalizeVietnameseName,
  validateAndNormalizeRecipients,
} from './validation';
import { renderEmailTemplate } from './personalization';
import {
  filterEligibleReminderRecipients,
  reconcileSurveyResponses,
  verifyBeforeReminderSend,
} from './reconciliation';
import { computeCampaignMetrics } from './statistics';
import {
  canDeleteAcademicYear,
  filterCampaignsByAcademicYear,
  planSafeBackupRestore,
  resolveDefaultAcademicYearId,
  validateAcademicYearInput,
} from './academicYears';
import { createSeedAcademicYears, createSeedCampaigns } from './seedData';
import {
  SETTINGS_SUBMENU_KEYS,
  canDeleteAcademicYearByRole,
  canDeleteCampaign,
  canEditCampaign,
  canEditRecipients,
  canManageAcademicYears,
  canManageSenderEmailAccount,
  canManageSystemAndFirebaseConfig,
  canSetDefaultAcademicYear,
  isSettingsSubMenu,
  resolveSettingsMenuOpen,
} from './permissions';
import {
  OUTLOOK_LEAST_PRIVILEGE_SCOPES,
  buildMicrosoftAuthorizeUrl,
  buildMicrosoftGraphSendMailPayload,
  classifyMicrosoftGraphError,
  deduplicateBatchRecipients,
  filterAccountsByProvider,
  resolveEffectiveSenderAccount,
  toPublicSenderAccount,
  validateOutlookAccountInput,
  type ServerSenderAccountRecord,
} from './emailProviders';
import type { AcademicYear, Campaign, EmailTemplateConfig, PublicSenderAccount, Recipient } from '../types/survey';

const makeRecipient = (overrides: Partial<Recipient>): Recipient => ({
  id: overrides.id ?? 'r1',
  campaignId: 'c1',
  ownerId: 'u1',
  stt: overrides.stt ?? 1,
  fullName: overrides.fullName ?? 'Nguyễn Văn An',
  email: overrides.email ?? 'an.nv@hup.edu.vn',
  isValidEmail: overrides.isValidEmail ?? true,
  department: overrides.department ?? 'Khoa Dược học',
  group: overrides.group ?? 'Giảng viên',
  notes: '',
  sendStatus1: overrides.sendStatus1 ?? 'sent',
  openStatus: overrides.openStatus ?? 'unknown',
  responseStatus: overrides.responseStatus ?? 'not_responded',
  reminderStatus: overrides.reminderStatus ?? 'not_due',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...overrides,
});

test('email & Vietnamese name normalization + Excel auto-mapping', () => {
  assert.equal(normalizeEmail('  An.NV@HUP.edu.vn '), 'an.nv@hup.edu.vn');
  assert.equal(isValidEmailAddress('an.nv@hup.edu.vn'), true);
  assert.equal(isValidEmailAddress('invalid-email@'), false);
  assert.equal(normalizeVietnameseName('  Nguyễn   Thị   Bình '), 'nguyễn thị bình');

  const mapping = autoMapColumns(['STT', 'Họ và tên', 'Địa chỉ Email', 'Đơn vị công tác', 'Nhóm đối tượng']);
  assert.equal(mapping.stt, 'STT');
  assert.equal(mapping.fullName, 'Họ và tên');
  assert.equal(mapping.email, 'Địa chỉ Email');
  assert.equal(mapping.department, 'Đơn vị công tác');
  assert.equal(mapping.group, 'Nhóm đối tượng');
});

test('recipient Excel import detects invalid, duplicate, and valid rows', () => {
  const rows = [
    { 'Họ và tên': 'Nguyễn Văn A', Email: 'a@hup.edu.vn', 'Đơn vị': 'Khoa A' },
    { 'Họ và tên': 'Trần Thị B', Email: 'a@hup.edu.vn', 'Đơn vị': 'Khoa B' },
    { 'Họ và tên': '', Email: 'missingname@hup.edu.vn', 'Đơn vị': 'Khoa C' },
    { 'Họ và tên': 'Lê Văn C', Email: 'bad-email', 'Đơn vị': 'Khoa D' },
    { 'Họ và tên': 'Phạm Thị D', Email: 'existing@hup.edu.vn', 'Đơn vị': 'Khoa E' },
  ];
  const res = validateAndNormalizeRecipients(
    rows,
    { fullName: 'Họ và tên', email: 'Email', department: 'Đơn vị' },
    [{ email: 'existing@hup.edu.vn' }]
  );
  assert.equal(res.validRows.length, 1);
  assert.equal(res.duplicateRows.length, 2);
  assert.equal(res.invalidRows.length, 2);
});

test('email personalization replaces all variables and escapes HTML injection', () => {
  const template: EmailTemplateConfig = {
    senderName: 'Phòng ĐBCL',
    senderEmail: 'dbcl@hup.edu.vn',
    subject: 'Mời khảo sát: {{ten_ky_khao_sat}} - {{ho_ten}}',
    htmlBody: '<p>Kính gửi {{ho_ten}} ({{email}}) tại {{don_vi}}, truy cập {{link_khao_sat}}</p>',
    signatureHtml: '<p>Trân trọng, {{ten_nguoi_gui}}</p>',
  };
  const campaign: Pick<Campaign, 'name' | 'surveyUrl'> = {
    name: 'Khảo sát SV 2026',
    surveyUrl: 'https://forms.example.com/sv2026',
  };
  const rendered = renderEmailTemplate(
    template,
    { fullName: 'Lê <script>alert(1)</script> Minh', email: 'minh@hup.edu.vn', department: 'Bộ môn Bào chế' },
    campaign
  );
  assert.equal(rendered.to, 'minh@hup.edu.vn');
  assert.ok(rendered.subject.includes('Khảo sát SV 2026'));
  assert.ok(!rendered.html.includes('<script>'));
  assert.ok(rendered.html.includes('Bộ môn Bào chế'));
  assert.ok(rendered.html.includes('https://forms.example.com/sv2026'));
});

test('reconciliation handles email priority, unique name match, ambiguous name -> manual_check, and preserves manualVerified', () => {
  const recipients: Recipient[] = [
    makeRecipient({ id: 'r1', fullName: 'Nguyễn Văn An', email: 'an1@hup.edu.vn' }),
    makeRecipient({ id: 'r2', fullName: 'Trần Thị Bình', email: 'binh1@hup.edu.vn' }),
    makeRecipient({ id: 'r3', fullName: 'Trần Thị Bình', email: 'binh2@hup.edu.vn' }),
    makeRecipient({ id: 'r4', fullName: 'Lê Hoàng Cường', email: 'cuong@hup.edu.vn' }),
    makeRecipient({
      id: 'r5',
      fullName: 'Phạm Minh Đức',
      email: 'duc@hup.edu.vn',
      responseStatus: 'responded',
      manualVerified: true,
    }),
  ];

  const responseRows = [
    { Email: '  AN1@HUP.EDU.VN ', 'Họ tên': 'Nguyễn Văn An', 'Thời gian': '2026-11-20T09:00:00Z' },
    { Email: 'AN1@HUP.EDU.VN', 'Họ tên': 'Nguyễn Văn An', 'Thời gian': '2026-11-20T09:05:00Z' },
    { Email: '', 'Họ tên': 'Trần Thị Bình' },
    { Email: '', 'Họ tên': 'Lê Hoàng Cường' },
    { Email: 'ngoai@gmail.com', 'Họ tên': 'Người Ngoài Danh Sách' },
  ];

  const result = reconcileSurveyResponses(recipients, responseRows, {
    email: 'Email',
    fullName: 'Họ tên',
    respondedAt: 'Thời gian',
  });

  const byId = Object.fromEntries(result.updatedRecipients.map((r) => [r.id, r]));
  assert.equal(byId.r1.responseStatus, 'responded');
  assert.equal(byId.r2.responseStatus, 'manual_check');
  assert.equal(byId.r3.responseStatus, 'manual_check');
  assert.equal(byId.r4.responseStatus, 'responded');
  assert.equal(byId.r5.responseStatus, 'responded');
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.unlistedCount, 1);
  assert.equal(result.matchedCount, 3);
  assert.equal(result.manualCheckCount, 2);
});

test('reminder filtering & pre-send check exclude responded, manual_check, failed Round 1, and already-reminded', () => {
  const recipients: Recipient[] = [
    makeRecipient({ id: 'r1', sendStatus1: 'sent', responseStatus: 'not_responded' }),
    makeRecipient({ id: 'r2', sendStatus1: 'sent', responseStatus: 'responded' }),
    makeRecipient({ id: 'r3', sendStatus1: 'sent', responseStatus: 'manual_check' }),
    makeRecipient({ id: 'r4', sendStatus1: 'failed', responseStatus: 'not_responded' }),
    makeRecipient({ id: 'r5', sendStatus1: 'sent', responseStatus: 'not_responded', reminderStatus: 'not_responded_after' }),
  ];

  const filtered = filterEligibleReminderRecipients(recipients);
  assert.deepEqual(filtered.eligibleForReminder.map((r) => r.id), ['r1', 'r5']);
  assert.deepEqual(filtered.alreadyResponded.map((r) => r.id), ['r2']);
  assert.deepEqual(filtered.manualCheckNeeded.map((r) => r.id), ['r3']);
  assert.deepEqual(filtered.failedRound1.map((r) => r.id), ['r4']);

  const latest = [
    makeRecipient({ id: 'r1', sendStatus1: 'sent', responseStatus: 'responded' }),
    makeRecipient({ id: 'r5', sendStatus1: 'sent', responseStatus: 'not_responded', reminderStatus: 'not_responded_after' }),
  ];
  const verified = verifyBeforeReminderSend(latest, ['r1', 'r5']);
  assert.equal(verified.approvedRecipients.length, 0);
  assert.equal(verified.excludedRecipients.length, 2);
});

test('campaign metrics follow exact prompt formulas', () => {
  const recipients: Recipient[] = [
    makeRecipient({ id: 'r1', isValidEmail: true, sendStatus1: 'sent', openStatus: 'opened', responseStatus: 'responded' }),
    makeRecipient({ id: 'r2', isValidEmail: true, sendStatus1: 'sent', openStatus: 'unknown', responseStatus: 'responded', reminderStatus: 'responded_after' }),
    makeRecipient({ id: 'r3', isValidEmail: true, sendStatus1: 'sent', openStatus: 'not_recorded', responseStatus: 'not_responded', reminderStatus: 'not_responded_after' }),
    makeRecipient({ id: 'r4', isValidEmail: true, sendStatus1: 'failed', openStatus: 'unknown', responseStatus: 'not_responded' }),
    makeRecipient({ id: 'r5', isValidEmail: false, sendStatus1: 'unsent', openStatus: 'unknown', responseStatus: 'not_responded' }),
  ];

  const m = computeCampaignMetrics(recipients);
  assert.equal(m.totalRecipients, 5);
  assert.equal(m.validEmailCount, 4);
  assert.equal(m.sentSuccess1, 3);
  assert.equal(m.sentFailed1, 1);
  assert.equal(m.respondedCount, 2);
  assert.equal(m.sendSuccessRate, 75.0);
  assert.equal(m.responseRate, 50.0);
  assert.equal(m.respondedBeforeReminderCount, 1);
  assert.equal(m.respondedAfterReminderCount, 1);
  assert.equal(m.reminderSentSuccessCount, 2);
  assert.equal(m.additionalResponseRateAfterReminder, 50.0);
});

test('academic year selection, deletion guard, filtering, and safe backup restore', () => {
  const years = createSeedAcademicYears();
  const { campaigns, recipientsByCampaign } = createSeedCampaigns();

  assert.equal(resolveDefaultAcademicYearId(years), 'ny-2026-2027');

  const delBlocked = canDeleteAcademicYear('ny-2026-2027', campaigns);
  assert.equal(delBlocked.allowed, false);
  assert.equal(delBlocked.dependentCount, 2);

  const delAllowed = canDeleteAcademicYear('ny-empty', campaigns);
  assert.equal(delAllowed.allowed, true);

  const campaigns2026 = filterCampaignsByAcademicYear(campaigns, 'ny-2026-2027');
  assert.equal(campaigns2026.length, 2);
  const campaigns2025 = filterCampaignsByAcademicYear(campaigns, 'ny-2025-2026');
  assert.equal(campaigns2025.length, 1);
  assert.equal(campaigns2025[0].code, 'KS-2025-01');

  const validationErr = validateAcademicYearInput(
    {
      id: 'ny-new',
      code: 'NH-2026-2027',
      name: '2026–2027',
      startDate: '2026-09-01',
      endDate: '2027-06-30',
    },
    years
  );
  assert.ok(validationErr);

  const extraYear: AcademicYear = {
    ...years[0],
    id: 'ny-2027-2028',
    code: 'NH-2027-2028',
    name: '2027–2028',
    isDefault: false,
  };
  const plan = planSafeBackupRestore(
    {
      academicYears: [years[0], extraYear],
      campaigns: [campaigns[0], { ...campaigns[0], id: 'ky-new-2027', academicYearId: 'ny-2027-2028' }],
      recipientsByCampaign: {
        [campaigns[0].id]: recipientsByCampaign[campaigns[0].id],
        'ky-new-2027': [makeRecipient({ id: 'r-new-1', campaignId: 'ky-new-2027' })],
      },
    },
    years,
    campaigns,
    recipientsByCampaign
  );
  assert.equal(plan.skippedAcademicYears.length, 1);
  assert.equal(plan.newAcademicYears.length, 1);
  assert.equal(plan.skippedCampaigns.length, 1);
  assert.equal(plan.newCampaigns.length, 1);
  assert.equal(plan.newRecipientsByCampaign['ky-new-2027']?.length, 1);
  assert.equal(plan.skippedRecipientsCount, recipientsByCampaign[campaigns[0].id].length);
});

test('Settings parent menu grouping, auto-expand, and strict RBAC rules', () => {
  assert.deepEqual([...SETTINGS_SUBMENU_KEYS], [
    'academic_years',
    'campaigns',
    'recipients',
    'settings',
  ]);
  assert.equal(isSettingsSubMenu('academic_years'), true);
  assert.equal(isSettingsSubMenu('campaigns'), true);
  assert.equal(isSettingsSubMenu('recipients'), true);
  assert.equal(isSettingsSubMenu('settings'), true);
  assert.equal(isSettingsSubMenu('dashboard'), false);
  assert.equal(isSettingsSubMenu('compose_send'), false);

  assert.equal(resolveSettingsMenuOpen(false, 'campaigns'), true);
  assert.equal(resolveSettingsMenuOpen(false, 'academic_years'), true);
  assert.equal(resolveSettingsMenuOpen(false, 'dashboard'), false);
  assert.equal(resolveSettingsMenuOpen(true, 'dashboard'), true);

  const adminCtx = { isAuthenticated: true, role: 'admin' as const, uid: 'admin-1' };
  const userCtx = { isAuthenticated: true, role: 'user' as const, uid: 'user-1' };

  assert.equal(canManageAcademicYears(adminCtx), true);
  assert.equal(canSetDefaultAcademicYear(adminCtx), true);
  assert.equal(canDeleteAcademicYearByRole(adminCtx), true);
  assert.equal(canManageSystemAndFirebaseConfig(adminCtx), true);
  assert.equal(canManageSenderEmailAccount(adminCtx), true);

  assert.equal(canManageAcademicYears(userCtx), false);
  assert.equal(canSetDefaultAcademicYear(userCtx), false);
  assert.equal(canDeleteAcademicYearByRole(userCtx), false);
  assert.equal(canManageSystemAndFirebaseConfig(userCtx), false);
  assert.equal(canManageSenderEmailAccount(userCtx), false);

  const ownDraft = { ownerId: 'user-1', collaboratorUids: [], status: 'draft' as const };
  const ownActive = { ownerId: 'user-1', collaboratorUids: [], status: 'active' as const };
  const ownCompleted = { ownerId: 'user-1', collaboratorUids: [], status: 'completed' as const };
  const collabActive = { ownerId: 'other', collaboratorUids: ['user-1'], status: 'active' as const };
  const othersDraft = { ownerId: 'other', collaboratorUids: [], status: 'draft' as const };

  assert.equal(canEditCampaign(userCtx, ownActive), true);
  assert.equal(canEditCampaign(userCtx, collabActive), true);
  assert.equal(canEditCampaign(userCtx, ownCompleted), false);
  assert.equal(canEditCampaign(userCtx, othersDraft), false);
  assert.equal(canEditCampaign(adminCtx, othersDraft), true);
  assert.equal(canEditCampaign(adminCtx, ownCompleted), true);

  assert.equal(canDeleteCampaign(userCtx, ownDraft), true);
  assert.equal(canDeleteCampaign(userCtx, ownActive), false);
  assert.equal(canDeleteCampaign(userCtx, othersDraft), false);
  assert.equal(canDeleteCampaign(adminCtx, ownActive), true);

  assert.equal(canEditRecipients(userCtx, ownActive), true);
  assert.equal(canEditRecipients(userCtx, othersDraft), false);
  assert.equal(canEditRecipients(userCtx, ownCompleted), false);
});

test('Outlook / Microsoft 365 OAuth URL, Graph payload, error classification, secret stripping, multi-account selection & dedup', () => {
  // 1. OAuth URL uses least-privilege scopes & tenant
  const authUrl = buildMicrosoftAuthorizeUrl({
    tenantId: 'organizations',
    clientId: '11111111-2222-3333-4444-555555555555',
    redirectUri: 'https://example.run.app/api/oauth/microsoft/callback',
    state: 'rand_state_123',
    loginHint: 'dbcl@hup.edu.vn',
  });
  const parsedUrl = new URL(authUrl);
  assert.equal(parsedUrl.origin, 'https://login.microsoftonline.com');
  assert.ok(parsedUrl.pathname.startsWith('/organizations/oauth2/v2.0/authorize'));
  assert.equal(parsedUrl.searchParams.get('scope'), OUTLOOK_LEAST_PRIVILEGE_SCOPES.join(' '));
  assert.equal(parsedUrl.searchParams.get('state'), 'rand_state_123');
  assert.equal(parsedUrl.searchParams.get('login_hint'), 'dbcl@hup.edu.vn');

  // 2. Microsoft Graph sendMail payload formats single recipient HTML + fileAttachment cleanly
  const payload = buildMicrosoftGraphSendMailPayload({
    to: 'sv01@hup.edu.vn',
    subject: 'Mời khảo sát',
    html: '<p>Xin chào</p>',
    attachments: [
      {
        filename: 'HuongDan.pdf',
        contentBase64: 'JVBERi0xLjQ=',
        contentType: 'application/pdf',
      },
    ],
  });
  assert.equal(payload.message.body.contentType, 'HTML');
  assert.equal(payload.message.toRecipients.length, 1);
  assert.equal(payload.message.toRecipients[0].emailAddress.address, 'sv01@hup.edu.vn');
  assert.equal(payload.message.attachments?.[0]['@odata.type'], '#microsoft.graph.fileAttachment');
  assert.equal(payload.message.attachments?.[0].name, 'HuongDan.pdf');
  assert.equal(payload.saveToSentItems, true);

  // 3. Error classification (401 expired, 403 scope, 429 throttle, 400 invalid recipient)
  const err401 = classifyMicrosoftGraphError(401, {
    error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' },
  });
  assert.equal(err401.category, 'expired');
  assert.equal(err401.shouldMarkExpired, true);

  const err403 = classifyMicrosoftGraphError(403, {
    error: { code: 'ErrorAccessDenied', message: 'Access is denied.' },
  });
  assert.equal(err403.category, 'insufficient_permissions');
  assert.ok(err403.userMessage.includes('Mail.Send'));

  const err429 = classifyMicrosoftGraphError(
    429,
    { error: { code: 'ApplicationThrottled', message: 'Application is over its Mail.Send limit.' } },
    '12'
  );
  assert.equal(err429.category, 'rate_limited');
  assert.equal(err429.retryAfterSec, 12);

  // 4. Secret stripping never returns clientSecret, accessToken, refreshToken, or smtpPassword
  const serverRecord: ServerSenderAccountRecord = {
    id: 'acc_outlook_1',
    provider: 'outlook',
    authMode: 'outlook_graph',
    displayName: 'Phòng ĐBCL Outlook',
    email: 'dbcl@hup.edu.vn',
    isDefault: true,
    status: 'connected',
    tenantId: 'tenant-123',
    clientId: 'client-123',
    clientSecret: 'SUPER_SECRET_SHOULD_NOT_LEAK',
    accessToken: 'ACCESS_TOKEN_SHOULD_NOT_LEAK',
    refreshToken: 'REFRESH_TOKEN_SHOULD_NOT_LEAK',
    smtpPassword: 'SMTP_PASS_SHOULD_NOT_LEAK',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const pub = toPublicSenderAccount(serverRecord);
  const serialized = JSON.stringify(pub);
  assert.ok(!serialized.includes('SUPER_SECRET_SHOULD_NOT_LEAK'));
  assert.ok(!serialized.includes('ACCESS_TOKEN_SHOULD_NOT_LEAK'));
  assert.ok(!serialized.includes('REFRESH_TOKEN_SHOULD_NOT_LEAK'));
  assert.ok(!serialized.includes('SMTP_PASS_SHOULD_NOT_LEAK'));
  assert.equal(pub.hasClientSecret, true);

  // 5. Multi-account filtering & effective campaign account resolution
  const accounts: PublicSenderAccount[] = [
    { ...pub, id: 'acc_gmail_1', provider: 'gmail', authMode: 'gmail_oauth', email: 'dbcl@gmail.com', isDefault: false, status: 'connected' },
    { ...pub, id: 'acc_outlook_1', provider: 'outlook', authMode: 'outlook_graph', email: 'dbcl@hup.edu.vn', isDefault: true, status: 'connected' },
    { ...pub, id: 'acc_outlook_2', provider: 'outlook', authMode: 'outlook_graph', email: 'daotao@hup.edu.vn', isDefault: false, status: 'connected' },
  ];
  assert.equal(filterAccountsByProvider(accounts, 'outlook').length, 2);
  assert.equal(filterAccountsByProvider(accounts, 'gmail').length, 1);

  const perCampaign = resolveEffectiveSenderAccount(
    accounts,
    { senderAccountId: 'acc_outlook_2', senderProvider: 'outlook_graph', senderAccountEmail: 'daotao@hup.edu.vn' },
    'outlook'
  );
  assert.equal(perCampaign?.id, 'acc_outlook_2');

  const fallbackDefault = resolveEffectiveSenderAccount(accounts, {}, 'outlook');
  assert.equal(fallbackDefault?.id, 'acc_outlook_1');

  // 6. Deduplication prevents duplicate sends on repeated IDs/emails or already-dispatched IDs
  const batchDedup = deduplicateBatchRecipients(
    [
      { id: 'r1', fullName: 'A', email: 'a@hup.edu.vn', department: '' },
      { id: 'r1', fullName: 'A dup id', email: 'a2@hup.edu.vn', department: '' },
      { id: 'r2', fullName: 'A dup email', email: 'A@HUP.EDU.VN', department: '' },
      { id: 'r3', fullName: 'Already sent', email: 'r3@hup.edu.vn', department: '' },
      { id: 'r4', fullName: 'Fresh', email: 'fresh@hup.edu.vn', department: '' },
    ],
    new Set(['r3'])
  );
  assert.deepEqual(batchDedup.accepted.map((x) => x.id), ['r1', 'r4']);
  assert.deepEqual(batchDedup.skippedIds, ['r1', 'r2', 'r3']);

  // 7. Validation
  assert.ok(validateOutlookAccountInput({ displayName: '', email: 'a@b.com', clientId: 'cid', clientSecret: 'sec' }));
  assert.ok(validateOutlookAccountInput({ displayName: 'Test', email: 'bad', clientId: 'cid', clientSecret: 'sec' }));
  assert.equal(
    validateOutlookAccountInput({
      displayName: 'Test',
      email: 'dbcl@hup.edu.vn',
      tenantId: 'common',
      clientId: 'cid-123',
      hasExistingSecret: true,
    }),
    null
  );
});

