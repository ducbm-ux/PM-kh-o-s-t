import {
  AlertCircle,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  MailCheck,
  MailOpen,
  XCircle,
} from 'lucide-react';
import type {
  CampaignStatus,
  OpenStatus,
  ReminderStatus,
  ResponseStatus,
  SendStatus,
} from '../types/survey';

export function CampaignStatusText({ status }: { status: CampaignStatus }) {
  const map: Record<CampaignStatus, { label: string; cls: string }> = {
    draft: { label: 'Nháp', cls: 'text-slate-600' },
    active: { label: 'Đang thực hiện', cls: 'text-[#0D9488]' },
    paused: { label: 'Tạm dừng', cls: 'text-[#D97706]' },
    completed: { label: 'Đã kết thúc', cls: 'text-[#2563EB]' },
  };
  const item = map[status];
  return <span className={`text-xs font-semibold whitespace-nowrap ${item.cls}`}>{item.label}</span>;
}

export function SendStatusText({ status }: { status: SendStatus }) {
  switch (status) {
    case 'sent':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0D9488] whitespace-nowrap">
          <MailCheck className="w-3.5 h-3.5 shrink-0" />
          Đã gửi thành công
        </span>
      );
    case 'sending':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#2563EB] whitespace-nowrap">
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
          Đang gửi
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#DC2626] whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          Gửi thất bại
        </span>
      );
    case 'bounced':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#DC2626] whitespace-nowrap">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          Email bị trả lại (Bounce)
        </span>
      );
    case 'pending_confirm':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D97706] whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          Đang chờ xác nhận
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          Chưa gửi
        </span>
      );
  }
}

export function OpenStatusText({ status }: { status: OpenStatus }) {
  switch (status) {
    case 'opened':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#2563EB] whitespace-nowrap">
          <MailOpen className="w-3.5 h-3.5 shrink-0" />
          Đã mở email
        </span>
      );
    case 'not_recorded':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 whitespace-nowrap">
          Chưa ghi nhận mở email
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
          <HelpCircle className="w-3.5 h-3.5 shrink-0" />
          Không xác định
        </span>
      );
  }
}

export function ResponseStatusText({ status }: { status: ResponseStatus }) {
  switch (status) {
    case 'responded':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 text-xs font-semibold whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          Đã phản hồi
        </span>
      );
    case 'manual_check':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-amber-50 text-amber-700 text-xs font-semibold whitespace-nowrap">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          Cần kiểm tra thủ công
        </span>
      );
    case 'unlisted':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-xs font-semibold whitespace-nowrap">
          Ngoài danh sách
        </span>
      );
    case 'duplicate_in_response':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-amber-50 text-amber-800 text-xs font-semibold whitespace-nowrap">
          Trùng lặp dữ liệu
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-red-50 text-[#DC2626] text-xs font-semibold whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          Chưa phản hồi
        </span>
      );
  }
}

export function ReminderStatusText({ status }: { status: ReminderStatus }) {
  const map: Record<ReminderStatus, { label: string; cls: string }> = {
    not_due: { label: 'Chưa đến thời điểm nhắc', cls: 'text-slate-500' },
    pending_confirm: { label: 'Chờ xác nhận gửi', cls: 'text-[#D97706]' },
    sent: { label: 'Đã gửi nhắc thành công', cls: 'text-[#2563EB]' },
    failed: { label: 'Gửi nhắc thất bại', cls: 'text-[#DC2626]' },
    responded_after: { label: 'Đã phản hồi sau nhắc', cls: 'text-[#0D9488]' },
    not_responded_after: { label: 'Chưa phản hồi sau nhắc', cls: 'text-[#DC2626]' },
  };
  const item = map[status];
  return <span className={`text-xs font-medium whitespace-nowrap ${item.cls}`}>{item.label}</span>;
}
