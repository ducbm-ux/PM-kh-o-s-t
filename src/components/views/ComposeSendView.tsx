import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Download,
  Eye,
  Image as ImageIcon,
  Italic,
  Link as LinkIcon,
  Mail,
  Paperclip,
  RefreshCw,
  Send,
  ShieldCheck,
  Underline,
} from 'lucide-react';
import type {
  Campaign,
  ComposeSubTab,
  DispatchJobSnapshot,
  DispatchStrategy,
  EmailAccountPublicStatus,
  EmailProviderType,
  EmailTemplateConfig,
  PermissionKey,
  PublicSenderAccount,
  Recipient,
  SenderProviderFamily,
  SystemConfig,
  UserRole,
} from '../../types/survey';
import { renderEmailTemplate, sanitizeEmailHtml } from '../../utils/personalization';
import {
  filterAccountsByProvider,
  formatEmailProviderLabel,
  getConnectionStatusMeta,
  resolveEffectiveSenderAccount,
} from '../../utils/emailProviders';
import {
  filterEligibleReminderRecipients,
  verifyBeforeReminderSend,
} from '../../utils/reconciliation';
import { exportTrackingExcel } from '../../utils/exportReports';
import {
  OpenStatusText,
  ReminderStatusText,
  ResponseStatusText,
  SendStatusText,
} from '../StatusLabel';
import { canManageSenderEmailAccount } from '../../utils/permissions';
import { apiClient, apiRequest } from '../../lib/apiClient';
import {
  MultiAccountDispatchPanel,
  OrchestrationPlanModal,
} from '../MultiAccountDispatchPanel';

interface AttachmentFile {
  filename: string;
  contentBase64: string;
  contentType: string;
  sizeBytes: number;
}

interface ComposeSendViewProps {
  campaign: Campaign | null;
  recipients: Recipient[];
  systemConfig: SystemConfig;
  isAuthenticated: boolean;
  currentUserRole: UserRole;
  userPermissions?: PermissionKey[];
  userEmail: string;
  gmailAccessToken: string | null;
  senderAccounts: PublicSenderAccount[];
  onConnectGmail?: () => Promise<void>;
  onSaveCampaignTemplates: (
    round: 1 | 2,
    template: EmailTemplateConfig
  ) => Promise<void>;
  onUpdateCampaignSender: (
    senderProvider: EmailProviderType,
    senderAccountId: string,
    senderAccountEmail: string
  ) => Promise<void>;
  onRefreshSenderAccounts: () => Promise<void>;
  onReloadCampaignData?: () => Promise<void>;
  onNavigateToSettings: () => void;
  onNavigateToTracking?: () => void;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const VARIABLES = [
  { token: '{{ho_ten}}', label: 'Họ và tên' },
  { token: '{{email}}', label: 'Email' },
  { token: '{{don_vi}}', label: 'Đơn vị' },
  { token: '{{ten_ky_khao_sat}}', label: 'Tên kỳ khảo sát' },
  { token: '{{link_khao_sat}}', label: 'Link khảo sát' },
  { token: '{{ten_nguoi_gui}}', label: 'Tên người gửi' },
];

export function ComposeSendView({
  campaign,
  recipients,
  systemConfig,
  isAuthenticated,
  currentUserRole,
  userPermissions,
  userEmail,
  gmailAccessToken,
  senderAccounts,
  onConnectGmail,
  onSaveCampaignTemplates,
  onUpdateCampaignSender,
  onRefreshSenderAccounts,
  onReloadCampaignData,
  onNavigateToSettings,
  onNavigateToTracking,
  onNotify,
}: ComposeSendViewProps) {
  const canEditSenderConfig = canManageSenderEmailAccount({
    isAuthenticated,
    role: currentUserRole,
    uid: '',
    permissions: userPermissions,
  });
  const [subTab, setSubTab] = useState<ComposeSubTab>('account');
  const [selectedProviderFamily, setSelectedProviderFamily] = useState<SenderProviderFamily>(() =>
    campaign?.senderProvider === 'outlook_graph' ? 'outlook' : 'gmail'
  );
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    campaign?.senderAccountId || ''
  );
  const [savingCampaignSender, setSavingCampaignSender] = useState(false);

  // Server email account status
  const [accountStatus, setAccountStatus] = useState<EmailAccountPublicStatus>({
    preferredProvider: 'smtp',
    smtpConfigured: false,
    smtpSenderName: systemConfig.departmentName || 'Phòng Đảm bảo chất lượng',
    smtpSenderEmail: '',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: '',
    hasSmtpPassword: false,
    gmailConnected: Boolean(gmailAccessToken),
    gmailEmail: userEmail,
  });

  const [smtpForm, setSmtpForm] = useState({
    preferredProvider: 'smtp' as EmailProviderType,
    senderName: 'Phòng Đảm bảo chất lượng',
    senderEmail: '',
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    user: '',
    password: '',
  });

  const [testRecipientEmail, setTestRecipientEmail] = useState(userEmail || '');
  const [testingConn, setTestingConn] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [savingSmtp, setSavingSmtp] = useState(false);

  // Active editor states for Round 1 & Round 2
  const [tpl1, setTpl1] = useState<EmailTemplateConfig | null>(
    campaign ? { ...campaign.templateRound1 } : null
  );
  const [tpl2, setTpl2] = useState<EmailTemplateConfig | null>(
    campaign ? { ...campaign.templateRound2 } : null
  );
  const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
  const [previewRecipientId, setPreviewRecipientId] = useState<string>('');
  const editorRef = useRef<HTMLDivElement | null>(null);

  // Batch / Orchestration state
  const [sendModeR1, setSendModeR1] = useState<
    'all' | 'unsent' | 'failed' | 'unresponded' | 'group' | 'manual'
  >('unsent');
  const [selectedGroupR1, setSelectedGroupR1] = useState('');
  const [manualSelectedIdsR1, setManualSelectedIdsR1] = useState<string[]>([]);
  const [dispatchStrategy, setDispatchStrategy] = useState<DispatchStrategy>('round_robin');
  const [singleDispatchAccountId, setSingleDispatchAccountId] = useState<string>('');
  const [scheduleAt, setScheduleAt] = useState<string>('');
  const [confirmSendModal, setConfirmSendModal] = useState<{
    round: 1 | 2;
    targets: Recipient[];
    excludedCount?: number;
  } | null>(null);

  // Reminder Round 2 state
  const [selectedIdsR2, setSelectedIdsR2] = useState<string[]>([]);
  const [trackR2Filter, setTrackR2Filter] = useState<string>('all');

