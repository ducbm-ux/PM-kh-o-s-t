import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';
import {
  OUTLOOK_LEAST_PRIVILEGE_SCOPES,
  buildMicrosoftGraphSendMailPayload,
  classifyMicrosoftGraphError,
  type ServerSenderAccountRecord,
} from '../utils/emailProviders';
import { getVaultKey } from './cryptoVault';

const DATA_DIR = path.resolve(process.cwd(), '.data');
const VAULT_FILE = path.join(DATA_DIR, 'smtp-vault.enc.json');
const ACCOUNTS_VAULT_FILE = path.join(DATA_DIR, 'email-accounts-vault.enc.json');

export interface SmtpVaultPayload {
  preferredProvider: 'gmail_oauth' | 'smtp';
  senderName: string;
  senderEmail: string;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  updatedAt: string;
}

export interface AccountsVaultPayload {
  accounts: ServerSenderAccountRecord[];
  updatedAt: string;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

export function saveEncryptedAccountsVault(payload: AccountsVaultPayload): void {
  ensureDataDir();
  const key = getVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(
    ACCOUNTS_VAULT_FILE,
    JSON.stringify({
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }),
    { mode: 0o600 }
  );
}

function loadLegacySmtpVault(): SmtpVaultPayload | null {
  if (!fs.existsSync(VAULT_FILE)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
    const key = getVaultKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(raw.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(raw.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8')) as SmtpVaultPayload;
  } catch {
    return null;
  }
}

export function loadEncryptedAccountsVault(): AccountsVaultPayload {
  if (fs.existsSync(ACCOUNTS_VAULT_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(ACCOUNTS_VAULT_FILE, 'utf8'));
      const key = getVaultKey();
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(raw.iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(raw.data, 'base64')),
        decipher.final(),
      ]);
      const parsed = JSON.parse(decrypted.toString('utf8')) as AccountsVaultPayload;
      if (Array.isArray(parsed.accounts)) {
        return parsed;
      }
    } catch {
      // Fall through to legacy migration / empty
    }
  }

  const legacy = loadLegacySmtpVault();
  if (legacy) {
    const migrated: ServerSenderAccountRecord = {
      id: 'acc_default_gmail',
      provider: 'gmail',
      authMode: legacy.preferredProvider,
      displayName: legacy.senderName || 'Phòng Đảm bảo chất lượng',
      email: legacy.senderEmail || legacy.user || '',
      isDefault: true,
      status:
        legacy.preferredProvider === 'smtp' && legacy.host && legacy.user && legacy.password
          ? 'connected'
          : 'disconnected',
      smtpHost: legacy.host,
      smtpPort: legacy.port,
      smtpSecure: legacy.secure,
      smtpUser: legacy.user,
      smtpPassword: legacy.password,
      updatedAt: legacy.updatedAt || new Date().toISOString(),
    };
    const payload = { accounts: [migrated], updatedAt: new Date().toISOString() };
    saveEncryptedAccountsVault(payload);
    return payload;
  }

  return { accounts: [], updatedAt: new Date().toISOString() };
}

export function loadEncryptedVault(): SmtpVaultPayload | null {
  const accounts = loadEncryptedAccountsVault().accounts;
  const gmailAcc =
    accounts.find((a) => a.provider === 'gmail' && a.isDefault) ||
    accounts.find((a) => a.provider === 'gmail');
  if (gmailAcc) {
    return {
      preferredProvider: gmailAcc.authMode === 'smtp' ? 'smtp' : 'gmail_oauth',
      senderName: gmailAcc.displayName,
      senderEmail: gmailAcc.email,
      host: gmailAcc.smtpHost || 'smtp.gmail.com',
      port: gmailAcc.smtpPort || 465,
      secure: gmailAcc.smtpSecure ?? true,
      user: gmailAcc.smtpUser || '',
      password: gmailAcc.smtpPassword || '',
      updatedAt: gmailAcc.updatedAt,
    };
  }
  return loadLegacySmtpVault();
}

