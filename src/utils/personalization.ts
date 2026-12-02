import type { Campaign, EmailTemplateConfig, Recipient } from '../types/survey';

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeEmailHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*(["'])\s*javascript:[^"']*\1/gi, 'href="#"')
    .replace(/src\s*=\s*(["'])\s*javascript:[^"']*\1/gi, 'src=""');
}

export interface PersonalizedEmailResult {
  to: string;
  subject: string;
  html: string;
  text: string;
}

function replaceVariables(
  raw: string,
  vars: Record<string, string>,
  escapeValues: boolean
): string {
  return raw.replace(
    /\{\{\s*(ho_ten|email|don_vi|ten_ky_khao_sat|link_khao_sat|ten_nguoi_gui)\s*\}\}/g,
    (_, key: string) => {
      const value = vars[key] ?? '';
      return escapeValues ? escapeHtml(value) : value;
    }
  );
}

export function renderEmailTemplate(
  template: EmailTemplateConfig,
  recipient: Pick<Recipient, 'fullName' | 'email' | 'department'>,
  campaign: Pick<Campaign, 'name' | 'surveyUrl'>,
  options?: { trackingPixelUrl?: string }
): PersonalizedEmailResult {
  const surveyLink = (template.surveyUrlOverride || campaign.surveyUrl || '').trim();
  const vars: Record<string, string> = {
    ho_ten: recipient.fullName || '',
    email: recipient.email || '',
    don_vi: recipient.department || '',
    ten_ky_khao_sat: campaign.name || '',
    link_khao_sat: surveyLink,
    ten_nguoi_gui: template.senderName || '',
  };

  const subject = replaceVariables(template.subject || '', vars, false).trim();
  const safeBody = sanitizeEmailHtml(replaceVariables(template.htmlBody || '', vars, true));
  const safeSignature = sanitizeEmailHtml(
    replaceVariables(template.signatureHtml || '', vars, true)
  );

  const logoBlock = template.logoUrl
    ? `<div style="margin-bottom:16px;"><img src="${escapeHtml(template.logoUrl)}" alt="Logo đơn vị" style="max-height:56px;width:auto;display:block;" /></div>`
    : '';

  const trackingImg = options?.trackingPixelUrl
    ? `<img src="${escapeHtml(options.trackingPixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;opacity:0;" />`
    : '';

  const html = `
<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;line-height:1.65;color:#1E293B;max-width:660px;margin:0 auto;padding:24px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:8px;">
  ${logoBlock}
  <div>${safeBody}</div>
  ${
    safeSignature
      ? `<hr style="border:none;border-top:1px solid #E2E8F0;margin:24px 0 16px;" /><div style="font-size:13px;color:#475569;">${safeSignature}</div>`
      : ''
  }
  ${trackingImg}
</div>`.trim();

  const plainText = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    to: recipient.email,
    subject,
    html,
    text: plainText,
  };
}
