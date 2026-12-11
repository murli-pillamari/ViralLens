import { z } from 'zod';

export const SignupSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address').max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
  fullName: z
    .string()
    .trim()
    .min(1, 'Full name is required')
    .max(120, 'Full name must be at most 120 characters'),
});

export type SignupRequest = z.infer<typeof SignupSchema>;

export const LoginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address').max(255),
  password: z.string().min(1, 'Password is required').max(128),
});

export type LoginRequest = z.infer<typeof LoginSchema>;

export const UuidSchema = z.string().uuid('Must be a valid UUID');

export const ListDocumentsQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListDocumentsQuery = z.infer<typeof ListDocumentsQuerySchema>;

export const ChatRequestSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(4000, 'Message must be at most 4000 characters'),
  sessionId: z.string().uuid('Invalid sessionId').optional(),
  documentIds: z.array(z.string().uuid('Invalid documentId')).max(50).optional(),
});

export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const GetChatHistoryQuerySchema = z.object({
  sessionId: z.string().uuid('Invalid sessionId').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type GetChatHistoryQuery = z.infer<typeof GetChatHistoryQuerySchema>;

export const CreateChatSessionSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
});

export type CreateChatSessionRequest = z.infer<typeof CreateChatSessionSchema>;