export function saveEncryptedVault(payload: SmtpVaultPayload): void {
  ensureDataDir();
  const key = getVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(
    VAULT_FILE,
    JSON.stringify({
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }),
    { mode: 0o600 }
  );

  const vault = loadEncryptedAccountsVault();
  const idx = vault.accounts.findIndex(
    (a) => a.provider === 'gmail' && (a.id === 'acc_default_gmail' || a.isDefault)
  );
  const record: ServerSenderAccountRecord = {
    id: idx >= 0 ? vault.accounts[idx].id : 'acc_default_gmail',
    provider: 'gmail',
    authMode: payload.preferredProvider,
    displayName: payload.senderName,
    email: payload.senderEmail,
    isDefault:
      idx >= 0
        ? vault.accounts[idx].isDefault
        : !vault.accounts.some((a) => a.isDefault),
    status:
      payload.preferredProvider === 'smtp' &&
      payload.host &&
      payload.user &&
      payload.password
        ? 'connected'
        : idx >= 0
        ? vault.accounts[idx].status
        : 'disconnected',
    smtpHost: payload.host,
    smtpPort: payload.port,
    smtpSecure: payload.secure,
    smtpUser: payload.user,
    smtpPassword: payload.password,
    updatedAt: payload.updatedAt,
  };
  if (idx >= 0) {
    vault.accounts[idx] = { ...vault.accounts[idx], ...record };
  } else {
    vault.accounts.unshift(record);
  }
  vault.updatedAt = new Date().toISOString();
  saveEncryptedAccountsVault(vault);
}

export function updateStoredAccount(
  accountId: string,
  updater: (acc: ServerSenderAccountRecord) => ServerSenderAccountRecord
): ServerSenderAccountRecord | null {
  const vault = loadEncryptedAccountsVault();
  const idx = vault.accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) return null;
  const next = updater(vault.accounts[idx]);
  vault.accounts[idx] = next;
  vault.updatedAt = new Date().toISOString();
  saveEncryptedAccountsVault(vault);
  return next;
}

export function resolveMicrosoftAppCredentials(account: ServerSenderAccountRecord): {
  tenantId: string;
  clientId: string;
  clientSecret: string;
} {
  return {
    tenantId:
      (account.tenantId || process.env.MICROSOFT_TENANT_ID || 'common').trim() || 'common',
    clientId: (account.clientId || process.env.MICROSOFT_CLIENT_ID || '').trim(),
    clientSecret: (
      account.clientSecret ||
      process.env.MICROSOFT_CLIENT_SECRET ||
      ''
    ).trim(),
  };
}

export async function refreshMicrosoftAccessToken(
  accountId: string
): Promise<ServerSenderAccountRecord> {
  const vault = loadEncryptedAccountsVault();
  const account = vault.accounts.find((a) => a.id === accountId);
  if (!account || account.authMode !== 'outlook_graph') {
    throw new Error('Không tìm thấy tài khoản Outlook / Microsoft 365 tương ứng.');
  }
  if (!account.refreshToken) {
    updateStoredAccount(accountId, (acc) => ({
      ...acc,
      status: 'expired',
      lastError:
        'Phiên xác thực Microsoft đã hết hạn và không có refresh token. Vui lòng kết nối lại.',
      updatedAt: new Date().toISOString(),
    }));
    throw new Error(
      'Phiên xác thực Microsoft đã hết hạn. Vui lòng vào Cài đặt → Cấu hình hệ thống để kết nối lại tài khoản Microsoft.'
    );
  }

  const creds = resolveMicrosoftAppCredentials(account);
  if (!creds.clientId || !creds.clientSecret) {
    throw new Error('Thiếu Microsoft Client ID hoặc Client Secret để làm mới token.');
  }

  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: account.refreshToken,
    scope: OUTLOOK_LEAST_PRIVILEGE_SCOPES.join(' '),
  });

  const resp = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(
      creds.tenantId
    )}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    const classified = classifyMicrosoftGraphError(resp.status, data);
    updateStoredAccount(accountId, (acc) => ({
      ...acc,
      status: classified.shouldMarkExpired ? 'expired' : 'error',
      accessToken: classified.shouldMarkExpired ? undefined : acc.accessToken,
      refreshToken: classified.shouldMarkExpired ? undefined : acc.refreshToken,
      lastError: classified.userMessage,
      updatedAt: new Date().toISOString(),
    }));
    throw new Error(classified.userMessage);
  }

  const expiresAt = new Date(
    Date.now() + Math.max(60, Number(data.expires_in || 3600)) * 1000
  ).toISOString();

  const updated = updateStoredAccount(accountId, (acc) => ({
    ...acc,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || acc.refreshToken,
    tokenExpiresAt: expiresAt,
    status: 'connected',
    lastError: undefined,
    updatedAt: new Date().toISOString(),
  }));

  if (!updated) throw new Error('Không thể cập nhật token Microsoft trên máy chủ.');
  return updated;
}

