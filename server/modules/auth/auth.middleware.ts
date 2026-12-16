import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';

import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { AuthenticatedWebSocketUser } from '@/shared/types.js';
import { IS_PLATFORM } from '@/shared/utils.js';

import { appConfigDb, revokedAuthSessionsDb, userDb } from '../database/index.js';

type DecodedAuthToken = {
  userId?: number;
  username?: string;
  /** Sign-in id shared by a login's token and all its refreshes; absent on tokens issued before revocation existed. */
  sid?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
};

type JwtAdapter = {
  sign(payload: Record<string, unknown>, secret: string, options: { expiresIn: string | number }): string;
  verify(token: string, secret: string): string | DecodedAuthToken;
  TokenExpiredError: new (...args: any[]) => Error;
};

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as JwtAdapter;

type TokenUserInput = {
  id: number | bigint;
  username: string;
};

type AuthenticatedHttpRequest = Request & {
  user?: {
    id: number;
    username: string;
    [key: string]: unknown;
  };
  authSessionId?: string;
};

const TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
const AUTH_COOKIE_NAME = 'mintcli_auth';

function parseCookieHeader(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) {
      continue;
    }
    const rawValue = trimmed.slice(prefix.length).trim();
    if (!rawValue) {
      return undefined;
    }
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return undefined;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) {
    return true;
  }
  const forwardedProto = req.headers?.['x-forwarded-proto'];
  const proto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (proto === 'https') {
    return true;
  }
  const cfVisitor = req.headers?.['cf-visitor'];
  return typeof cfVisitor === 'string' && cfVisitor.includes('"https"');
}

function appendSetCookie(res: Response, cookieValue: string): void {
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookieValue);
  } else if (typeof res.setHeader === 'function') {
    res.setHeader('Set-Cookie', cookieValue);
  }
}

/** Sets a same-origin HttpOnly auth cookie so <img>, <video>, and native browser downloads authenticate directly without JWTs in URLs. */
function setAuthSessionCookie(req: Request, res: Response, token: string): void {
  const parts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${TOKEN_LIFETIME_SECONDS}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));
}

function clearAuthSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${AUTH_COOKIE_NAME}=`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));
}

function isRevokedSession(decoded: DecodedAuthToken): boolean {
  return typeof decoded.sid === 'string' && revokedAuthSessionsDb.isRevoked(decoded.sid);
}

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET: string = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  const configuredKey = process.env.API_KEY;
  if (!configuredKey) {
    next();
    return;
  }

  const rawHeader = req.headers['x-api-key'];
  const apiKey = typeof rawHeader === 'string' ? rawHeader : '';
  const candidateBuf = Buffer.from(apiKey, 'utf8');
  const expectedBuf = Buffer.from(configuredKey, 'utf8');
  if (
    candidateBuf.byteLength !== expectedBuf.byteLength
    || !timingSafeEqual(candidateBuf, expectedBuf)
  ) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  next();
};

// JWT authentication middleware
const authenticateToken: RequestHandler = async (
  req: AuthenticatedHttpRequest,
  res: Response,
  next: NextFunction,
) => {
  // Platform mode: use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        res.status(500).json({ error: 'Platform mode: No user found in database' });
        return;
      }
      req.user = user;
      next();
      return;
    } catch (error) {
      console.error('Platform mode error:', error);
      res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
      return;
    }
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader ? authHeader.split(' ')[1] : undefined; // Bearer TOKEN
  let token: string | undefined = bearerToken;

  // Also check query param for SSE endpoints (EventSource can't set headers)
  if (!token && typeof req.query.token === 'string') {
    token = req.query.token;
  }

  // Safe read-only requests (<img>, <video>, native browser downloads) may
  // authenticate via the HttpOnly SameSite=Lax cookie set alongside the JWT.
  // Reject cross-site fetches as defense-in-depth alongside SameSite=Lax.
  const method = (req.method || 'GET').toUpperCase();
  const cookieToken = parseCookieHeader(
    typeof req.headers?.cookie === 'string' ? req.headers.cookie : undefined,
    AUTH_COOKIE_NAME,
  );
  if (
    !token
    && (method === 'GET' || method === 'HEAD')
    && req.headers?.['sec-fetch-site'] !== 'cross-site'
    && cookieToken
  ) {
    token = cookieToken;
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
    return;
  }

  try {
    const verified = jwt.verify(token, JWT_SECRET);
    if (!verified || typeof verified === 'string') {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'Invalid token',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }
    const decoded = verified as DecodedAuthToken;
    const userId = typeof decoded.userId === 'number' ? decoded.userId : Number(decoded.userId);
    if (!Number.isFinite(userId)) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'Invalid token',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }

    // Verify user still exists and is active
    const user = userDb.getUserById(userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }

    if (isRevokedSession(decoded)) {
      res.setHeader('X-Auth-Error', 'session-expired');
      res.status(401).json({
        error: 'Session ended. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
      return;
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    let refreshedToken: string | null = null;
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        // Keep the sign-in id so a later logout still covers the refreshed token.
        refreshedToken = generateToken(user, decoded.sid);
        res.setHeader('X-Refreshed-Token', refreshedToken);
        setAuthSessionCookie(req, res, refreshedToken);
      }
    }

    // Keep the HttpOnly cookie aligned for browsers that signed in via Bearer
    // header (including already-open tabs after a server upgrade).
    if (!refreshedToken && bearerToken && cookieToken !== bearerToken) {
      setAuthSessionCookie(req, res, bearerToken);
    }

    req.user = user;
    req.authSessionId = decoded.sid;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
      return;
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token. A new sign-in gets a fresh session id; refreshes pass the existing one.
const generateToken = (user: TokenUserInput, sessionId: string = randomUUID()): string => {
  return jwt.sign(
    {
      userId: Number(user.id),
      username: user.username,
      sid: sessionId,
    },
    JWT_SECRET,
    { expiresIn: TOKEN_LIFETIME_SECONDS },
  );
};

// Ends a sign-in: every token carrying this session id is refused from now on.
// The record only needs to outlive the newest token that could still carry it.
const revokeAuthSession = (sessionId: string): void => {
  revokedAuthSessionsDb.revoke(sessionId, Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS);
};

// WebSocket authentication function
const authenticateWebSocket = (token: string | null | undefined): AuthenticatedWebSocketUser | null => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const verified = jwt.verify(token, JWT_SECRET);
    if (!verified || typeof verified === 'string') {
      return null;
    }
    const decoded = verified as DecodedAuthToken;
    const userId = typeof decoded.userId === 'number' ? decoded.userId : Number(decoded.userId);
    if (!Number.isFinite(userId)) {
      return null;
    }
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(userId);
    if (!user || isRevokedSession(decoded)) {
      return null;
    }
    return { id: user.id, userId: user.id, username: user.username };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};

export {
  validateApiKey,
  authenticateToken,
  generateToken,
  revokeAuthSession,
  authenticateWebSocket,
  setAuthSessionCookie,
  clearAuthSessionCookie,
  JWT_SECRET,
};
