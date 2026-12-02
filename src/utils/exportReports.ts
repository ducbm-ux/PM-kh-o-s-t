import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { Campaign, Recipient, SystemConfig } from '../types/survey';
import type { CampaignMetrics, DepartmentStatRow } from './statistics';
import type { ParsedRecipientRow } from './validation';

export interface ParsedWorkbookData {
  fileName: string;
  sheetNames: string[];
  sheets: Record<
    string,
    {
      headers: string[];
      rows: Record<string, unknown>[];
    }
  >;
}

export async function parseExcelWorkbook(file: File): Promise<ParsedWorkbookData> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  const sheets: ParsedWorkbookData['sheets'] = {};

  for (const sheetName of workbook.SheetNames) {
    const ws = workbook.Sheets[sheetName];
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      defval: '',
      blankrows: false,
    });

    if (matrix.length === 0) {
      sheets[sheetName] = { headers: [], rows: [] };
      continue;
    }

    const rawHeaders = (matrix[0] ?? []).map((h, i) => {
      const text = String(h ?? '').trim();
      return text || `Cột ${i + 1}`;
    });

    const rows: Record<string, unknown>[] = [];
    for (let r = 1; r < matrix.length; r += 1) {
      const arr = matrix[r] ?? [];
      const rowObj: Record<string, unknown> = {};
      let hasValue = false;
      rawHeaders.forEach((header, idx) => {
        const val = arr[idx] ?? '';
        if (String(val).trim() !== '') hasValue = true;
        rowObj[header] = val instanceof Date ? val.toISOString() : val;
      });
      if (hasValue) rows.push(rowObj);
    }

    sheets[sheetName] = { headers: rawHeaders, rows };
  }

  return {
    fileName: file.name,
    sheetNames: workbook.SheetNames,
    sheets,
  };
}

export function exportErrorRowsExcel(
  invalidRows: ParsedRecipientRow[],
  duplicateRows: ParsedRecipientRow[],
  campaignCode: string
): void {
  const allErrors = [...invalidRows, ...duplicateRows].map((r) => ({
    'Dòng số': r.rowIndex,
    STT: r.stt,
    'Họ và tên': r.fullName,
    Email: r.email,
    'Đơn vị': r.department,
    'Nhóm đối tượng': r.group,
    'Phân loại lỗi': r.status === 'duplicate' ? 'Trùng lặp' : 'Không hợp lệ',
    'Chi tiết lỗi': r.errorReason,
  }));

  const ws = XLSX.utils.json_to_sheet(allErrors);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Dong_loi');
  XLSX.writeFile(wb, `Danh_sach_loi_${campaignCode || 'khao_sat'}.xlsx`);
}

