import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { ZodError } from 'zod';
import { Prisma } from '@enterprise-lms/database';
import { logger } from './logger';

declare global {
  namespace Express {
    interface Request {
      /** Correlation id, also returned in the x-request-id header and in every error body. */
      id?: string;
    }
  }
}

export type ErrorParams = Record<string, string | number>;
export interface ErrorMeta {
  code?: string;
  params?: ErrorParams;
}

/** Throw from a handler to produce a specific client error. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
    /** Stable machine-readable code (and values for a templated message) so clients can translate the error. */
    public readonly meta: ErrorMeta = {}
  ) {
    super(message);
    this.name = 'HttpError';
  }

  get code() {
    return this.meta.code;
  }

  get params() {
    return this.meta.params;
  }

  /** An error with a stable `code`; `params` carries the values interpolated into `message`. */
  static coded(status: number, code: string, message: string, params?: ErrorParams, details?: unknown) {
    return new HttpError(status, message, details, { code, ...(params ? { params } : {}) });
  }
}

/** Accepts a well-formed client-supplied id (for tracing across services), otherwise makes one. */
export const requestId = (req: Request, res: Response, next: NextFunction) => {
  const incoming = req.headers['x-request-id'];
  req.id = typeof incoming === 'string' && /^[\w.-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader('x-request-id', req.id);
  next();
};

export function sendError(req: Request, res: Response, status: number, message: string, details?: unknown, meta: ErrorMeta = {}) {
  return res.status(status).json({
    error: message,
    ...(meta.code ? { code: meta.code } : {}),
    ...(meta.params ? { params: meta.params } : {}),
    ...(details !== undefined ? { details } : {}),
    requestId: req.id,
  });
}

/**
 * Single place that turns a thrown value into a response. Known failures map to 4xx; anything else
 * is logged with the request id and answered with a generic message, so internals (stack traces,
 * SQL, Prisma messages) never reach the client.
 */
export function handleError(req: Request, res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof HttpError) return sendError(req, res, err.status, err.message, err.details, err.meta);

  if (err instanceof ZodError) {
    return sendError(req, res, 400, 'Validation failed', err.format(), { code: 'VALIDATION_FAILED' });
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002')
      return sendError(req, res, 409, 'A record with these values already exists', undefined, { code: 'ALREADY_EXISTS' });
    if (err.code === 'P2025') return sendError(req, res, 404, 'Record not found', undefined, { code: 'NOT_FOUND' });
    if (err.code === 'P2003')
      return sendError(req, res, 400, 'A referenced record does not exist', undefined, { code: 'REFERENCE_INVALID' });
  }

  logger.error({ err, requestId: req.id, method: req.method, path: req.originalUrl, userId: req.user?.id }, fallbackMessage);
  return sendError(req, res, 500, fallbackMessage);
}

/** Wraps an async handler so any throw reaches handleError instead of crashing or hanging. */
export const route =
  (fallbackMessage: string, handler: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      handleError(req, res, err, fallbackMessage);
    }
  };
