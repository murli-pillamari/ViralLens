import {
  AUTH_COOKIE_NAME,
  AuthResponse,
  GetMeResponse,
  LoginSchema,
  LogoutResponse,
  SignupSchema,
} from '@virallens/shared';
import { NextFunction, Request, Response, Router } from 'express';
import {
  getAuthCookieOptions,
  getAuthenticatedUserId,
  getClearAuthCookieOptions,
  requireAuth,
} from '../middleware/auth';
import { getUserById, loginUser, signupUser } from '../services/authService';
import { AppError } from '../utils/errors';

export const authRouter = Router();

authRouter.post(
  '/signup',
  async (req: Request, res: Response<AuthResponse>, next: NextFunction) => {
    try {
      const input = SignupSchema.parse(req.body);
      const authResult = await signupUser(input);
      res.cookie(AUTH_COOKIE_NAME, authResult.accessToken, getAuthCookieOptions());
      res.status(201).json(authResult);
    } catch (err) {
      next(err);
    }
  }
);

authRouter.post(
  '/login',
  async (req: Request, res: Response<AuthResponse>, next: NextFunction) => {
    try {
      const input = LoginSchema.parse(req.body);
      const authResult = await loginUser(input);
      res.cookie(AUTH_COOKIE_NAME, authResult.accessToken, getAuthCookieOptions());
      res.status(200).json(authResult);
    } catch (err) {
      next(err);
    }
  }
);

authRouter.post('/logout', (_req: Request, res: Response<LogoutResponse>) => {
  res.clearCookie(AUTH_COOKIE_NAME, getClearAuthCookieOptions());
  res.status(200).json({ success: true });
});

authRouter.get(
  '/me',
  requireAuth,
  async (req: Request, res: Response<GetMeResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const user = await getUserById(userId);
      res.status(200).json({ user });
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 401) {
        res.clearCookie(AUTH_COOKIE_NAME, getClearAuthCookieOptions());
      }
      next(err);
    }
  }
);