export function downloadRecipientSampleExcel(): void {
  const sample = [
    {
      STT: 1,
      'Họ và tên': 'PGS.TS. Nguyễn Minh Tuấn',
      Email: 'tuan.nm@hup.edu.vn',
      'Đơn vị': 'Khoa Dược lý - Dược lâm sàng',
      'Nhóm đối tượng': 'Giảng viên',
      'Ghi chú': 'Mẫu dữ liệu chuẩn',
    },
    {
      STT: 2,
      'Họ và tên': 'ThS. Trần Thị Lan Anh',
      Email: 'lananh.tt@hup.edu.vn',
      'Đơn vị': 'Bộ môn Bào chế',
      'Nhóm đối tượng': 'Giảng viên',
      'Ghi chú': '',
    },
    {
      STT: 3,
      'Họ và tên': 'Nguyễn Hoàng Long',
      Email: 'long.nh@sv.hup.edu.vn',
      'Đơn vị': 'Lớp K76-A1',
      'Nhóm đối tượng': 'Sinh viên',
      'Ghi chú': '',
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sample);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Danh_sach_nguoi_nhan');
  XLSX.writeFile(wb, 'Mau_danh_sach_nguoi_nhan.xlsx');
}

const SEND_STATUS_LABELS: Record<string, string> = {
  unsent: 'Chưa gửi',
  sending: 'Đang gửi',
  sent: 'Đã gửi thành công',
  failed: 'Gửi thất bại',
  bounced: 'Email bị trả lại (Bounce)',
  pending_confirm: 'Đang chờ xác nhận',
};

const OPEN_STATUS_LABELS: Record<string, string> = {
  opened: 'Đã mở email',
  not_recorded: 'Chưa ghi nhận mở email',
  unknown: 'Không xác định',
};

const RESPONSE_STATUS_LABELS: Record<string, string> = {
  responded: 'Đã phản hồi',
  not_responded: 'Chưa phản hồi',
  manual_check: 'Cần kiểm tra thủ công',
  unlisted: 'Ngoài danh sách gửi',
  duplicate_in_response: 'Trùng lặp trong file',
};

const REMINDER_STATUS_LABELS: Record<string, string> = {
  not_due: 'Chưa đến thời điểm nhắc',
  pending_confirm: 'Chờ xác nhận gửi',
  sent: 'Đã gửi nhắc thành công',
  failed: 'Gửi nhắc thất bại',
  responded_after: 'Đã phản hồi sau nhắc',
  not_responded_after: 'Chưa phản hồi sau nhắc',
};

function triggerDownloadBuffer(buffer: ArrayBuffer, fileName: string, mime: string): void {
  const blob = new Blob([buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function addRecipientSheet(
  wb: ExcelJS.Workbook,
  sheetTitle: string,
  list: Recipient[]
): void {
  const ws = wb.addWorksheet(sheetTitle.slice(0, 31));
  ws.columns = [
    { header: 'STT', key: 'stt', width: 7 },
    { header: 'Họ và tên', key: 'fullName', width: 26 },
    { header: 'Email', key: 'email', width: 28 },
    { header: 'Đơn vị', key: 'department', width: 24 },
    { header: 'Nhóm đối tượng', key: 'group', width: 18 },
    { header: 'Trạng thái gửi L1', key: 'send1', width: 22 },
    { header: 'Thời gian gửi L1', key: 'sentAt1', width: 22 },
    { header: 'Trạng thái mở', key: 'openStatus', width: 22 },
    { header: 'Trạng thái phản hồi', key: 'responseStatus', width: 22 },
    { header: 'Trạng thái nhắc L2', key: 'reminderStatus', width: 24 },
    { header: 'Ghi chú / Lỗi', key: 'notes', width: 28 },
  ];

  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' },
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left' };

  list.forEach((r, index) => {
    ws.addRow({
      stt: index + 1,
      fullName: r.fullName,
      email: r.email,
      department: r.department,
      group: r.group,
      send1: SEND_STATUS_LABELS[r.sendStatus1] ?? r.sendStatus1,
      sentAt1: r.sentAt1 ? new Date(r.sentAt1).toLocaleString('vi-VN') : '',
      openStatus: OPEN_STATUS_LABELS[r.openStatus] ?? r.openStatus,
      responseStatus: RESPONSE_STATUS_LABELS[r.responseStatus] ?? r.responseStatus,
      reminderStatus: REMINDER_STATUS_LABELS[r.reminderStatus] ?? r.reminderStatus,
      notes: r.sendError1 || r.reminderError || r.notes || '',
    });
  });
}

export async function exportTrackingExcel(
  recipients: Recipient[],
  campaignCode: string
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  addRecipientSheet(wb, 'Theo_doi_email', recipients);
  const buffer = await wb.xlsx.writeBuffer();
  triggerDownloadBuffer(
    buffer,
    `Theo_doi_tinh_trang_email_${campaignCode}.xlsx`,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
}

export async function exportFullCampaignExcel(
  campaign: Campaign,
  recipients: Recipient[],
  metrics: CampaignMetrics,
  deptStats: DepartmentStatRow[]
): Promise<void> {
  const wb = new ExcelJS.Workbook();

  // Sheet 1: Summary
  const summaryWs = wb.addWorksheet('Thong_ke_tong_hop');
  summaryWs.columns = [
    { header: 'Chỉ tiêu thống kê', key: 'label', width: 46 },
    { header: 'Giá trị', key: 'value', width: 24 },
  ];
  const h = summaryWs.getRow(1);
  h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };

  const summaryRows: [string, string | number][] = [
    ['Năm học', campaign.academicYearName || String(campaign.year)],
    ['Mã kỳ lấy ý kiến', campaign.code],
    ['Tên kỳ lấy ý kiến', campaign.name],
    ['Đối tượng lấy ý kiến', campaign.targetAudience],
    ['Thời gian thực hiện', `${campaign.startDate} đến ${campaign.endDate}`],
    ['Tổng số người trong danh sách', metrics.totalRecipients],
    ['Tổng số email hợp lệ', metrics.validEmailCount],
    ['Số email đã gửi thành công (Lần 1)', metrics.sentSuccess1],
    ['Số email gửi thất bại / Bounce (Lần 1)', metrics.sentFailed1 + metrics.bounced1],
    ['Tỷ lệ gửi email thành công (%)', `${metrics.sendSuccessRate}%`],
    ['Số email đã xác nhận mở', metrics.openedCount],
    ['Số email chưa ghi nhận mở', metrics.notRecordedOpenCount],
    ['Số email không xác định trạng thái mở', metrics.unknownOpenCount],
    ['Tổng số người đã phản hồi', metrics.respondedCount],
    ['Số người phản hồi trước khi nhắc', metrics.respondedBeforeReminderCount],
    ['Số người phản hồi sau khi nhắc lần 2', metrics.respondedAfterReminderCount],
    ['Số người chưa phản hồi', metrics.notRespondedCount],
    ['Số người cần kiểm tra thủ công', metrics.manualCheckCount],
    ['Tỷ lệ phản hồi chung (%)', `${metrics.responseRate}%`],
    ['Tỷ lệ phản hồi trước khi nhắc (%)', `${metrics.responseRateBeforeReminder}%`],
    ['Số người được gửi email nhắc lần 2 thành công', metrics.reminderSentSuccessCount],
    ['Số email nhắc lần 2 gửi thất bại', metrics.reminderSentFailedCount],
    ['Tỷ lệ phản hồi bổ sung sau nhắc (%)', `${metrics.additionalResponseRateAfterReminder}%`],
  ];
  summaryRows.forEach(([label, value]) => summaryWs.addRow({ label, value }));

  // Department table on Summary sheet
  summaryWs.addRow({});
  const deptHeader = summaryWs.addRow({
    label: 'Thống kê theo đơn vị',
    value: 'Tỷ lệ phản hồi (%)',
  });
  deptHeader.font = { bold: true };
  deptStats.forEach((d) => {
    summaryWs.addRow({
      label: `${d.department} (${d.responded}/${d.total} phản hồi)`,
      value: `${d.responseRate}%`,
    });
  });

  // Other required sheets
  addRecipientSheet(wb, 'Tong_hop_nguoi_nhan', recipients);
  addRecipientSheet(
    wb,
    'Da_gui_thanh_cong',
    recipients.filter((r) => r.sendStatus1 === 'sent')
  );
  addRecipientSheet(
    wb,
    'Gui_that_bai_L1',
    recipients.filter((r) => r.sendStatus1 === 'failed' || r.sendStatus1 === 'bounced')
  );
  addRecipientSheet(
    wb,
    'Da_mo_email',
    recipients.filter((r) => r.openStatus === 'opened')
  );
  addRecipientSheet(
    wb,
    'Da_phan_hoi',
    recipients.filter((r) => r.responseStatus === 'responded')
  );
  addRecipientSheet(
    wb,
    'Chua_phan_hoi',
    recipients.filter((r) => r.responseStatus === 'not_responded')
  );
  addRecipientSheet(
    wb,
    'Can_kiem_tra_thu_cong',
    recipients.filter((r) => r.responseStatus === 'manual_check')
  );
  addRecipientSheet(
    wb,
    'Nhac_L2_that_bai',
    recipients.filter((r) => r.reminderStatus === 'failed')
  );

  const buffer = await wb.xlsx.writeBuffer();
  triggerDownloadBuffer(
    buffer,
    `Bao_cao_thong_ke_${campaign.code}.xlsx`,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
}

async function fetchFontBase64(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Không tải được font ${url}`);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function exportCampaignPdfReport(
  campaign: Campaign,
  metrics: CampaignMetrics,
  deptStats: DepartmentStatRow[],
  systemConfig: Pick<SystemConfig, 'organizationName' | 'departmentName'>
): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  const [regularB64, boldB64] = await Promise.all([
    fetchFontBase64('/fonts/DejaVuSans.ttf'),
    fetchFontBase64('/fonts/DejaVuSans-Bold.ttf'),
  ]);

  doc.addFileToVFS('DejaVuSans.ttf', regularB64);
  doc.addFont('DejaVuSans.ttf', 'DejaVuSans', 'normal');
  doc.addFileToVFS('DejaVuSans-Bold.ttf', boldB64);
  doc.addFont('DejaVuSans-Bold.ttf', 'DejaVuSans', 'bold');
  doc.setFont('DejaVuSans', 'normal');

  // Header
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(30, 41, 59);
  doc.text(systemConfig.organizationName.toUpperCase(), 14, 16);
  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(71, 85, 105);
  doc.text(systemConfig.departmentName || 'Phòng Đảm bảo chất lượng', 14, 21);

  doc.setDrawColor(203, 213, 225);
  doc.line(14, 24, 196, 24);

  // Title
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(15);
  doc.setTextColor(15, 23, 42);
  doc.text('BÁO CÁO TỔNG HỢP KẾT QUẢ LẤY Ý KIẾN PHẢN HỒI', 105, 33, { align: 'center' });

  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(51, 65, 85);
  doc.text(`Kỳ lấy ý kiến: ${campaign.name} (${campaign.code})`, 14, 42);
  doc.text(
    `Năm học: ${campaign.academicYearName || campaign.year}  |  Đối tượng: ${campaign.targetAudience}  |  Năm thực hiện: ${campaign.year}`,
    14,
    48
  );
  doc.text(
    `Thời gian thực hiện: ${campaign.startDate} đến ${campaign.endDate}  |  Ngày xuất báo cáo: ${new Date().toLocaleDateString('vi-VN')}`,
    14,
    54
  );

  // Key Metrics Table
  autoTable(doc, {
    startY: 60,
    styles: { font: 'DejaVuSans', fontSize: 9, cellPadding: 2.5 },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' },
    head: [['Chỉ số thống kê', 'Số lượng / Tỷ lệ', 'Chỉ số nhắc phản hồi (Lần 2)', 'Số lượng / Tỷ lệ']],
    body: [
      [
        'Tổng số người trong danh sách',
        String(metrics.totalRecipients),
        'Phản hồi trước khi nhắc',
        `${metrics.respondedBeforeReminderCount} (${metrics.responseRateBeforeReminder}%)`,
      ],
      [
        'Tổng số email hợp lệ',
        String(metrics.validEmailCount),
        'Đã gửi email nhắc lần 2',
        String(metrics.reminderSentSuccessCount),
      ],
      [
        'Email đã gửi thành công (L1)',
        `${metrics.sentSuccess1} (${metrics.sendSuccessRate}%)`,
        'Gửi nhắc lần 2 thất bại',
        String(metrics.reminderSentFailedCount),
      ],
      [
        'Email gửi thất bại / Bounce (L1)',
        String(metrics.sentFailed1 + metrics.bounced1),
        'Phản hồi sau khi nhắc',
        `${metrics.respondedAfterReminderCount} (${metrics.additionalResponseRateAfterReminder}%)`,
      ],
      [
        'Email đã xác nhận mở',
        String(metrics.openedCount),
        'Chưa phản hồi sau nhắc',
        String(metrics.stillNotRespondedAfterReminderCount),
      ],
      [
        'Tổng số người đã phản hồi',
        `${metrics.respondedCount} (${metrics.responseRate}%)`,
        'Cần kiểm tra thủ công',
        String(metrics.manualCheckCount),
      ],
    ],
  });

  // Vector Visual Bar Chart in PDF
  const afterTableY = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 8;
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('Biểu đồ tổng quan tỷ lệ gửi và phản hồi', 14, afterTableY);

  const chartBaseY = afterTableY + 6;
  const barMaxWidth = 110;
  const chartItems = [
    { label: 'Tỷ lệ gửi thành công', pct: metrics.sendSuccessRate, color: [37, 99, 235] as [number, number, number] },
    { label: 'Phản hồi trước nhắc', pct: metrics.responseRateBeforeReminder, color: [13, 148, 136] as [number, number, number] },
    { label: 'Tổng tỷ lệ phản hồi', pct: metrics.responseRate, color: [22, 163, 74] as [number, number, number] },
  ];

  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(9);
  chartItems.forEach((item, idx) => {
    const y = chartBaseY + idx * 9;
    doc.setTextColor(51, 65, 85);
    doc.text(item.label, 14, y + 4.5);
    doc.setFillColor(241, 245, 249);
    doc.rect(62, y, barMaxWidth, 5.5, 'F');
    doc.setFillColor(...item.color);
    doc.rect(62, y, Math.max(0, Math.min(barMaxWidth, (item.pct / 100) * barMaxWidth)), 5.5, 'F');
    doc.setTextColor(15, 23, 42);
    doc.text(`${item.pct}%`, 176, y + 4.5);
  });

  // Department Breakdown Table
  const deptStartY = chartBaseY + chartItems.length * 9 + 8;
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(11);
  doc.text('Thống kê chi tiết theo đơn vị', 14, deptStartY);

  autoTable(doc, {
    startY: deptStartY + 4,
    styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2 },
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
    head: [['Đơn vị công tác', 'Tổng số', 'Đã gửi L1', 'Đã phản hồi', 'Chưa phản hồi', 'Tỷ lệ phản hồi']],
    body: deptStats.slice(0, 18).map((d) => [
      d.department,
      String(d.total),
      String(d.sent),
      String(d.responded),
      String(d.notResponded),
      `${d.responseRate}%`,
    ]),
  });

  doc.save(`Bao_cao_tong_hop_${campaign.code}.pdf`);
}
