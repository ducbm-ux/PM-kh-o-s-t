import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  CheckCircle2,
  Clock,
  MailCheck,
  MailOpen,
  Send,
  TrendingUp,
  Users,
  XCircle,
} from 'lucide-react';
import type { AcademicYear, Campaign, Recipient } from '../../types/survey';
import {
  computeCampaignComparison,
  computeCampaignMetrics,
  computeResponseTimeline,
} from '../../utils/statistics';

interface DashboardViewProps {
  campaigns: Campaign[];
  selectedAcademicYear?: AcademicYear | null;
  selectedCampaign: Campaign | null;
  onSelectCampaign: (id: string) => void;
  recipients: Recipient[];
  recipientsByCampaign: Record<string, Recipient[]>;
}

export function DashboardView({
  campaigns,
  selectedAcademicYear,
  selectedCampaign,
  onSelectCampaign,
  recipients,
  recipientsByCampaign,
}: DashboardViewProps) {
  const metrics = computeCampaignMetrics(recipients);
  const timelineData = computeResponseTimeline(recipients);
  const comparisonData = computeCampaignComparison(campaigns, recipientsByCampaign);

  const sendAndResponseBarData = [
    { name: 'Danh sách hợp lệ', value: metrics.validEmailCount, fill: '#475569' },
    { name: 'Đã gửi thành công', value: metrics.sentSuccess1, fill: '#2563EB' },
    { name: 'Xác nhận mở', value: metrics.openedCount, fill: '#0D9488' },
    { name: 'Đã phản hồi', value: metrics.respondedCount, fill: '#16A34A' },
    { name: 'Chưa phản hồi', value: metrics.notRespondedCount, fill: '#F59E0B' },
    { name: 'Gửi thất bại', value: metrics.sentFailed1 + metrics.bounced1, fill: '#DC2626' },
  ];

  const emailStatusPieData = [
    { name: 'Đã gửi thành công', value: metrics.sentSuccess1, color: '#2563EB' },
    { name: 'Gửi thất bại / Bounce', value: metrics.sentFailed1 + metrics.bounced1, color: '#DC2626' },
    { name: 'Chưa gửi', value: metrics.unsent1, color: '#94A3B8' },
    { name: 'Đang chờ xác nhận', value: metrics.pendingConfirm1, color: '#F59E0B' },
  ].filter((d) => d.value > 0);

  const statCards = [
    {
      label: 'Tổng người trong danh sách',
      value: metrics.totalRecipients,
      sub: `${metrics.validEmailCount} email hợp lệ`,
      icon: Users,
      tone: 'text-[#1E293B]',
    },
    {
      label: 'Email gửi thành công (L1)',
      value: metrics.sentSuccess1,
      sub: `Tỷ lệ gửi: ${metrics.sendSuccessRate}%`,
      icon: MailCheck,
      tone: 'text-[#2563EB]',
    },
    {
      label: 'Email gửi thất bại',
      value: metrics.sentFailed1 + metrics.bounced1,
      sub: `${metrics.bounced1} bị trả lại (Bounce)`,
      icon: XCircle,
      tone: 'text-[#DC2626]',
    },
    {
      label: 'Email xác nhận đã mở',
      value: metrics.openedCount,
      sub: `${metrics.unknownOpenCount} chưa xác định`,
      icon: MailOpen,
      tone: 'text-[#0D9488]',
    },
    {
      label: 'Số người đã phản hồi',
      value: metrics.respondedCount,
      sub: `Trước nhắc: ${metrics.respondedBeforeReminderCount} · Sau nhắc: ${metrics.respondedAfterReminderCount}`,
      icon: CheckCircle2,
      tone: 'text-[#16A34A]',
    },
    {
      label: 'Số người chưa phản hồi',
      value: metrics.notRespondedCount,
      sub: `${metrics.manualCheckCount} cần kiểm tra thủ công`,
      icon: Clock,
      tone: 'text-[#D97706]',
    },
    {
      label: 'Tỷ lệ gửi email thành công',
      value: `${metrics.sendSuccessRate}%`,
      sub: `${metrics.sentSuccess1}/${metrics.validEmailCount} email hợp lệ`,
      icon: Send,
      tone: 'text-[#2563EB]',
    },
    {
      label: 'Tỷ lệ phản hồi chung',
      value: `${metrics.responseRate}%`,
      sub: `Trước nhắc ${metrics.responseRateBeforeReminder}% -> Sau nhắc ${metrics.responseRateAfterReminder}%`,
      icon: TrendingUp,
      tone: 'text-[#0D9488]',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Campaign Filter Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-[#1E293B]">
            Tổng quan kỳ lấy ý kiến phản hồi
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {selectedAcademicYear ? `Năm học ${selectedAcademicYear.name} · ` : ''}
            {selectedCampaign
              ? `${selectedCampaign.code} · ${selectedCampaign.targetAudience} · ${selectedCampaign.startDate} đến ${selectedCampaign.endDate}`
              : 'Chưa có kỳ lấy ý kiến nào trong năm học này'}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 min-w-0 w-full md:w-auto">
          <label htmlFor="dashboard-campaign-select" className="text-sm font-medium text-slate-700 whitespace-nowrap shrink-0">
            Lọc theo kỳ:
          </label>
          <select
            id="dashboard-campaign-select"
            value={selectedCampaign?.id ?? ''}
            onChange={(e) => onSelectCampaign(e.target.value)}
            className="w-full md:w-72 min-w-0 px-3 py-2 text-sm bg-white border border-slate-300 rounded-md text-[#1E293B] focus:outline-none focus:ring-2 focus:ring-[#2563EB] truncate"
          >
            {campaigns.length === 0 && <option value="">Chưa có kỳ lấy ý kiến</option>}
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} - {c.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 8 Primary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {statCards.map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col justify-between gap-2"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-xs font-medium text-slate-500">{card.label}</span>
                <Icon className={`w-4 h-4 shrink-0 ${card.tone}`} />
              </div>
              <div className={`text-2xl font-bold tabular-nums ${card.tone}`}>
                {card.value}
              </div>
              <div className="text-xs text-slate-500 tabular-nums">{card.sub}</div>
            </div>
          );
        })}
      </div>

      {/* Reminder Round 2 Effectiveness Strip */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-slate-100">
          <div>
            <h3 className="text-sm font-semibold text-[#1E293B]">
              Hiệu quả tự động lọc &amp; gửi email nhắc lần 2
            </h3>
            <p className="text-xs text-slate-500">
              So sánh tỷ lệ phản hồi trước và sau khi gửi nhắc cho nhóm chưa phản hồi
            </p>
          </div>
          <div className="text-xs font-medium text-[#0D9488] tabular-nums">
            Tỷ lệ phản hồi bổ sung sau nhắc: {metrics.additionalResponseRateAfterReminder}%
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-4 pt-4">
          <div>
            <div className="text-xs text-slate-500">Đã nhận thư Lần 1</div>
            <div className="text-lg font-bold text-[#1E293B] tabular-nums mt-1">
              {metrics.receivedRound1Count}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Phản hồi trước nhắc</div>
            <div className="text-lg font-bold text-[#0D9488] tabular-nums mt-1">
              {metrics.respondedBeforeReminderCount} ({metrics.responseRateBeforeReminder}%)
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Chưa phản hồi (Lọc nhắc)</div>
            <div className="text-lg font-bold text-[#D97706] tabular-nums mt-1">
              {metrics.notRespondedCount}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Đã gửi nhắc Lần 2</div>
            <div className="text-lg font-bold text-[#2563EB] tabular-nums mt-1">
              {metrics.reminderTargetCount}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Nhắc L2 thành công / lỗi</div>
            <div className="text-lg font-bold text-[#1E293B] tabular-nums mt-1">
              {metrics.reminderSentSuccessCount} /{' '}
              <span className="text-[#DC2626]">{metrics.reminderSentFailedCount}</span>
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Phản hồi sau khi nhắc</div>
            <div className="text-lg font-bold text-[#16A34A] tabular-nums mt-1">
              {metrics.respondedAfterReminderCount}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Vẫn chưa phản hồi sau nhắc</div>
            <div className="text-lg font-bold text-[#DC2626] tabular-nums mt-1">
              {metrics.stillNotRespondedAfterReminderCount}
            </div>
          </div>
        </div>
      </div>

      {/* 4 Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Chart 1: Email & Response Funnel */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ tỷ lệ gửi email và phản hồi
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            Phân bố số lượng người nhận theo từng giai đoạn triển khai khảo sát
          </p>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={sendAndResponseBarData} margin={{ top: 8, right: 16, left: 0, bottom: 24 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11, fill: '#475569' }}
                  interval={0}
                  angle={-15}
                  textAnchor="end"
                />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#475569' }} />
                <Tooltip />
                <Bar dataKey="value" name="Số lượng" radius={[4, 4, 0, 0]}>
                  {sendAndResponseBarData.map((entry) => (
                    <Cell key={entry.name} fill={entry.fill} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Chart 2: Email Status Breakdown */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ trạng thái gửi email (Lần 1)
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            Tỷ trọng thư đã gửi, lỗi gửi/trả lại, chờ xác nhận và chưa gửi
          </p>
          <div className="h-64">
            {emailStatusPieData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                Chưa có dữ liệu người nhận trong kỳ này
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={emailStatusPieData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={52}
                    outerRadius={84}
                    paddingAngle={2}
                  >
                    {emailStatusPieData.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Chart 3: Responses over time */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ số lượng phản hồi theo thời gian
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            Số lượt phản hồi ghi nhận theo ngày và đường tích lũy tổng phản hồi
          </p>
          <div className="h-64">
            {timelineData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                Chưa có dữ liệu phản hồi theo ngày
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={timelineData} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#475569' }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Line
                    type="monotone"
                    dataKey="count"
                    name="Phản hồi trong ngày"
                    stroke="#2563EB"
                    strokeWidth={2}
                  />
                  <Line
                    type="monotone"
                    dataKey="cumulative"
                    name="Tích lũy phản hồi"
                    stroke="#0D9488"
                    strokeWidth={2}
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Chart 4: Campaign comparison */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ so sánh kết quả giữa các kỳ lấy ý kiến
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            Đối sánh tỷ lệ gửi thành công (%) và tỷ lệ phản hồi (%) giữa các kỳ
          </p>
          <div className="h-64">
            {comparisonData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                Chưa có dữ liệu so sánh giữa các kỳ
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={comparisonData} margin={{ top: 8, right: 16, left: 0, bottom: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis dataKey="code" tick={{ fontSize: 11, fill: '#475569' }} />
                  <YAxis domain={[0, 100]} unit="%" tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar
                    dataKey="sendSuccessRate"
                    name="Tỷ lệ gửi thành công (%)"
                    fill="#2563EB"
                    radius={[4, 4, 0, 0]}
                  />
                  <Bar
                    dataKey="responseRate"
                    name="Tỷ lệ phản hồi (%)"
                    fill="#0D9488"
                    radius={[4, 4, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
