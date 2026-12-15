import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';

import { registerRoutes, type WebhookRouteOptions } from './http/routes.js';
import { logger } from './logger.js';

const NOTIFICATION_PATH = '/webhooks/classified-notification';
const SLOW_NOTIFICATION_MS = 100;

function genReqId(req: IncomingMessage, res: ServerResponse) {
  const supplied = z.uuid().safeParse(req.headers['x-request-id']);
  const id = supplied.success ? supplied.data : randomUUID();
  res.setHeader('X-Request-ID', id);
  return id;
}

export function createApp(options?: WebhookRouteOptions): Express {
  const app = express();

  if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }

  const accessLog = pinoHttp({
    logger,
    genReqId,
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie'],
      remove: true,
    },
  });

  const notificationMetrics = new Map(
    ['200', '400', '403', '413', '429', '500', '503', 'other', 'aborted'].map((status) => [
      status,
      { requests: 0, durationMs: 0 },
    ]),
  );

  app.use((req, res, next) => {
    if (req.method !== 'POST' || req.path !== NOTIFICATION_PATH) {
      return accessLog(req, res, next);
    }

    const started = performance.now();
    const requestId = genReqId(req, res);
    req.id = requestId;
    res.locals.notificationAccess = true;
    let recorded = false;
    function record(aborted: boolean) {
      if (recorded) return;
      recorded = true;
      const durationMs = performance.now() - started;
      const status = aborted ? null : res.statusCode;
      const counters =
        notificationMetrics.get(aborted ? 'aborted' : String(status)) ??
        notificationMetrics.get('other')!;
      counters.requests++;
      counters.durationMs += durationMs;
      if (status === 200 && !res.locals.notificationFailure && durationMs < SLOW_NOTIFICATION_MS)
        return;

      const reason = aborted
        ? 'aborted'
        : (res.locals.notificationFailure ?? (status === 200 ? 'slow' : 'http_status'));
      const level = aborted || res.statusCode >= 500 ? 'error' : 'warn';
      logger[level](
        { requestId, method: 'POST', route: NOTIFICATION_PATH, status, durationMs, reason },
        'notification access',
      );
    }
    res.once('finish', () => record(false));
    res.once('close', () => record(!res.writableFinished));
    res.once('error', () => record(true));
    next();
  });

  registerRoutes(
    app,
    () => {
      let output = '';
      for (const [status, counters] of notificationMetrics) {
        output += `demo_ingest_notification_requests_total{status="${status}"} ${counters.requests}\n`;
        output += `demo_ingest_notification_duration_seconds_total{status="${status}"} ${counters.durationMs / 1000}\n`;
      }
      return output;
    },
    options,
  );

  app.use((_req, res) => {
    res.status(404).json({ ok: false });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = getHttpStatus(err);
    if (status && status >= 400 && status < 500) {
      res.status(status).end();
      return;
    }

    if (res.locals.notificationAccess) res.locals.notificationFailure = 'unhandled';
    else logger.error({ err }, 'unhandled error');
    res.status(500).json({ ok: false });
  });

  return app;
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;

  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number') return status;

  const statusCode = (err as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === 'number') return statusCode;

  return undefined;
}
