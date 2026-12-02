import { useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Download, FileSpreadsheet, FileText } from 'lucide-react';
import type { AcademicYear, Campaign, Recipient, SystemConfig } from '../../types/survey';
import {
  computeCampaignComparison,
  computeCampaignMetrics,
  computeDepartmentBreakdown,
} from '../../utils/statistics';
import {
  exportCampaignPdfReport,
  exportFullCampaignExcel,
} from '../../utils/exportReports';

interface ReportsViewProps {
  campaigns: Campaign[];
  selectedAcademicYear?: AcademicYear | null;
  campaign: Campaign | null;
  recipients: Recipient[];
  recipientsByCampaign: Record<string, Recipient[]>;
  systemConfig: SystemConfig;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function ReportsView({
  campaigns,
  selectedAcademicYear,
  campaign,
  recipients,
  recipientsByCampaign,
  systemConfig,
  onNotify,
}: ReportsViewProps) {
  const [exportingExcel, setExportingExcel] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [summaryTab, setSummaryTab] = useState<
    'before_reminder' | 'after_reminder' | 'not_responded' | 'failed_r1' | 'failed_r2'
  >('before_reminder');

  if (!campaign) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-slate-500">
        {selectedAcademicYear
          ? `Năm học ${selectedAcademicYear.name} chưa có kỳ lấy ý kiến nào để tổng hợp báo cáo.`
          : 'Vui lòng chọn một kỳ lấy ý kiến để tổng hợp báo cáo thống kê.'}
      </div>
    );
  }

  const academicYearLabel =
    selectedAcademicYear?.name || campaign.academicYearName || String(campaign.year);
  const metrics = computeCampaignMetrics(recipients);
  const deptStats = computeDepartmentBreakdown(recipients);
  const comparisonData = computeCampaignComparison(campaigns, recipientsByCampaign);

  const handleExportExcel = async () => {
    setExportingExcel(true);
    try {
      await exportFullCampaignExcel(campaign, recipients, metrics, deptStats);
      onNotify('success', 'Đã xuất báo cáo thống kê Excel (.xlsx) đầy đủ các sheet.');
    } catch (err) {
      onNotify(
        'error',
        `Xuất Excel thất bại: ${err instanceof Error ? err.message : 'Lỗi không xác định'}`
      );
    } finally {
      setExportingExcel(false);
    }
  };

  const handleExportPdf = async () => {
    setExportingPdf(true);
    try {
      await exportCampaignPdfReport(campaign, metrics, deptStats, systemConfig);
      onNotify('success', 'Đã xuất báo cáo tổng quan PDF tiếng Việt.');
    } catch (err) {
      onNotify(
        'error',
        `Xuất PDF thất bại: ${err instanceof Error ? err.message : 'Lỗi không xác định'}`
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const summaryList = (() => {
    switch (summaryTab) {
      case 'before_reminder':
        return recipients.filter(
          (r) => r.responseStatus === 'responded' && r.reminderStatus !== 'responded_after'
        );
      case 'after_reminder':
        return recipients.filter((r) => r.reminderStatus === 'responded_after');
      case 'not_responded':
        return recipients.filter((r) => r.responseStatus === 'not_responded');
      case 'failed_r1':
        return recipients.filter(
          (r) => r.sendStatus1 === 'failed' || r.sendStatus1 === 'bounced'
        );
      case 'failed_r2':
        return recipients.filter((r) => r.reminderStatus === 'failed');
    }
  })();

  return (
    <div className="space-y-6">
      {/* Header & Export Actions */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="text-xs font-mono text-slate-500">
            {systemConfig.organizationName} · Năm học {academicYearLabel} · {campaign.code}
          </div>
          <h2 className="text-lg font-semibold text-[#1E293B]">
            Báo cáo thống kê — {campaign.name}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Thời gian thực hiện: {campaign.startDate} → {campaign.endDate} · Ngày lập báo cáo:{' '}
            {new Date().toLocaleDateString('vi-VN')}
          </p>
        </div>

        <div className="flex flex-wrap gap-2.5 shrink-0">
          <button
            type="button"
            disabled={exportingExcel}
            onClick={() => void handleExportExcel()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#0D9488] rounded-md hover:bg-teal-700 disabled:opacity-50"
          >
            <FileSpreadsheet className="w-4 h-4" />
            {exportingExcel ? 'Đang xuất Excel...' : 'Xuất Excel (.xlsx)'}
          </button>
          <button
            type="button"
            disabled={exportingPdf}
            onClick={() => void handleExportPdf()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#2563EB] rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            <FileText className="w-4 h-4" />
            {exportingPdf ? 'Đang xuất PDF...' : 'Xuất PDF trình lãnh đạo'}
          </button>
        </div>
      </div>

      {/* All Required Statistical Indicators (7.1 & IX.5) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-[#1E293B] mb-4">
          Bảng tổng hợp các chỉ số thống kê Đảm bảo chất lượng
        </h3>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 text-sm">
          {[
            ['Tổng người trong danh sách', metrics.totalRecipients],
            ['Tổng email hợp lệ', metrics.validEmailCount],
            ['Email đã gửi (L1)', `${metrics.sentSuccess1} (${metrics.sendSuccessRate}%)`],
            ['Email gửi thất bại (L1)', metrics.sentFailed1 + metrics.bounced1],
            ['Đã xác nhận mở email', metrics.openedCount],
            ['Chưa ghi nhận mở email', metrics.notRecordedOpenCount],
            ['Đã phản hồi tổng hợp', `${metrics.respondedCount} (${metrics.responseRate}%)`],
            ['Phản hồi trước nhắc', `${metrics.respondedBeforeReminderCount} (${metrics.responseRateBeforeReminder}%)`],
            ['Phản hồi sau khi nhắc', `${metrics.respondedAfterReminderCount} (+${metrics.additionalResponseRateAfterReminder}%)`],
            ['Chưa phản hồi / Kiểm tra tay', `${metrics.notRespondedCount} / ${metrics.manualCheckCount}`],
          ].map(([label, val]) => (
            <div key={String(label)} className="border border-slate-200 rounded p-3 bg-slate-50/60">
              <div className="text-xs text-slate-500">{label}</div>
              <div className="text-lg font-bold text-[#1E293B] tabular-nums mt-1">{val}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Charts: Department Breakdown & Campaign Comparison */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ thống kê phản hồi theo đơn vị
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            So sánh số lượng đã phản hồi và chưa phản hồi tại từng đơn vị
          </p>
          <div className="h-72">
            {deptStats.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                Chưa có dữ liệu đơn vị
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={deptStats.slice(0, 10)} margin={{ top: 8, right: 16, left: 0, bottom: 32 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis
                    dataKey="department"
                    tick={{ fontSize: 10, fill: '#475569' }}
                    interval={0}
                    angle={-18}
                    textAnchor="end"
                  />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar dataKey="responded" name="Đã phản hồi" fill="#0D9488" stackId="a" />
                  <Bar dataKey="notResponded" name="Chưa phản hồi" fill="#F59E0B" stackId="a" />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-[#1E293B] mb-1">
            Biểu đồ so sánh giữa các kỳ khảo sát
          </h3>
          <p className="text-xs text-slate-500 mb-4">
            Đối sánh tỷ lệ gửi thành công và tỷ lệ phản hồi theo từng kỳ
          </p>
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={comparisonData} margin={{ top: 8, right: 16, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis dataKey="code" tick={{ fontSize: 11, fill: '#475569' }} />
                <YAxis domain={[0, 100]} unit="%" tick={{ fontSize: 11, fill: '#475569' }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="sendSuccessRate" name="Tỷ lệ gửi (%)" fill="#2563EB" />
                <Bar dataKey="responseRate" name="Tỷ lệ phản hồi (%)" fill="#0D9488" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* End-of-Campaign Summary Lists (Section IX.6) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-[#1E293B]">
            Tổng hợp danh sách cuối kỳ &amp; Hiệu quả nhắc lần 2
          </h3>
          <div className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded-md">
            {(
              [
                ['before_reminder', 'Phản hồi trước nhắc'],
                ['after_reminder', 'Phản hồi sau nhắc'],
                ['not_responded', 'Chưa phản hồi'],
                ['failed_r1', 'Gửi L1 thất bại'],
                ['failed_r2', 'Nhắc L2 thất bại'],
              ] as [typeof summaryTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSummaryTab(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                  summaryTab === key
                    ? 'bg-white text-[#1E293B] shadow-sm'
                    : 'text-slate-600 hover:text-[#1E293B]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded max-h-72">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <th className="py-2.5 px-3">STT</th>
                <th className="py-2.5 px-3">Họ và tên</th>
                <th className="py-2.5 px-3">Email</th>
                <th className="py-2.5 px-3">Đơn vị</th>
                <th className="py-2.5 px-3">Chi tiết</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {summaryList.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500">
                    Không có bản ghi nào trong nhóm này.
                  </td>
                </tr>
              ) : (
                summaryList.map((r, i) => (
                  <tr key={r.id}>
                    <td className="py-2 px-3 tabular-nums text-slate-500">{i + 1}</td>
                    <td className="py-2 px-3 font-medium">{r.fullName}</td>
                    <td className="py-2 px-3 font-mono">{r.email}</td>
                    <td className="py-2 px-3">{r.department || '—'}</td>
                    <td className="py-2 px-3 text-slate-500">
                      {r.sendError1 ||
                        r.reminderError ||
                        (r.respondedAt
                          ? `Phản hồi lúc ${new Date(r.respondedAt).toLocaleString('vi-VN')}`
                          : '—')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
