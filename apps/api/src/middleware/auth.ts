import { AUTH_COOKIE_NAME, JWT_EXPIRES_IN_SECONDS } from '@virallens/shared';
import { CookieOptions, NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env';
import { AppError } from '../utils/errors';

const JwtPayloadSchema = z.object({
  sub: z.string().uuid(),
  email: z.string().email(),
});

export function getAuthCookieOptions(): CookieOptions {
  const isProd = env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    sameSite: isProd ? 'none' : 'lax',
    secure: isProd,
    path: '/',
    maxAge: JWT_EXPIRES_IN_SECONDS * 1000,
  };
}

export function getClearAuthCookieOptions(): CookieOptions {
  const isProd = env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    sameSite: isProd ? 'none' : 'lax',
    secure: isProd,
    path: '/',
  };
}

function extractToken(req: Request): string | null {
  const rawCookies: unknown = req.cookies;
  if (typeof rawCookies === 'object' && rawCookies !== null) {
    const cookieVal = (rawCookies as Record<string, unknown>)[AUTH_COOKIE_NAME];
    if (typeof cookieVal === 'string' && cookieVal.trim().length > 0) {
      return cookieVal.trim();
    }
  }

  const authHeader = req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice('Bearer '.length).trim();
    if (bearer.length > 0) {
      return bearer;
    }
  }

  return null;
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    return;
  }

  try {
    const verified = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    const parsed = JwtPayloadSchema.safeParse(verified);
    if (!parsed.success) {
      next(new AppError(401, 'UNAUTHORIZED', 'Invalid authentication token'));
      return;
    }

    req.userId = parsed.data.sub;
    req.userEmail = parsed.data.email;
    next();
  } catch {
    next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token'));
  }
}

export function getAuthenticatedUserId(req: Request): string {
  if (!req.userId) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return req.userId;
}
