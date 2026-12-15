import express, { type Request, type Response, Router } from 'express';
import type { z } from 'zod';

import { Classified as s_Classified } from '@immoteur/openapi-zod';

import { mapClassifiedToUpsertDto } from '../mappers/classified.mapper.js';
import { upsertClassified } from '../../modules/classifieds/classified.repository.js';
import { ingestWebhook } from '../../modules/webhooks/webhook-ingest.service.js';
import type { DemoStorage } from '../../modules/retention/demo-storage.js';

const RAW_LIMIT = '10mb';

type Classified = z.infer<typeof s_Classified>;

export function createImmoteurClassifiedNotificationWebhookController(
  storage?: DemoStorage,
): Router {
  const router = Router();

  router.use(express.raw({ type: '*/*', limit: RAW_LIMIT }));

  router.post(
    ['/classified-notification', '/classified-notification-single'],
    async (req: Request, res: Response) => {
      const rawBody = toRawBodyString(req.body);

      const ingested = await ingestWebhook<Classified>({
        defaultEventType: 'classified-notification',
        schema: s_Classified,
        ip: req.ip,
        rawBody,
        persistPayload: true,
        storage,
        selectItems: (parsed) => [parsed],
      });

      if (!ingested.ok) {
        if (res.locals.notificationAccess) res.locals.notificationFailure = 'storage';
        else req.log?.error({ err: ingested.error }, 'failed to store webhook event');
        res.status(ingested.statusCode ?? 500).json({ ok: false });
        return;
      }

      const webhookEventId = ingested.webhookEventId;
      const receivedAt = ingested.receivedAt;
      if (ingested.parsed && webhookEventId && receivedAt) {
        const dto = mapClassifiedToUpsertDto({
          provider: 'immoteur',
          classified: ingested.parsed,
          notificationType: ingested.notificationType,
          webhookEventId,
          receivedAt,
        });

        const upsert = await upsertClassified(dto);
        if (!upsert.ok) {
          if (res.locals.notificationAccess) res.locals.notificationFailure = 'upsert';
          else req.log?.error({ err: upsert.error }, 'failed to upsert classifieds row');
          res.status(503).json({ ok: false });
          return;
        }
      }

      if (res.locals.notificationAccess) {
        if (ingested.parsed === null) res.locals.notificationFailure = 'validation';
        else if (ingested.storage?.reason === 'unavailable')
          res.locals.notificationFailure = 'storage';
      }
      res.status(200).json({ ok: true, duplicate: ingested.duplicate, ...ingested.storage });
    },
  );

  return router;
}

function toRawBodyString(body: unknown): string {
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  return String(body ?? '');
}
