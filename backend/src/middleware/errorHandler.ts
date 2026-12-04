import { Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';

export class AppError extends Error {
  constructor(
    public statusCode: number,
    public message: string,
    public code: string = 'INTERNAL_ERROR',
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorHandler(
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        message: err.message,
        code: err.code,
        ...(env.NODE_ENV !== 'production' && err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  // Never log req.body, headers, cookies, passwords, or full raw error objects containing request payloads
  console.error('[errorHandler] Unhandled error', {
    method: req.method,
    path: req.path,
    name: err?.name || 'Error',
    message: err?.message || 'Unexpected error',
  });

  res.status(500).json({
    error: {
      message: 'An unexpected error occurred',
      code: 'INTERNAL_ERROR',
    },
  });
}