  // Active server background dispatch job polling
  const [activeJob, setActiveJob] = useState<DispatchJobSnapshot | null>(null);
  const completedJobIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (campaign) {
      setTpl1({ ...campaign.templateRound1 });
      setTpl2({ ...campaign.templateRound2 });
    } else {
      setTpl1(null);
      setTpl2(null);
    }
  }, [campaign?.id]);

  // Sync selected provider family & account with campaign preference or global default
  useEffect(() => {
    if (campaign?.senderProvider === 'outlook_graph') {
      setSelectedProviderFamily('outlook');
    } else if (campaign?.senderProvider === 'gmail_oauth' || campaign?.senderProvider === 'smtp') {
      setSelectedProviderFamily('gmail');
    } else {
      const def = resolveEffectiveSenderAccount(senderAccounts, campaign);
      if (def) {
        setSelectedProviderFamily(def.provider);
      }
    }
  }, [campaign?.id, campaign?.senderProvider]);

  useEffect(() => {
    const familyAccounts = filterAccountsByProvider(senderAccounts, selectedProviderFamily);
    if (
      selectedAccountId &&
      familyAccounts.some((acc) => acc.id === selectedAccountId)
    ) {
      return;
    }
    const resolved = resolveEffectiveSenderAccount(
      senderAccounts,
      campaign,
      selectedProviderFamily
    );
    setSelectedAccountId(resolved?.id || '');
  }, [campaign?.id, campaign?.senderAccountId, selectedProviderFamily, senderAccounts]);

  useEffect(() => {
    if (userEmail && !testRecipientEmail) setTestRecipientEmail(userEmail);
  }, [userEmail]);

  useEffect(() => {
    if (!isAuthenticated) return;
    void (async () => {
      try {
        const data = await apiRequest<EmailAccountPublicStatus>('/api/email/config');
        setAccountStatus({
          ...data,
          gmailConnected: Boolean(gmailAccessToken),
          gmailEmail: userEmail,
        });
        setSmtpForm((prev) => ({
          ...prev,
          preferredProvider: data.preferredProvider === 'gmail_oauth' ? 'gmail_oauth' : 'smtp',
          senderName: data.smtpSenderName || prev.senderName,
          senderEmail:
            data.smtpSenderEmail || campaign?.senderAccountEmail || userEmail || '',
          host: data.smtpHost || 'smtp.gmail.com',
          port: data.smtpPort || 465,
          secure: data.smtpSecure ?? true,
          user: data.smtpUser || '',
        }));
      } catch {
        // Ignore transient
      }
    })();
  }, [isAuthenticated, gmailAccessToken, userEmail, campaign?.senderAccountEmail]);

  // Load latest active background dispatch job for this campaign
  useEffect(() => {
    if (!campaign?.id || !isAuthenticated) {
      setActiveJob(null);
      return;
    }
    void (async () => {
      try {
        const res = await apiClient.listDispatchJobs(campaign.id, 10);
        const preferred =
          res.jobs.find(
            (j) =>
              j.status === 'running' ||
              j.status === 'waiting' ||
              j.status === 'paused' ||
              j.status === 'recovering'
          ) || res.jobs[0] || null;
        setActiveJob(preferred);
      } catch {
        // Ignore transient
      }
    })();
  }, [campaign?.id, isAuthenticated]);

  // Poll running/waiting/recovering background dispatch job
  useEffect(() => {
    if (
      !activeJob ||
      (activeJob.status !== 'running' &&
        activeJob.status !== 'waiting' &&
        activeJob.status !== 'recovering' &&
        activeJob.status !== 'queued')
    ) {
      return;
    }
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      void (async () => {
        try {
          const data = await apiClient.getDispatchJob(activeJob.id);
          if (stopped || !data.job) return;
          setActiveJob(data.job);
          if (
            (data.job.status === 'completed' ||
              data.job.status === 'stopped' ||
              data.job.status === 'cancelled' ||
              data.job.status === 'error') &&
            !completedJobIdsRef.current.has(activeJob.id)
          ) {
            completedJobIdsRef.current.add(activeJob.id);
            stopped = true;
            clearInterval(timer);
            await Promise.all([
              onRefreshSenderAccounts(),
              onReloadCampaignData ? onReloadCampaignData() : Promise.resolve(),
            ]);
            onNotify(
              data.job.status === 'error'
                ? 'error'
                : data.job.failedCount === 0
                ? 'success'
                : 'info',
              data.job.status === 'error'
                ? `Chiến dịch gặp sự cố: ${data.job.lastError || 'Lỗi Worker'}`
                : `Hoàn tất chiến dịch gửi email Lần ${data.job.round}: ${data.job.sentCount} thành công, ${data.job.failedCount} thất bại.`
            );
          }
        } catch {
          // Keep polling on transient network error
        }
      })();
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [activeJob?.id, activeJob?.status]);

  const groups = useMemo(() => {
    const s = new Set<string>();
    recipients.forEach((r) => {
      if (r.group) s.add(r.group);
    });
    return Array.from(s);
  }, [recipients]);

  const reminderBreakdown = useMemo(
    () => filterEligibleReminderRecipients(recipients),
    [recipients]
  );

  useEffect(() => {
    setSelectedIdsR2(reminderBreakdown.eligibleForReminder.map((r) => r.id));
  }, [campaign?.id, reminderBreakdown.eligibleForReminder.length]);

  const previewTarget = useMemo(() => {
    if (recipients.length === 0) {
      return {
        fullName: 'Nguyễn Văn A (Mẫu)',
        email: 'mau@hup.edu.vn',
        department: 'Bộ môn Bào chế',
      };
    }
    return (
      recipients.find((r) => r.id === previewRecipientId) ?? recipients[0]
    );
  }, [recipients, previewRecipientId]);

  const accountsForSelectedProvider = useMemo(
    () => filterAccountsByProvider(senderAccounts, selectedProviderFamily),
    [senderAccounts, selectedProviderFamily]
  );

  const selectedSenderAccount = useMemo(
    () =>
      accountsForSelectedProvider.find((a) => a.id === selectedAccountId) ||
      accountsForSelectedProvider[0] ||
      null,
    [accountsForSelectedProvider, selectedAccountId]
  );

  const activeProvider: EmailProviderType =
    selectedProviderFamily === 'outlook'
      ? 'outlook_graph'
      : selectedSenderAccount?.authMode === 'smtp'
      ? 'smtp'
      : smtpForm.preferredProvider === 'smtp' && !selectedSenderAccount
      ? 'smtp'
      : 'gmail_oauth';

  const resolvedSenderDisplayEmail =
    selectedSenderAccount?.email ||
    (selectedProviderFamily === 'gmail'
      ? smtpForm.senderEmail || userEmail
      : campaign?.senderProvider === 'outlook_graph'
      ? campaign.senderAccountEmail || ''
      : '');

  const handleSaveCampaignSenderChoice = async () => {
    if (!campaign) return;
    setSavingCampaignSender(true);
    try {
      await onUpdateCampaignSender(
        activeProvider,
        selectedSenderAccount?.id || '',
        resolvedSenderDisplayEmail
      );
    } finally {
      setSavingCampaignSender(false);
    }
  };

  const handleSaveSmtpConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditSenderConfig) {
      onNotify(
        'error',
        'Bạn không có quyền thay đổi cấu hình tài khoản email gửi đi.'
      );
      return;
    }
    setSavingSmtp(true);
    try {
      const data = await apiRequest<{ message: string }>('/api/email/config', {
        method: 'POST',
        body: JSON.stringify(smtpForm),
      });
      setAccountStatus((prev) => ({
        ...prev,
        preferredProvider: smtpForm.preferredProvider,
        smtpConfigured:
          smtpForm.preferredProvider === 'smtp'
            ? Boolean(smtpForm.host && smtpForm.user && (smtpForm.password || prev.hasSmtpPassword))
            : prev.smtpConfigured,
        smtpSenderName: smtpForm.senderName,
        smtpSenderEmail: smtpForm.senderEmail,
        smtpHost: smtpForm.host,
        smtpPort: smtpForm.port,
        smtpSecure: smtpForm.secure,
        smtpUser: smtpForm.user,
        hasSmtpPassword: Boolean(smtpForm.password || prev.hasSmtpPassword),
      }));
      setSmtpForm((prev) => ({ ...prev, password: '' }));
      await onRefreshSenderAccounts();
      onNotify('success', data.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lưu cấu hình thất bại.');
    } finally {
      setSavingSmtp(false);
    }
  };

  const handleTestConnection = async () => {
    if (!selectedSenderAccount) {
      onNotify('error', 'Vui lòng cấu hình và chọn một tài khoản gửi email trước.');
      return;
    }
    setTestingConn(true);
    try {
      const data = await apiClient.testEmailAccount(selectedSenderAccount.id, gmailAccessToken);
      await onRefreshSenderAccounts();
      if (data.ok) {
        onNotify('success', data.message);
      } else {
        onNotify('error', data.message || 'Kiểm tra kết nối thất bại.');
      }
    } catch (err) {
      await onRefreshSenderAccounts();
      onNotify('error', err instanceof Error ? err.message : 'Kiểm tra kết nối thất bại.');
    } finally {
      setTestingConn(false);
    }
  };

  const handleSendTestEmail = async (round: 1 | 2) => {
    if (!campaign) return;
    const tpl = round === 1 ? tpl1 : tpl2;
    if (!tpl) return;
    if (!testRecipientEmail.trim()) {
      onNotify('error', 'Vui lòng nhập địa chỉ email nhận thử nghiệm.');
      return;
    }
    setSendingTest(true);
    try {
      const rendered = renderEmailTemplate(tpl, previewTarget, campaign);
      const data = await apiClient.sendTestEmail(
        {
          provider: activeProvider,
          accountId: selectedSenderAccount?.id || undefined,
          to: testRecipientEmail.trim(),
          senderName:
            selectedSenderAccount?.displayName || tpl.senderName || smtpForm.senderName,
          senderEmail:
            resolvedSenderDisplayEmail || tpl.senderEmail || userEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        },
        gmailAccessToken
      );
      onNotify('success', data.message);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Gửi email thử nghiệm thất bại.');
    } finally {
      setSendingTest(false);
    }
  };

  const handleAttachmentUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).slice(0, 3);
    e.target.value = '';
    const loaded: AttachmentFile[] = [];
    for (const f of files) {
      if (f.size > 4 * 1024 * 1024) {
        onNotify('error', `Tệp ${f.name} vượt quá giới hạn 4MB.`);
        continue;
      }
      const buf = await f.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      loaded.push({
        filename: f.name,
        contentBase64: btoa(bin),
        contentType: f.type || 'application/octet-stream',
        sizeBytes: f.size,
      });
    }
    setAttachments((prev) => [...prev, ...loaded].slice(0, 3));
  };

  const computeRound1Targets = (): Recipient[] => {
    const valid = recipients.filter((r) => r.isValidEmail);
    switch (sendModeR1) {
      case 'all':
        return valid;
      case 'unsent':
        return valid.filter((r) => r.sendStatus1 === 'unsent');
      case 'failed':
        return valid.filter((r) => r.sendStatus1 === 'failed' || r.sendStatus1 === 'bounced');
      case 'unresponded':
        return valid.filter((r) => r.responseStatus === 'not_responded');
      case 'group':
        return valid.filter((r) => r.group === selectedGroupR1);
      case 'manual':
        return valid.filter((r) => manualSelectedIdsR1.includes(r.id));
    }
  };

  const requestConfirmRound2Send = (targetsOverride?: Recipient[]) => {
    const candidateIds = targetsOverride
      ? targetsOverride.map((r) => r.id)
      : selectedIdsR2;
    // Mandatory pre-send check against latest response data (Section IX.3)
    const { approvedRecipients, excludedRecipients } = verifyBeforeReminderSend(
      recipients,
      candidateIds
    );
    if (excludedRecipients.length > 0) {
      onNotify(
        'info',
        `Hệ thống đã tự động loại ${excludedRecipients.length} người khỏi danh sách nhắc do vừa cập nhật đã phản hồi hoặc không đủ điều kiện.`
      );
    }
    if (approvedRecipients.length === 0) {
      onNotify('error', 'Không còn người nhận nào đủ điều kiện gửi email nhắc lần 2.');
      return;
    }
    setConfirmSendModal({
      round: 2,
      targets: approvedRecipients,
      excludedCount: excludedRecipients.length,
    });
  };

  const executeConfirmedSend = async () => {
    if (!campaign || !confirmSendModal) return;
    const { round, targets } = confirmSendModal;
    const tpl = round === 1 ? tpl1 : tpl2;
    if (!tpl) return;

    try {
      const isoSchedule = scheduleAt ? new Date(scheduleAt).toISOString() : undefined;
      const started = await apiClient.startDispatchJob(
        {
          campaignId: campaign.id,
          campaignCode: campaign.code,
          campaignName: campaign.name,
          surveyUrl: tpl.surveyUrlOverride || campaign.surveyUrl,
          round,
          strategy: dispatchStrategy,
          singleAccountId:
            dispatchStrategy === 'single'
              ? singleDispatchAccountId || selectedSenderAccount?.id || undefined
              : undefined,
          scheduleAt: isoSchedule,
          allowResendSent: round === 1 && sendModeR1 === 'all',
          template: {
            senderName:
              selectedSenderAccount?.displayName || tpl.senderName || smtpForm.senderName,
            senderEmail:
              resolvedSenderDisplayEmail || tpl.senderEmail || userEmail,
            subject: tpl.subject,
            htmlBody: tpl.htmlBody,
            signatureHtml: tpl.signatureHtml,
            enableTrackingPixel: tpl.enableTrackingPixel ?? true,
          },
          recipients: targets.map((t) => ({
            id: t.id,
            fullName: t.fullName,
            email: t.email,
            department: t.department,
          })),
          attachments: round === 1 ? attachments : undefined,
        },
        gmailAccessToken
      );
      setConfirmSendModal(null);
      setActiveJob(started.job);
      onNotify(
        'success',
        `Đã khởi tạo chiến dịch gửi nền Lần ${round}: ${started.total} người nhận${
          started.skippedDuplicates > 0 ? ` (bỏ qua ${started.skippedDuplicates} trùng lặp)` : ''
        }.`
      );
      await onRefreshSenderAccounts();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể bắt đầu chiến dịch gửi email nền.'
      );
    }
  };

  const controlJob = async (action: 'pause' | 'resume' | 'cancel' | 'retry') => {
    if (!activeJob) return;
    try {
      if (action === 'pause') {
        const res = await apiClient.pauseDispatchJob(activeJob.id);
        setActiveJob(res.job);
      } else if (action === 'resume') {
        const res = await apiClient.resumeDispatchJob(activeJob.id, gmailAccessToken);
        setActiveJob(res.job);
      } else if (action === 'cancel') {
        const res = await apiClient.cancelDispatchJob(activeJob.id);
        setActiveJob(res.job);
      } else if (action === 'retry') {
        const res = await apiClient.retryFailedDispatchJob(activeJob.id, false, gmailAccessToken);
        setActiveJob(res.job);
        onNotify('info', `Đã xếp hàng gửi lại ${res.retriedCount} email lỗi.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể điều khiển tiến trình.');
    }
  };

  const applyRichFormat = (
    tpl: EmailTemplateConfig,
    setTpl: (next: EmailTemplateConfig) => void,
    cmd: string,
    val?: string
  ) => {
    if (editorRef.current) {
      editorRef.current.focus();
      document.execCommand(cmd, false, val);
      setTpl({ ...tpl, htmlBody: sanitizeEmailHtml(editorRef.current.innerHTML) });
    }
  };

  const insertVariableIntoBody = (
    tpl: EmailTemplateConfig,
    setTpl: (next: EmailTemplateConfig) => void,
    token: string
  ) => {
    setTpl({ ...tpl, htmlBody: `${tpl.htmlBody}${tpl.htmlBody.endsWith(' ') ? '' : ' '}${token}` });
  };

  if (!campaign || !tpl1 || !tpl2) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-slate-500">
        Vui lòng chọn một kỳ lấy ý kiến để cấu hình, soạn thảo và gửi email.
      </div>
    );
  }

  const subTabs: { key: ComposeSubTab; label: string }[] = [
    { key: 'account', label: 'Cấu hình tài khoản gửi email' },
    { key: 'compose_r1', label: 'Soạn thảo email khảo sát lần 1' },
    { key: 'send_r1', label: 'Gửi email khảo sát lần 1' },
    { key: 'compose_r2', label: 'Soạn thảo email nhắc lần 2' },
    { key: 'filter_unresponded', label: 'Lọc danh sách chưa phản hồi' },
    { key: 'send_r2', label: 'Gửi email nhắc lần 2' },
    { key: 'track_r2', label: 'Theo dõi kết quả gửi nhắc' },
  ];

  const renderComposer = (
    round: 1 | 2,
    tpl: EmailTemplateConfig,
    setTpl: (next: EmailTemplateConfig) => void
  ) => {
    const preview = renderEmailTemplate(tpl, previewTarget, campaign);
    return (
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-[#1E293B]">
              {round === 1
                ? 'Soạn thảo nội dung email khảo sát lần 1'
                : 'Soạn thảo nội dung email nhắc lần 2'}
            </h3>
            <button
              type="button"
              onClick={() => void onSaveCampaignTemplates(round, tpl)}
              className="px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
            >
              Lưu mẫu email Lần {round}
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Tên người gửi
              </label>
              <input
                type="text"
                value={tpl.senderName}
                onChange={(e) => setTpl({ ...tpl, senderName: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Email người gửi
              </label>
              <input
                type="email"
                disabled={!canEditSenderConfig}
                value={tpl.senderEmail || campaign.senderAccountEmail || smtpForm.senderEmail || userEmail}
                onChange={(e) => setTpl({ ...tpl, senderEmail: e.target.value })}
                placeholder="dbcl@hup.edu.vn"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Tiêu đề email *
              </label>
              <input
                type="text"
                value={tpl.subject}
                onChange={(e) => setTpl({ ...tpl, subject: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Link khảo sát
              </label>
              <input
                type="url"
                value={tpl.surveyUrlOverride ?? campaign.surveyUrl}
                onChange={(e) => setTpl({ ...tpl, surveyUrlOverride: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
              />
            </div>
          </div>

          {/* Variables */}
          <div>
            <div className="text-xs font-medium text-slate-600 mb-1.5">
              Chèn biến cá nhân hóa tự động:
            </div>
            <div className="flex flex-wrap gap-1.5">
              {VARIABLES.map((v) => (
                <button
                  key={v.token}
                  type="button"
                  onClick={() => insertVariableIntoBody(tpl, setTpl, v.token)}
                  className="px-2 py-1 text-xs font-mono bg-slate-100 text-slate-700 border border-slate-200 rounded hover:bg-blue-50 hover:text-[#2563EB]"
                >
                  {v.token} ({v.label})
                </button>
              ))}
            </div>
          </div>

          {/* Rich Text Formatting Toolbar */}
          <div className="border border-slate-300 rounded-md overflow-hidden">
            <div className="bg-slate-50 border-b border-slate-200 px-2 py-1.5 flex flex-wrap items-center gap-1">
              <button
                type="button"
                title="In đậm"
                aria-label="In đậm"
                onClick={() => applyRichFormat(tpl, setTpl, 'bold')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <Bold className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="In nghiêng"
                aria-label="In nghiêng"
                onClick={() => applyRichFormat(tpl, setTpl, 'italic')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <Italic className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Gạch chân"
                aria-label="Gạch chân"
                onClick={() => applyRichFormat(tpl, setTpl, 'underline')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <Underline className="w-3.5 h-3.5" />
              </button>
              <span className="w-px h-4 bg-slate-300 mx-1" />
              <button
                type="button"
                title="Căn trái"
                aria-label="Căn trái"
                onClick={() => applyRichFormat(tpl, setTpl, 'justifyLeft')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <AlignLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Căn giữa"
                aria-label="Căn giữa"
                onClick={() => applyRichFormat(tpl, setTpl, 'justifyCenter')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <AlignCenter className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Căn phải"
                aria-label="Căn phải"
                onClick={() => applyRichFormat(tpl, setTpl, 'justifyRight')}
                className="p-1.5 rounded hover:bg-slate-200 text-slate-700"
              >
                <AlignRight className="w-3.5 h-3.5" />
              </button>
              <span className="w-px h-4 bg-slate-300 mx-1" />
              <label className="inline-flex items-center gap-1 px-2 py-1 text-xs text-slate-700 cursor-pointer hover:bg-slate-200 rounded">
                Màu chữ
                <input
                  type="color"
                  defaultValue="#1E293B"
                  onChange={(e) => applyRichFormat(tpl, setTpl, 'foreColor', e.target.value)}
                  className="w-4 h-4 border-0 p-0 bg-transparent cursor-pointer"
                />
              </label>
              <button
                type="button"
                onClick={() =>
                  setTpl({
                    ...tpl,
                    htmlBody: `${tpl.htmlBody}<p><a href="{{link_khao_sat}}">Nhấn vào đây để tham gia khảo sát</a></p>`,
                  })
                }
                className="inline-flex items-center gap-1 px-2 py-1 text-xs text-slate-700 hover:bg-slate-200 rounded"
              >
                <LinkIcon className="w-3.5 h-3.5" />
                Chèn liên kết
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!systemConfig.logoDataUrl) {
                    onNotify(
                      'info',
                      'Chưa có logo đơn vị. Vui lòng tải logo ở mục Cấu hình hệ thống.'
                    );
                    return;
                  }
                  setTpl({ ...tpl, logoUrl: systemConfig.logoDataUrl });
                  onNotify('success', 'Đã chèn logo đơn vị vào đầu email.');
                }}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs text-slate-700 hover:bg-slate-200 rounded"
              >
                <ImageIcon className="w-3.5 h-3.5" />
                Chèn logo
              </button>
            </div>

            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              onBlur={(e) =>
                setTpl({
                  ...tpl,
                  htmlBody: sanitizeEmailHtml(e.currentTarget.innerHTML),
                })
              }
              dangerouslySetInnerHTML={{ __html: sanitizeEmailHtml(tpl.htmlBody) }}
              className="p-3 min-h-[180px] text-sm text-[#1E293B] focus:outline-none bg-white"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Mã HTML nội dung (tùy chỉnh nâng cao)
            </label>
            <textarea
              rows={3}
              value={tpl.htmlBody}
              onChange={(e) => setTpl({ ...tpl, htmlBody: e.target.value })}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Chữ ký cuối email (HTML)
            </label>
            <textarea
              rows={2}
              value={tpl.signatureHtml}
              onChange={(e) => setTpl({ ...tpl, signatureHtml: e.target.value })}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={tpl.enableTrackingPixel !== false}
                onChange={(e) => setTpl({ ...tpl, enableTrackingPixel: e.target.checked })}
              />
              Đính kèm Tracking Pixel tham khảo trạng thái mở email
            </label>

            {round === 1 && (
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded cursor-pointer hover:bg-slate-50">
                <Paperclip className="w-3.5 h-3.5" />
                Đính kèm tệp ({attachments.length}/3)
                <input
                  type="file"
                  multiple
                  onChange={handleAttachmentUpload}
                  className="hidden"
                />
              </label>
            )}
          </div>

          {round === 1 && attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 text-xs">
              {attachments.map((att, idx) => (
                <div
                  key={att.filename + idx}
                  className="inline-flex items-center gap-2 px-2.5 py-1 bg-slate-100 rounded border border-slate-200"
                >
                  <span>{att.filename}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="text-[#DC2626] font-semibold"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Live Personalized Preview & Send Test */}
        <div className="xl:col-span-5 space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-[#1E293B] inline-flex items-center gap-1.5">
                <Eye className="w-4 h-4 text-[#2563EB]" />
                Xem trước email cá nhân hóa
              </h4>
              <select
                value={previewRecipientId}
                onChange={(e) => setPreviewRecipientId(e.target.value)}
                aria-label="Chọn người nhận để xem trước"
                className="px-2.5 py-1 text-xs border border-slate-300 rounded bg-white max-w-[200px]"
              >
                {recipients.length === 0 ? (
                  <option value="">Dữ liệu mẫu</option>
                ) : (
                  recipients.slice(0, 50).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.fullName} ({r.email})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="text-xs space-y-1 bg-slate-50 p-3 rounded border border-slate-200">
              <div>
                <span className="text-slate-500">Người nhận riêng:</span>{' '}
                <span className="font-mono font-medium">{preview.to}</span>
              </div>
              <div>
                <span className="text-slate-500">Tiêu đề:</span>{' '}
                <span className="font-semibold text-[#1E293B]">{preview.subject}</span>
              </div>
            </div>

            <iframe
              title={`Xem trước email Lần ${round}`}
              sandbox=""
              srcDoc={preview.html}
              className="w-full h-72 border border-slate-200 rounded bg-white"
            />
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <h4 className="text-sm font-semibold text-[#1E293B]">
              Gửi email thử nghiệm đến quản trị viên
            </h4>
            <div className="flex gap-2">
              <input
                type="email"
                value={testRecipientEmail}
                onChange={(e) => setTestRecipientEmail(e.target.value)}
                placeholder="admin@hup.edu.vn"
                aria-label="Email nhận thử nghiệm"
                className="flex-1 px-3 py-2 text-sm border border-slate-300 rounded-md"
              />
              <button
                type="button"
                disabled={sendingTest}
                onClick={() => void handleSendTestEmail(round)}
                className="px-4 py-2 text-sm font-medium text-white bg-[#0D9488] rounded-md hover:bg-teal-700 disabled:opacity-50 whitespace-nowrap"
              >
                {sendingTest ? 'Đang gửi...' : 'Gửi thử'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Sub-navigation Tabs (7 required tabs per Section 4 & Section IX.7) */}
      <div className="bg-white border border-slate-200 rounded-lg p-2 flex flex-wrap gap-1">
        {subTabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setSubTab(t.key)}
            className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === t.key
                ? 'bg-[#2563EB] text-white'
                : 'text-slate-600 hover:bg-slate-100 hover:text-[#1E293B]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Section 3: Explicit Email Provider & Sender Account Selector */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-4">
            <label htmlFor="compose-provider-select" className="block text-xs font-medium text-slate-700 mb-1">
              Nhà cung cấp email
            </label>
            <select
              id="compose-provider-select"
              value={selectedProviderFamily}
              onChange={(e) => setSelectedProviderFamily(e.target.value as SenderProviderFamily)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
            >
              <option value="gmail">Gmail / Google Workspace</option>
              <option value="outlook">Outlook / Microsoft 365 (Graph API)</option>
            </select>
          </div>

          <div className="lg:col-span-5">
            <label htmlFor="compose-account-select" className="block text-xs font-medium text-slate-700 mb-1">
              Tài khoản gửi
            </label>
            <select
              id="compose-account-select"
              value={selectedAccountId}
              onChange={(e) => setSelectedAccountId(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
            >
              {accountsForSelectedProvider.length === 0 ? (
                <option value="">
                  {selectedProviderFamily === 'outlook'
                    ? 'Chưa có tài khoản Outlook / Microsoft 365 nào'
                    : gmailAccessToken
                    ? `Phiên Gmail OAuth hiện tại (${userEmail || 'đã đăng nhập'})`
                    : 'Chưa lưu tài khoản Gmail / SMTP'}
                </option>
              ) : (
                accountsForSelectedProvider.map((acc) => {
                  const st = getConnectionStatusMeta(
                    acc.authMode === 'gmail_oauth' && gmailAccessToken ? 'connected' : acc.status
                  );
                  return (
                    <option key={acc.id} value={acc.id}>
                      {acc.displayName} ({acc.email}) · {st.label}
                      {acc.isDefault ? ' ★ Mặc định' : ''}
                    </option>
                  );
                })
              )}
            </select>
          </div>

          <div className="lg:col-span-3 flex flex-wrap items-center gap-2">
            {canEditSenderConfig && (
              <button
                type="button"
                disabled={savingCampaignSender}
                onClick={() => void handleSaveCampaignSenderChoice()}
                className="px-3 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                {savingCampaignSender ? 'Đang lưu...' : 'Gán cho kỳ này'}
              </button>
            )}
            <button
              type="button"
              onClick={onNavigateToSettings}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap"
            >
              Cấu hình tài khoản
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 pt-1 border-t border-slate-100">
          <div>
            Kênh đang chọn: <strong>{formatEmailProviderLabel(activeProvider)}</strong>
            {resolvedSenderDisplayEmail ? (
              <>
                {' '}· Địa chỉ gửi đi: <strong className="font-mono text-[#1E293B]">{resolvedSenderDisplayEmail}</strong>
              </>
            ) : null}
          </div>
          {selectedProviderFamily === 'outlook' &&
            (!selectedSenderAccount || selectedSenderAccount.status !== 'connected') && (
              <span className="text-[#D97706] font-medium">
                {selectedSenderAccount?.status === 'expired'
                  ? 'Phiên xác thực Outlook đã hết hạn. Vui lòng kết nối lại trong Cài đặt → Cấu hình hệ thống.'
                  : 'Tài khoản Outlook chưa kết nối OAuth 2.0. Vui lòng vào Cài đặt → Cấu hình hệ thống để kết nối Microsoft.'}
              </span>
            )}
        </div>
      </div>

      {/* Legacy Banner Removed — Active Job displayed inside MultiAccountDispatchPanel */}

      {/* SUBTAB 1: EMAIL ACCOUNT CONFIG */}
      {subTab === 'account' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {selectedProviderFamily === 'outlook' ? (
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-semibold text-[#1E293B]">
                  Tài khoản gửi Outlook / Microsoft 365 (Graph API)
                </h3>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-[#0D9488]">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  OAuth 2.0 trên máy chủ
                </span>
              </div>

              {selectedSenderAccount ? (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-[#1E293B]">
                        {selectedSenderAccount.displayName}
                      </div>
                      <div className="font-mono text-slate-600">{selectedSenderAccount.email}</div>
                    </div>
                    {(() => {
                      const st = getConnectionStatusMeta(selectedSenderAccount.status);
                      return (
                        <span className={`px-2.5 py-1 rounded text-xs font-medium ${st.badgeClass}`}>
                          {st.label}
                        </span>
                      );
                    })()}
                  </div>
                  <div className="text-slate-600">
                    Tenant ID: <span className="font-mono">{selectedSenderAccount.tenantId || 'common'}</span>
                    {' · '}
                    Client ID: <span className="font-mono">{selectedSenderAccount.clientId || '—'}</span>
                  </div>
                  {selectedSenderAccount.lastError && (
                    <div className="text-[#DC2626]">{selectedSenderAccount.lastError}</div>
                  )}
                </div>
              ) : (
                <div className="p-4 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-900 space-y-1.5">
                  <div className="font-semibold">
                    Chưa có tài khoản Outlook / Microsoft 365 nào được cấu hình.
                  </div>
                  <p>
                    Vui lòng vào <strong>Cài đặt → Cấu hình hệ thống → Cấu hình tài khoản gửi email</strong> để thêm tài khoản Outlook, nhập Microsoft Client ID / Client Secret (lưu mã hóa trên máy chủ) và nhấn <strong>Kết nối tài khoản Microsoft</strong>.
                  </p>
                </div>
              )}

              <div className="p-4 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-600 space-y-1.5">
                <div className="font-semibold text-[#1E293B]">
                  Quy trình kết nối &amp; gửi email chuẩn bảo mật Microsoft
                </div>
                <ul className="list-disc pl-4 space-y-1">
                  <li>Sử dụng luồng <strong>Microsoft OAuth 2.0 Authorization Code</strong> và <strong>Microsoft Graph API</strong> (<code>/v1.0/me/sendMail</code>), tuyệt đối không nhập mật khẩu Outlook trực tiếp.</li>
                  <li>Chỉ yêu cầu quyền tối thiểu: <code>Mail.Send, User.Read, offline_access</code> (không xin quyền đọc hộp thư đến).</li>
                  <li>Admin có thể thêm nhiều tài khoản Outlook/M365 khác nhau và gán riêng từng kỳ khảo sát.</li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={onNavigateToSettings}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
                >
                  Quản lý &amp; Kết nối tài khoản Outlook
                </button>
                <button
                  type="button"
                  disabled={testingConn || !selectedSenderAccount}
                  onClick={() => void handleTestConnection()}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50"
                >
                  {testingConn ? 'Đang kiểm tra...' : 'Kiểm tra kết nối Outlook'}
                </button>
              </div>
            </div>
          ) : (
            <form
              onSubmit={handleSaveSmtpConfig}
              className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-[#1E293B]">
                  Cấu hình tài khoản gửi email
                </h3>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-[#0D9488]">
                  <ShieldCheck className="w-4 h-4" />
                  Mã hóa trên máy chủ
                </span>
              </div>

              {!canEditSenderConfig && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
                  Tài khoản hiện tại có vai trò <strong>Người sử dụng</strong>. Chỉ Quản trị viên mới được phép thay đổi tài khoản email gửi đi, thông số máy chủ SMTP và các thiết lập bảo mật.
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Phương thức gửi email
                  </label>
                  <select
                    disabled={!canEditSenderConfig}
                    value={smtpForm.preferredProvider}
                    onChange={(e) =>
                      setSmtpForm({
                        ...smtpForm,
                        preferredProvider: e.target.value as EmailProviderType,
                      })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white disabled:bg-slate-50 disabled:text-slate-500"
                  >
                    <option value="gmail_oauth">Gmail API (Google OAuth 2.0 - Ưu tiên)</option>
                    <option value="smtp">Máy chủ SMTP (App Password / TLS)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tên người gửi hiển thị
                  </label>
                  <input
                    type="text"
                    required
                    disabled={!canEditSenderConfig}
                    value={smtpForm.senderName}
                    onChange={(e) => setSmtpForm({ ...smtpForm, senderName: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Địa chỉ email gửi đi
                </label>
                <input
                  type="email"
                  required
                  disabled={!canEditSenderConfig}
                  value={smtpForm.senderEmail}
                  onChange={(e) => setSmtpForm({ ...smtpForm, senderEmail: e.target.value })}
                  placeholder="khaosat.dbcl@hup.edu.vn"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md disabled:bg-slate-50 disabled:text-slate-500"
                />
              </div>

              {smtpForm.preferredProvider === 'gmail_oauth' ? (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-medium text-[#1E293B]">
                      Trạng thái kết nối Gmail OAuth 2.0
                    </div>
                    {gmailAccessToken ? (
                      <span className="text-xs font-semibold text-[#0D9488]">
                        Đã kết nối ({userEmail})
                      </span>
                    ) : (
                      <span className="text-xs font-semibold text-[#D97706]">
                        Chưa kết nối phiên Gmail
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600">
                    Mã truy cập Google OAuth chỉ được giữ tạm trong bộ nhớ phiên làm việc và gửi trực tiếp đến máy chủ khi thực hiện gửi thư, không lưu trong trình duyệt.
                  </p>
                  <button
                    type="button"
                    disabled={!canEditSenderConfig || !onConnectGmail}
                    onClick={() => {
                      if (onConnectGmail) void onConnectGmail();
                    }}
                    className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
                  >
                    {gmailAccessToken ? 'Đổi / Kết nối lại tài khoản Gmail' : 'Kết nối tài khoản Gmail'}
                  </button>
                </div>
              ) : (
                <div className="space-y-3 p-4 bg-slate-50 border border-slate-200 rounded-md">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Máy chủ SMTP
                      </label>
                      <input
                        type="text"
                        disabled={!canEditSenderConfig}
                        value={smtpForm.host}
                        onChange={(e) => setSmtpForm({ ...smtpForm, host: e.target.value })}
                        placeholder="smtp.gmail.com"
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white disabled:bg-slate-100 disabled:text-slate-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Cổng kết nối
                      </label>
                      <input
                        type="number"
                        disabled={!canEditSenderConfig}
                        value={smtpForm.port}
                        onChange={(e) =>
                          setSmtpForm({ ...smtpForm, port: Number(e.target.value) || 465 })
                        }
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white tabular-nums disabled:bg-slate-100 disabled:text-slate-500"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Tài khoản đăng nhập SMTP
                      </label>
                      <input
                        type="text"
                        disabled={!canEditSenderConfig}
                        value={smtpForm.user}
                        onChange={(e) => setSmtpForm({ ...smtpForm, user: e.target.value })}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white disabled:bg-slate-100 disabled:text-slate-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Mật khẩu ứng dụng {accountStatus.hasSmtpPassword ? '(Đã lưu trên server)' : ''}
                      </label>
                      <input
                        type="password"
                        disabled={!canEditSenderConfig}
                        value={smtpForm.password}
                        onChange={(e) => setSmtpForm({ ...smtpForm, password: e.target.value })}
                        placeholder={accountStatus.hasSmtpPassword ? '•••••••• (để trống nếu giữ nguyên)' : 'Nhập App Password'}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white disabled:bg-slate-100 disabled:text-slate-500"
                      />
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                    <input
                      type="checkbox"
                      disabled={!canEditSenderConfig}
                      checked={smtpForm.secure}
                      onChange={(e) => setSmtpForm({ ...smtpForm, secure: e.target.checked })}
                    />
                    Sử dụng giao thức bảo mật SSL/TLS
                  </label>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-100">
                <button
                  type="submit"
                  disabled={savingSmtp || !canEditSenderConfig}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
                >
                  {savingSmtp ? 'Đang lưu...' : 'Lưu cấu hình tài khoản'}
                </button>
                <button
                  type="button"
                  disabled={testingConn}
                  onClick={() => void handleTestConnection()}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  {testingConn ? 'Đang kiểm tra...' : 'Kiểm tra kết nối'}
                </button>
              </div>
            </form>
          )}

          {/* Setup Guide & Test Send */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h4 className="text-sm font-semibold text-[#1E293B]">
                Hướng dẫn thiết lập dịch vụ gửi email thực tế
              </h4>
              <ol className="text-xs text-slate-600 space-y-2 list-decimal pl-4">
                <li>
                  <strong>Gmail API (Google Workspace):</strong> Nhấn nút <em>Đăng nhập Google</em> / <em>Kết nối tài khoản Gmail</em> và cấp quyền gửi email (tối đa ~500 thư/ngày với Gmail cá nhân, ~2.000 thư/ngày với Workspace).
                </li>
                <li>
                  <strong>Outlook / Microsoft 365 (Graph API):</strong> Thêm tài khoản trong <em>Cài đặt → Cấu hình hệ thống</em> bằng Microsoft Tenant ID / Client ID / Client Secret và ủy quyền OAuth 2.0 (<code>Mail.Send</code>).
                </li>
                <li>
                  <strong>SMTP Trường đại học / Google App Password:</strong> Nhập Host (<code>smtp.gmail.com</code>, cổng <code>465</code> SSL/TLS) hoặc SMTP cơ quan; mật khẩu được mã hóa AES-256-GCM trên máy chủ.
                </li>
              </ol>
              {!isAuthenticated && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
                  Trạng thái hiện tại: <strong>Chưa đăng nhập Google</strong>. Hãy đăng nhập ở góc trên bên phải để mở khóa lưu cấu hình và gửi email thực tế.
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h4 className="text-sm font-semibold text-[#1E293B]">Gửi email thử nghiệm nhanh</h4>
              <div className="flex gap-2">
                <input
                  type="email"
                  value={testRecipientEmail}
                  onChange={(e) => setTestRecipientEmail(e.target.value)}
                  placeholder="Email nhận thử..."
                  className="flex-1 px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
                <button
                  type="button"
                  disabled={sendingTest}
                  onClick={() => void handleSendTestEmail(1)}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#0D9488] rounded-md hover:bg-teal-700"
                >
                  {sendingTest ? 'Đang gửi...' : 'Gửi thử'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 2: COMPOSE ROUND 1 */}
      {subTab === 'compose_r1' && renderComposer(1, tpl1, setTpl1)}

      {/* SUBTAB 3: SEND ROUND 1 */}
      {subTab === 'send_r1' && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h3 className="text-base font-semibold text-[#1E293B]">
                Gửi email khảo sát lần 1 — {campaign.code}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Mỗi người nhận nhận 1 email riêng biệt, cá nhân hóa đúng họ tên và tự động điều phối qua các tài khoản đang hoạt động.
              </p>
            </div>
          </div>

          <MultiAccountDispatchPanel
            campaignId={campaign.id}
            round={1}
            targetCount={computeRound1Targets().length}
            senderAccounts={senderAccounts}
            strategy={dispatchStrategy}
            singleAccountId={singleDispatchAccountId || selectedSenderAccount?.id || ''}
            scheduleAt={scheduleAt}
            onStrategyChange={setDispatchStrategy}
            onSingleAccountChange={setSingleDispatchAccountId}
            onScheduleAtChange={setScheduleAt}
            activeJob={activeJob}
            onOpenConfirmPlan={() => {
              const targets = computeRound1Targets();
              if (targets.length === 0) {
                onNotify('error', 'Không có người nhận hợp lệ nào phù hợp với chế độ đã chọn.');
                return;
              }
              setConfirmSendModal({ round: 1, targets });
            }}
            onJobControl={controlJob}
            onNavigateTracking={onNavigateToTracking}
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Phạm vi đối tượng gửi
              </label>
              <select
                value={sendModeR1}
                onChange={(e) => setSendModeR1(e.target.value as typeof sendModeR1)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                <option value="unsent">Chỉ người chưa được gửi email (Khuyến nghị)</option>
                <option value="failed">Gửi lại cho những người gửi thất bại / Bounce</option>
                <option value="unresponded">Gửi cho những người chưa phản hồi</option>
                <option value="group">Lựa chọn theo nhóm đối tượng</option>
                <option value="manual">Lựa chọn thủ công từng người</option>
                <option value="all">Toàn bộ danh sách hợp lệ (Gửi lại cả người đã gửi)</option>
              </select>
            </div>

            {sendModeR1 === 'group' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Chọn nhóm đối tượng
                </label>
                <select
                  value={selectedGroupR1}
                  onChange={(e) => setSelectedGroupR1(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="">-- Chọn nhóm --</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* Target list preview */}
          <div className="overflow-x-auto border border-slate-200 rounded max-h-80">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  {sendModeR1 === 'manual' && <th className="py-2 px-3 w-8">Chọn</th>}
                  <th className="py-2 px-3">STT</th>
                  <th className="py-2 px-3">Họ và tên</th>
                  <th className="py-2 px-3">Email</th>
                  <th className="py-2 px-3">Đơn vị</th>
                  <th className="py-2 px-3">Trạng thái gửi L1</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(sendModeR1 === 'manual' ? recipients : computeRound1Targets()).map(
                  (r, i) => (
                    <tr key={r.id}>
                      {sendModeR1 === 'manual' && (
                        <td className="py-2 px-3">
                          <input
                            type="checkbox"
                            checked={manualSelectedIdsR1.includes(r.id)}
                            onChange={(e) => {
                              setManualSelectedIdsR1((prev) =>
                                e.target.checked
                                  ? [...prev, r.id]
                                  : prev.filter((id) => id !== r.id)
                              );
                            }}
                          />
                        </td>
                      )}
                      <td className="py-2 px-3 tabular-nums text-slate-500">{i + 1}</td>
                      <td className="py-2 px-3 font-medium">{r.fullName}</td>
                      <td className="py-2 px-3 font-mono">{r.email}</td>
                      <td className="py-2 px-3">{r.department || '—'}</td>
                      <td className="py-2 px-3">
                        <SendStatusText status={r.sendStatus1} />
                      </td>
                    </tr>
                  )
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SUBTAB 4: COMPOSE ROUND 2 */}
      {subTab === 'compose_r2' && renderComposer(2, tpl2, setTpl2)}

      {/* SUBTAB 5: FILTER UNRESPONDED LIST */}
      {subTab === 'filter_unresponded' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs text-slate-500">Đủ điều kiện gửi nhắc L2</div>
              <div className="text-2xl font-bold text-[#2563EB] tabular-nums mt-1">
                {reminderBreakdown.eligibleForReminder.length}
              </div>
              <div className="text-xs text-slate-500 mt-1">Đã nhận thư L1 &amp; chưa phản hồi</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs text-slate-500">Đã phản hồi (Loại trừ)</div>
              <div className="text-2xl font-bold text-[#0D9488] tabular-nums mt-1">
                {reminderBreakdown.alreadyResponded.length}
              </div>
              <div className="text-xs text-slate-500 mt-1">Không gửi email nhắc</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs text-slate-500">Cần kiểm tra thủ công</div>
              <div className="text-2xl font-bold text-[#D97706] tabular-nums mt-1">
                {reminderBreakdown.manualCheckNeeded.length}
              </div>
              <div className="text-xs text-slate-500 mt-1">Chưa gửi nhắc cho đến khi xác minh</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs text-slate-500">Gửi Lần 1 thất bại / Bounce</div>
              <div className="text-2xl font-bold text-[#DC2626] tabular-nums mt-1">
                {reminderBreakdown.failedRound1.length}
              </div>
              <div className="text-xs text-slate-500 mt-1">Xử lý gửi lại L1 riêng</div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-[#1E293B]">
                Danh sách tự động lọc đủ điều kiện gửi nhắc lần 2 (
                {reminderBreakdown.eligibleForReminder.length})
              </h3>
              <button
                type="button"
                onClick={() => setSubTab('send_r2')}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700"
              >
                Chuyển sang Gửi email nhắc lần 2 →
              </button>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-3">STT</th>
                    <th className="py-2.5 px-3">Họ và tên</th>
                    <th className="py-2.5 px-3">Email</th>
                    <th className="py-2.5 px-3">Đơn vị</th>
                    <th className="py-2.5 px-3">Trạng thái gửi L1</th>
                    <th className="py-2.5 px-3">Thời gian gửi L1</th>
                    <th className="py-2.5 px-3">Phản hồi</th>
                    <th className="py-2.5 px-3">Trạng thái nhắc</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {reminderBreakdown.eligibleForReminder.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-500">
                        Không có người nhận nào thuộc nhóm chưa phản hồi cần gửi nhắc.
                      </td>
                    </tr>
                  ) : (
                    reminderBreakdown.eligibleForReminder.map((r, i) => (
                      <tr key={r.id}>
                        <td className="py-2 px-3 tabular-nums text-slate-500">{i + 1}</td>
                        <td className="py-2 px-3 font-medium">{r.fullName}</td>
                        <td className="py-2 px-3 font-mono">{r.email}</td>
                        <td className="py-2 px-3">{r.department || '—'}</td>
                        <td className="py-2 px-3">
                          <SendStatusText status={r.sendStatus1} />
                        </td>
                        <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                          {r.sentAt1 ? new Date(r.sentAt1).toLocaleString('vi-VN') : '—'}
                        </td>
                        <td className="py-2 px-3">
                          <ResponseStatusText status={r.responseStatus} />
                        </td>
                        <td className="py-2 px-3">
                          <ReminderStatusText status={r.reminderStatus} />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 6: SEND ROUND 2 REMINDER */}
      {subTab === 'send_r2' && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h3 className="text-base font-semibold text-[#1E293B]">
                Xác nhận &amp; Gửi email nhắc lần 2 (Chưa phản hồi)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Hệ thống tự động rà soát lại dữ liệu phản hồi mới nhất ngay trước khi gửi để loại bỏ người vừa phản hồi.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {recipients.some((r) => r.reminderStatus === 'failed') && (
                <button
                  type="button"
                  onClick={() =>
                    requestConfirmRound2Send(
                      recipients.filter(
                        (r) => r.reminderStatus === 'failed' && r.responseStatus === 'not_responded'
                      )
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DC2626] border border-red-200 rounded-md hover:bg-red-50"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Gửi lại email nhắc bị lỗi
                </button>
              )}
            </div>
          </div>

          <MultiAccountDispatchPanel
            campaignId={campaign.id}
            round={2}
            targetCount={selectedIdsR2.length}
            senderAccounts={senderAccounts}
            strategy={dispatchStrategy}
            singleAccountId={singleDispatchAccountId || selectedSenderAccount?.id || ''}
            scheduleAt={scheduleAt}
            onStrategyChange={setDispatchStrategy}
            onSingleAccountChange={setSingleDispatchAccountId}
            onScheduleAtChange={setScheduleAt}
            activeJob={activeJob}
            onOpenConfirmPlan={() => requestConfirmRound2Send()}
            onJobControl={controlJob}
            onNavigateTracking={onNavigateToTracking}
          />

          <div className="overflow-x-auto border border-slate-200 rounded max-h-96">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2.5 px-3 w-8">
                    <input
                      type="checkbox"
                      checked={
                        reminderBreakdown.eligibleForReminder.length > 0 &&
                        selectedIdsR2.length === reminderBreakdown.eligibleForReminder.length
                      }
                      onChange={(e) =>
                        setSelectedIdsR2(
                          e.target.checked
                            ? reminderBreakdown.eligibleForReminder.map((r) => r.id)
                            : []
                        )
                      }
                    />
                  </th>
                  <th className="py-2.5 px-3">Họ và tên</th>
                  <th className="py-2.5 px-3">Email</th>
                  <th className="py-2.5 px-3">Đơn vị</th>
                  <th className="py-2.5 px-3">Gửi L1</th>
                  <th className="py-2.5 px-3">Phản hồi</th>
                  <th className="py-2.5 px-3">Trạng thái nhắc L2</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {reminderBreakdown.eligibleForReminder.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 px-3">
                      <input
                        type="checkbox"
                        checked={selectedIdsR2.includes(r.id)}
                        onChange={(e) =>
                          setSelectedIdsR2((prev) =>
                            e.target.checked
                              ? [...prev, r.id]
                              : prev.filter((id) => id !== r.id)
                          )
                        }
                      />
                    </td>
                    <td className="py-2 px-3 font-medium">{r.fullName}</td>
                    <td className="py-2 px-3 font-mono">{r.email}</td>
                    <td className="py-2 px-3">{r.department || '—'}</td>
                    <td className="py-2 px-3">
                      <SendStatusText status={r.sendStatus1} />
                    </td>
                    <td className="py-2 px-3">
                      <ResponseStatusText status={r.responseStatus} />
                    </td>
                    <td className="py-2 px-3">
                      <ReminderStatusText status={r.reminderStatus} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SUBTAB 7: TRACK ROUND 2 REMINDER RESULTS */}
      {subTab === 'track_r2' && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-[#1E293B]">
              Theo dõi kết quả gửi email nhắc lần 2
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={trackR2Filter}
                onChange={(e) => setTrackR2Filter(e.target.value)}
                aria-label="Lọc trạng thái nhắc lần 2"
                className="px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="all">Tất cả trạng thái nhắc</option>
                <option value="not_due">Chưa đến thời điểm nhắc</option>
                <option value="pending_confirm">Chờ xác nhận gửi</option>
                <option value="sent">Đã gửi nhắc thành công</option>
                <option value="failed">Gửi nhắc thất bại</option>
                <option value="responded_after">Đã phản hồi sau khi nhận email nhắc</option>
                <option value="not_responded_after">Chưa phản hồi sau khi nhận email nhắc</option>
              </select>

              <button
                type="button"
                onClick={() =>
                  void exportTrackingExcel(
                    recipients.filter(
                      (r) => trackR2Filter === 'all' || r.reminderStatus === trackR2Filter
                    ),
                    `${campaign.code}_nhac_lan_2`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#0D9488] rounded-md hover:bg-teal-700"
              >
                <Download className="w-3.5 h-3.5" />
                Xuất Excel
              </button>
            </div>
          </div>

          <div className="overflow-x-auto border border-slate-200 rounded">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2.5 px-3">STT</th>
                  <th className="py-2.5 px-3">Họ và tên</th>
                  <th className="py-2.5 px-3">Email</th>
                  <th className="py-2.5 px-3">Trạng thái mở</th>
                  <th className="py-2.5 px-3">Thời gian gửi nhắc</th>
                  <th className="py-2.5 px-3">Trạng thái nhắc L2</th>
                  <th className="py-2.5 px-3">Phản hồi hiện tại</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recipients
                  .filter((r) => trackR2Filter === 'all' || r.reminderStatus === trackR2Filter)
                  .map((r, i) => (
                    <tr key={r.id}>
                      <td className="py-2 px-3 tabular-nums text-slate-500">{i + 1}</td>
                      <td className="py-2 px-3 font-medium">{r.fullName}</td>
                      <td className="py-2 px-3 font-mono">{r.email}</td>
                      <td className="py-2 px-3">
                        <OpenStatusText status={r.openStatus} />
                      </td>
                      <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                        {r.reminderSentAt
                          ? new Date(r.reminderSentAt).toLocaleString('vi-VN')
                          : '—'}
                      </td>
                      <td className="py-2 px-3">
                        <ReminderStatusText status={r.reminderStatus} />
                        {r.reminderError && (
                          <div className="text-[11px] text-[#DC2626]">{r.reminderError}</div>
                        )}
                      </td>
                      <td className="py-2 px-3">
                        <ResponseStatusText status={r.responseStatus} />
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Pre-Send Orchestration Plan & Confirmation Modal */}
      <OrchestrationPlanModal
        open={Boolean(confirmSendModal)}
        round={confirmSendModal?.round || 1}
        targetCount={confirmSendModal?.targets.length || 0}
        excludedCount={confirmSendModal?.excludedCount}
        strategy={dispatchStrategy}
        singleAccountId={
          dispatchStrategy === 'single'
            ? singleDispatchAccountId || selectedSenderAccount?.id || undefined
            : undefined
        }
        scheduleAt={scheduleAt}
        gmailAccessToken={gmailAccessToken}
        onClose={() => setConfirmSendModal(null)}
        onConfirmStart={executeConfirmedSend}
      />
    </div>
  );
}
