import {
  CLOUD_MAX_FILE_SIZE_BYTES,
  DeleteDocumentResponse,
  GetDocumentResponse,
  ListDocumentsQuerySchema,
  ListDocumentsResponse,
  MAX_FILE_SIZE_BYTES,
  UploadDocumentResponse,
  UuidSchema,
} from '@virallens/shared';
import { NextFunction, Request, Response, Router } from 'express';
import multer, { MulterError } from 'multer';
import { z } from 'zod';
import { env } from '../config/env';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth';
import {
  deleteUserDocument,
  getUserDocumentDetail,
  listUserDocuments,
  uploadAndIngestDocument,
} from '../services/documentService';
import { AppError } from '../utils/errors';

const isCloudUploadLimited =
  env.IS_VERCEL || env.MAX_UPLOAD_MB === 4 || env.NEXT_PUBLIC_MAX_UPLOAD_MB === 4;

const effectiveMaxFileBytes = env.MAX_UPLOAD_MB
  ? env.MAX_UPLOAD_MB * 1024 * 1024
  : isCloudUploadLimited
    ? CLOUD_MAX_FILE_SIZE_BYTES
    : MAX_FILE_SIZE_BYTES;

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: effectiveMaxFileBytes,
    files: 1,
  },
});

const emptyToUndefined = (val: unknown): unknown =>
  typeof val === 'string' && val.trim() === '' ? undefined : val;

const UploadBodySchema = z.object({
  title: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(200).optional()),
  replaceDocumentId: z.preprocess(emptyToUndefined, z.string().uuid('Invalid replaceDocumentId').optional()),
  documentId: z.preprocess(emptyToUndefined, z.string().uuid('Invalid documentId').optional()),
});

function handleMulterUpload(req: Request, res: Response, next: NextFunction): void {
  uploadMiddleware.single('file')(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        const message = isCloudUploadLimited
          ? 'Maximum upload size in cloud demo is 4 MB'
          : `File size exceeds maximum limit of ${Math.round(effectiveMaxFileBytes / (1024 * 1024))} MB`;
        next(new AppError(413, 'PAYLOAD_TOO_LARGE', message));
        return;
      }
      next(new AppError(400, 'VALIDATION_ERROR', err.message));
      return;
    }
    next(err);
  });
}

export const documentsRouter = Router();

documentsRouter.use(requireAuth);

documentsRouter.post(
  '/upload',
  handleMulterUpload,
  async (req: Request, res: Response<UploadDocumentResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      if (!req.file) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Missing multipart file field "file"');
      }

      const body = UploadBodySchema.parse(req.body);
      const replaceId = body.replaceDocumentId ?? body.documentId;

      const result = await uploadAndIngestDocument({
        userId,
        originalFilename: req.file.originalname,
        buffer: req.file.buffer,
        title: body.title,
        replaceDocumentId: replaceId,
      });

      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }
);

documentsRouter.get(
  '/',
  async (req: Request, res: Response<ListDocumentsResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const parsedQuery = ListDocumentsQuerySchema.parse(req.query);
      const result = await listUserDocuments(userId, parsedQuery);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

documentsRouter.get(
  '/:id',
  async (req: Request, res: Response<GetDocumentResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const documentId = UuidSchema.parse(req.params['id']);
      const document = await getUserDocumentDetail(userId, documentId);
      res.status(200).json({ document });
    } catch (err) {
      next(err);
    }
  }
);

documentsRouter.delete(
  '/:id',
  async (req: Request, res: Response<DeleteDocumentResponse>, next: NextFunction) => {
    try {
      const userId = getAuthenticatedUserId(req);
      const documentId = UuidSchema.parse(req.params['id']);
      const result = await deleteUserDocument(userId, documentId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
