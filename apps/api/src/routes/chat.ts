import {
  ChatRequestSchema,
  ChatResponse,
  CreateChatSessionResponse,
  CreateChatSessionSchema,
  GetChatHistoryQuerySchema,
  GetChatHistoryResponse,
  GetSessionMessagesResponse,
  ListChatSessionsResponse,
  UuidSchema,
} from '@virallens/shared';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth';
import {
  createChatSession,
  getChatHistory,
  getSessionMessages,
  listChatSessions,
  sendChatMessage,
} from '../services/chatService';

const LimitQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const chatRouter = Router();

chatRouter.use(requireAuth);

chatRouter.post(
  '/',
  async (req: Request, res: Response<ChatResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const parsed = ChatRequestSchema.parse(req.body);
      const response = await sendChatMessage(userId, parsed);
      res.status(200).json(response);
    } catch (err) {
      next(err);
    }
  }
);

chatRouter.get(
  '/sessions',
  async (req: Request, res: Response<ListChatSessionsResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const sessions = await listChatSessions(userId);
      res.status(200).json({ sessions });
    } catch (err) {
      next(err);
    }
  }
);

chatRouter.post(
  '/sessions',
  async (req: Request, res: Response<CreateChatSessionResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const body = CreateChatSessionSchema.parse(req.body ?? {});
      const session = await createChatSession(userId, body.title);
      res.status(201).json({ session });
    } catch (err) {
      next(err);
    }
  }
);

chatRouter.get(
  '/sessions/:id/messages',
  async (req: Request, res: Response<GetSessionMessagesResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const sessionId = UuidSchema.parse(req.params['id']);
      const { limit } = LimitQuerySchema.parse(req.query);
      const result = await getSessionMessages(userId, sessionId, limit);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

chatRouter.get(
  '/history',
  async (req: Request, res: Response<GetChatHistoryResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const parsed = GetChatHistoryQuerySchema.parse(req.query);
      const result = await getChatHistory(userId, parsed);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