export async function ensureValidMicrosoftAccessToken(
  accountId: string
): Promise<ServerSenderAccountRecord> {
  const vault = loadEncryptedAccountsVault();
  const account = vault.accounts.find((a) => a.id === accountId);
  if (!account || account.authMode !== 'outlook_graph') {
    throw new Error('Không tìm thấy tài khoản Outlook / Microsoft 365.');
  }
  if (!account.accessToken) {
    if (account.refreshToken) {
      return refreshMicrosoftAccessToken(accountId);
    }
    throw new Error(
      'Tài khoản Microsoft chưa được kết nối OAuth 2.0. Vui lòng nhấn "Kết nối tài khoản Microsoft".'
    );
  }
  const expiresMs = account.tokenExpiresAt ? Date.parse(account.tokenExpiresAt) : 0;
  if (expiresMs > 0 && Date.now() >= expiresMs - 120_000) {
    return refreshMicrosoftAccessToken(accountId);
  }
  return account;
}

export async function sendViaMicrosoftGraph(opts: {
  accountId: string;
  to: string;
  subject: string;
  html: string;
  attachments?: { filename: string; contentBase64: string; contentType: string }[];
  skip429Retry?: boolean;
}): Promise<{ messageId: string; senderEmail: string }> {
  let account = await ensureValidMicrosoftAccessToken(opts.accountId);
  const payload = buildMicrosoftGraphSendMailPayload({
    to: opts.to,
    subject: opts.subject,
    html: opts.html,
    attachments: opts.attachments,
    saveToSentItems: true,
  });

  const doSend = async (token: string) =>
    fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

  let resp = await doSend(account.accessToken!);
  if (resp.status === 401 && account.refreshToken) {
    account = await refreshMicrosoftAccessToken(opts.accountId);
    resp = await doSend(account.accessToken!);
  }

  if (resp.status === 429 && !opts.skip429Retry) {
    const retryAfter = resp.headers.get('Retry-After');
    const classified = classifyMicrosoftGraphError(429, null, retryAfter);
    const waitMs = Math.min((classified.retryAfterSec || 5) * 1000, 10_000);
    await new Promise((r) => setTimeout(r, waitMs));
    resp = await doSend(account.accessToken!);
  }

  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    const retryAfterHeader = resp.headers.get('Retry-After');
    const classified = classifyMicrosoftGraphError(resp.status, body, retryAfterHeader);
    if (classified.shouldMarkExpired) {
      updateStoredAccount(opts.accountId, (acc) => ({
        ...acc,
        status: 'expired',
        lastError: classified.userMessage,
        updatedAt: new Date().toISOString(),
      }));
    }
    const err = new Error(classified.userMessage) as Error & {
      httpStatus?: number;
      retryAfter?: string | null;
    };
    err.httpStatus = resp.status;
    err.retryAfter = retryAfterHeader;
    throw err;
  }

  const graphRequestId =
    resp.headers.get('request-id') ||
    resp.headers.get('client-request-id') ||
    `graph_${Date.now()}`;
  return {
    messageId: graphRequestId,
    senderEmail: account.email,
  };
}

function encodeMimeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function buildRawMimeEmail(opts: {
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; contentBase64: string; contentType: string }[];
}): string {
  const fromHeader = opts.fromName
    ? `${encodeMimeHeader(opts.fromName)} <${opts.fromEmail}>`
    : opts.fromEmail;
  const boundaryMixed = `mixed_${crypto.randomBytes(12).toString('hex')}`;
  const boundaryAlt = `alt_${crypto.randomBytes(12).toString('hex')}`;

  const lines: string[] = [
    `From: ${fromHeader}`,
    `To: ${opts.to}`,
    `Subject: ${encodeMimeHeader(opts.subject)}`,
    'MIME-Version: 1.0',
  ];

  if (opts.attachments && opts.attachments.length > 0) {
    lines.push(`Content-Type: multipart/mixed; boundary="${boundaryMixed}"`);
    lines.push('');
    lines.push(`--${boundaryMixed}`);
    lines.push(`Content-Type: multipart/alternative; boundary="${boundaryAlt}"`);
  } else {
    lines.push(`Content-Type: multipart/alternative; boundary="${boundaryAlt}"`);
  }

  lines.push('');
  lines.push(`--${boundaryAlt}`);
  lines.push('Content-Type: text/plain; charset="UTF-8"');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('');
  lines.push(Buffer.from(opts.text, 'utf8').toString('base64'));

  lines.push(`--${boundaryAlt}`);
  lines.push('Content-Type: text/html; charset="UTF-8"');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('');
  lines.push(Buffer.from(opts.html, 'utf8').toString('base64'));
  lines.push(`--${boundaryAlt}--`);

  if (opts.attachments && opts.attachments.length > 0) {
    for (const att of opts.attachments) {
      lines.push(`--${boundaryMixed}`);
      lines.push(
        `Content-Type: ${att.contentType || 'application/octet-stream'}; name="${encodeMimeHeader(
          att.filename
        )}"`
      );
      lines.push('Content-Transfer-Encoding: base64');
      lines.push(
        `Content-Disposition: attachment; filename="${encodeMimeHeader(att.filename)}"`
      );
      lines.push('');
      lines.push(att.contentBase64);
    }
    lines.push(`--${boundaryMixed}--`);
  }

  return lines.join('\r\n');
}

