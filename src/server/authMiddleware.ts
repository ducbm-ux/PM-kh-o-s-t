import type { NextFunction, Request, Response } from 'express';
import type { PermissionKey, UserProfile } from '../types/survey';
import { hasPermission } from '../utils/permissions';
import type { InternalDb } from './internalDb';

export const SESSION_COOKIE_NAME = 'qa_session';

export interface AuthedRequest extends Request {
  authUser?: UserProfile;
  sessionToken?: string;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function extractSessionToken(req: Request): {
  token: string;
  viaCookie: boolean;
} {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) return { token, viaCookie: false };
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
  return { token: cookieToken, viaCookie: Boolean(cookieToken) };
}

export function createAuthMiddleware(internalDb: InternalDb) {
  function isAllowedOrigin(origin: string | undefined, req: Request): boolean {
    if (!origin) return true;
    const host = req.get('x-forwarded-host') || req.get('host') || '';
    try {
      const originUrl = new URL(origin);
      if (host && originUrl.host.toLowerCase() === host.toLowerCase()) {
        return true;
      }
    } catch {
      return false;
    }

    const cfg = internalDb.getServerDbConfigInternal();
    const rawAllow = [
      process.env.CORS_ALLOWED_ORIGINS || '',
      cfg.corsOrigins || '',
      cfg.publicDomain || '',
    ]
      .join(',')
      .split(',')
      .map((s) => s.trim().replace(/\/$/, '').toLowerCase())
      .filter(Boolean);

    return rawAllow.includes(origin.replace(/\/$/, '').toLowerCase());
  }

  function applyCorsHeaders(req: Request, res: Response, next: NextFunction): void {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin, req)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With, X-Gmail-Access-Token'
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  }

  function requireAuth(opts: { allowMustChangePassword?: boolean } = {}) {
    return (req: AuthedRequest, res: Response, next: NextFunction): void => {
      const { token, viaCookie } = extractSessionToken(req);
      if (!token) {
        res.status(401).json({ error: 'Vui lòng đăng nhập để sử dụng hệ thống.' });
        return;
      }

      // CSRF protection for cookie-based state-changing requests
      if (
        viaCookie &&
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())
      ) {
        const hasAjaxHeader =
          String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
        const originOk = req.headers.origin
          ? isAllowedOrigin(req.headers.origin, req)
          : hasAjaxHeader;
        if (!originOk && !hasAjaxHeader) {
          res.status(403).json({ error: 'Yêu cầu không vượt qua kiểm tra bảo mật CSRF.' });
          return;
        }
      }

      const user = internalDb.verifySessionToken(token);
      if (!user) {
        res.status(401).json({
          error: 'Phiên đăng nhập không hợp lệ, đã hết hạn hoặc tài khoản đã bị khóa.',
        });
        return;
      }

      if (user.mustChangePassword && !opts.allowMustChangePassword) {
        res.status(403).json({
          code: 'MUST_CHANGE_PASSWORD',
          error: 'Tài khoản bắt buộc đổi mật khẩu trước khi thao tác tiếp.',
        });
        return;
      }

      req.authUser = user;
      req.sessionToken = token;
      next();
    };
  }

  function requirePermission(...perms: PermissionKey[]) {
    return (req: AuthedRequest, res: Response, next: NextFunction): void => {
      const user = req.authUser;
      if (!user) {
        res.status(401).json({ error: 'Chưa xác thực người dùng.' });
        return;
      }
      if (user.role === 'admin') {
        next();
        return;
      }
      const roleCtx = {
        isAuthenticated: true,
        role: user.role,
        uid: user.uid,
        department: user.department,
        dataScope: user.dataScope,
        permissions: user.permissions,
      };
      const allowed = perms.some((p) => hasPermission(roleCtx, p));
      if (!allowed) {
        res.status(403).json({
          error: 'Bạn không có quyền thực hiện thao tác này.',
          requiredPermissions: perms,
        });
        return;
      }
      next();
    };
  }

  return {
    applyCorsHeaders,
    requireAuth,
    requirePermission,
  };
}