export async function sendViaGmailApi(opts: {
  gmailToken: string;
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; contentBase64: string; contentType: string }[];
}): Promise<{ messageId: string }> {
  const rawMime = buildRawMimeEmail(opts);
  const rawEncoded = Buffer.from(rawMime, 'utf8').toString('base64url');
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.gmailToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: rawEncoded }),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!res.ok) {
    const err = new Error(data.error?.message || `Gmail API HTTP ${res.status}`) as Error & {
      httpStatus?: number;
      retryAfter?: string | null;
    };
    err.httpStatus = res.status;
    err.retryAfter = res.headers.get('Retry-After');
    throw err;
  }
  return { messageId: data.id || '' };
}

export function createSmtpTransporterForAccount(acc: ServerSenderAccountRecord) {
  return nodemailer.createTransport({
    host: acc.smtpHost || 'smtp.gmail.com',
    port: acc.smtpPort || 465,
    secure: acc.smtpSecure ?? true,
    auth: {
      user: acc.smtpUser || '',
      pass: acc.smtpPassword || '',
    },
    connectionTimeout: 12000,
    greetingTimeout: 10000,
  });
}

export function createSmtpTransporter(vault: SmtpVaultPayload) {
  return nodemailer.createTransport({
    host: vault.host,
    port: vault.port,
    secure: vault.secure,
    auth: {
      user: vault.user,
      pass: vault.password,
    },
    connectionTimeout: 12000,
    greetingTimeout: 10000,
  });
}

export async function executeServerEmailTransport(payload: {
  account: ServerSenderAccountRecord;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; contentBase64: string; contentType: string }[];
  gmailAccessToken?: string;
}): Promise<{ messageId: string; providerStatusCode?: string }> {
  const acc = payload.account;
  if (acc.authMode === 'outlook_graph') {
    const sent = await sendViaMicrosoftGraph({
      accountId: acc.id,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      attachments: payload.attachments,
      skip429Retry: true,
    });
    return { messageId: sent.messageId, providerStatusCode: '202_ACCEPTED' };
  }
  if (acc.authMode === 'gmail_oauth') {
    const token = payload.gmailAccessToken || '';
    if (!token) {
      const err = new Error(
        'Chưa có mã truy cập Gmail OAuth 2.0 trong phiên hiện tại. Vui lòng kết nối lại Gmail hoặc chuyển sang App Password SMTP.'
      ) as Error & { httpStatus?: number };
      err.httpStatus = 401;
      throw err;
    }
    const sent = await sendViaGmailApi({
      gmailToken: token,
      fromName: acc.displayName,
      fromEmail: acc.email || 'me',
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      attachments: payload.attachments,
    });
    return { messageId: sent.messageId, providerStatusCode: '200_OK' };
  }

  const transporter = createSmtpTransporterForAccount(acc);
  const fromAddr = acc.email || acc.smtpUser;
  const info = await transporter.sendMail({
    from: `"${acc.displayName}" <${fromAddr}>`,
    to: payload.to,
    subject: payload.subject,
    html: payload.html,
    text: payload.text,
    attachments: payload.attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.contentBase64, 'base64'),
      contentType: a.contentType,
    })),
  });
  return { messageId: info.messageId || '', providerStatusCode: '250_OK' };
}
