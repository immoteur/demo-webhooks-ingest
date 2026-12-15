import path from 'node:path';
import { createHash } from 'node:crypto';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import express, { type Express } from 'express';
import pino from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Classified, ClassifiedsExport } from '@immoteur/openapi-zod';

import type * as DbClient from '../src/db/client.js';
import type * as Storage from '../src/modules/retention/demo-storage.js';
import {
  classifiedImages,
  classifiedPriceHistory,
  classifieds,
  webhookEvents,
} from '../src/db/schema.js';

type ClassifiedNotificationWebhookPayload = Classified & { type: string };
type Db = typeof DbClient.db;
type DbPool = typeof DbClient.pool;

type CodedError = {
  code?: string;
  cause?: CodedError;
};

const classifiedNotificationExample: ClassifiedNotificationWebhookPayload = {
  id: '7f6e3b4d-9c22-46a0-8f20-0d1a2b3c4d5e',
  propertyId: '01920347-45c7-7b81-a2e4-d28c43f0d123',
  type: 'created',
  currency: 'euro',
  squareUnit: 'squareMeter',
  status: {
    current: 'available',
  },
  meta: {
    firstSeenAt: '2025-09-15T08:10:00Z',
    lastModifiedAt: '2025-09-15T09:00:00Z',
    lastSeenAt: '2025-09-15T09:00:00Z',
    removedAt: null,
  },
  source: {
    domain: 'seloger.com',
    url: 'https://www.seloger.com/annonces/achat/appartement/paris-1er-75/5-pieces/0.htm',
  },
  publisher: {
    isProfessional: true,
    type: 'agency',
    email: 'contact@agence-paris.fr',
    phone: '+33123456789',
    feesUrl: 'https://www.agence-paris.fr/honoraires',
    siren: '123456789',
    siret: '12345678900011',
  },
  location: {
    city: {
      name: 'Paris',
      inseeCode: '75056',
    },
    country: 'france',
    department: '75',
    postcode: '75001',
    latitude: 48.8606,
    longitude: 2.3376,
  },
  media: {
    images: [
      {
        id: '8f8f0c4e-1bca-48d5-98bb-8ab2c0c0ab12',
        position: 1,
        url: 'https://images.immoteur.com/sample/apt-paris-1.jpg',
      },
    ],
  },
  property: {
    type: 'apartment',
    area: 50,
    roomCount: 3,
    bedroomCount: 2,
    elevatorExists: true,
    terraceExists: true,
  },
  transaction: {
    type: 'sale',
    price: {
      current: 650000,
      initial: 650000,
      perSquareUnit: 13000,
      history: [
        {
          id: '4d4744d6-d7f1-4f8b-8c3c-fb8a1e3c0f8a',
          value: 650000,
          timestamp: '2025-09-15T09:00:00Z',
        },
      ],
    },
  },
};

const batchHeaders = {
  'User-Agent': 'Immoteur/test',
  'X-Immoteur-Service-Id': '00000000-0000-4000-8000-000000000001',
  'X-Immoteur-Event-Id': '00000000-0000-4000-8000-000000000002',
  'X-Immoteur-Delivery-Id': '00000000-0000-4000-8000-000000000003',
  'X-Immoteur-Timestamp': '1757926800',
};

const classifiedsExportExample: ClassifiedsExport = {
  exportId: '2f9b734d-9c22-46a0-8f20-0d1a2b3c4d5e',
  items: [classifiedNotificationExample],
};

function getPgErrorCode(err: CodedError | null | undefined): string | undefined {
  let current = err;

  for (let i = 0; i < 5; i += 1) {
    if (!current) return undefined;

    if (typeof current.code === 'string') return current.code;

    if (!current.cause || current.cause === current) return undefined;
    current = current.cause;
  }

  return undefined;
}

describe('webhook ingestion', () => {
  let container: StartedPostgreSqlContainer;
  let app: Express;
  let metadataOnlyApp: Express;
  let diagnosticApp: Express;
  const diagnostics: Record<string, unknown>[] = [];
  let db: Db;
  let pool: DbPool;
  let persistentStorage: Storage.DemoStorage;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('webhooks_test')
      .withUsername('postgres')
      .withPassword('postgres')
      .start();

    process.env.DATABASE_URL = container.getConnectionUri();

    const client = await import('../src/db/client.js');
    db = client.db;
    pool = client.pool;

    await migrate(db, { migrationsFolder: path.join(process.cwd(), 'src', 'db', 'migrations') });

    const requestLogger = pino(
      { level: 'info' },
      { write: (line) => diagnostics.push(JSON.parse(line) as Record<string, unknown>) },
    );
    vi.doMock('../src/logger.js', () => ({ logger: requestLogger }));
    const { createApp } = await import('../src/server.js');
    const { DemoStorage } = await import('../src/modules/retention/demo-storage.js');
    // These cases prove explicit persistence; the default sample contract is tested separately.
    persistentStorage = new DemoStorage({
      mode: 'persist',
      databaseMaxBytes: 8 * 1024 ** 3,
      minimumFreeBytes: 0,
      capacityPath: process.cwd(),
      expectedDatabase: 'webhooks_test',
    });
    await persistentStorage.refresh();
    app = createApp({ storage: persistentStorage });
    metadataOnlyApp = createApp({
      storage: persistentStorage,
      classifiedsExportStorageMode: 'metadata-only',
    });
    diagnosticApp = express();
    diagnosticApp.use((req, _res, next) => {
      req.log = requestLogger;
      next();
    });
    const { createImmoteurClassifiedNotificationBatchWebhookController } =
      await import('../src/http/controllers/webhooks.classified-notification-batch.controller.js');
    diagnosticApp.use('/webhooks', createImmoteurClassifiedNotificationBatchWebhookController());
  });

  beforeEach(async () => {
    diagnostics.length = 0;
    await db.delete(classifieds);
    await db.delete(webhookEvents);
  });

  afterAll(async () => {
    vi.doUnmock('../src/logger.js');
    await pool.end();
    await container.stop();
  });

  describe('notification access', () => {
    const route = '/webhooks/classified-notification';
    const requestId = 'c41f78f0-7242-48c6-b2e1-15f17579be9f';

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([99, 100, 250])('measures a successful %i ms delivery', async (ms) => {
      // Given
      const { createApp } = await import('../src/server.js');
      const receiver = createApp({ storage: persistentStorage });
      let elapsed = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const canPersist = persistentStorage.canPersist.bind(persistentStorage);
      vi.spyOn(persistentStorage, 'canPersist').mockImplementation(async () => {
        elapsed = ms;
        return canPersist();
      });

      // When
      const response = await request(receiver)
        .post(route + '?private=secret-sentinel')
        .set('X-Request-ID', requestId)
        .set('Authorization', 'secret-sentinel')
        .set('Cookie', 'private=secret-sentinel')
        .send(classifiedNotificationExample);
      const records = diagnostics.slice();
      const metrics = await request(receiver).get('/metrics');

      // Then
      expect(response.status).toBe(200);
      expect(response.headers['x-request-id']).toBe(requestId);
      expect(response.body).toMatchObject({ ok: true, duplicate: false });
      await expect(db.select().from(webhookEvents)).resolves.toHaveLength(1);
      expect(records).toHaveLength(ms < 100 ? 0 : 1);
      if (ms >= 100) {
        expect(records[0]).toEqual({
          level: 40,
          time: expect.any(Number),
          pid: process.pid,
          hostname: expect.any(String),
          msg: 'notification access',
          requestId,
          method: 'POST',
          route,
          status: 200,
          durationMs: ms,
          reason: 'slow',
        });
      }
      expect(metrics.text).toContain('demo_ingest_notification_requests_total{status="200"} 1\n');
      expect(metrics.text).toContain(
        `demo_ingest_notification_duration_seconds_total{status="200"} ${ms / 1000}\n`,
      );
      expect(metrics.text).toContain('demo_ingest_accepted_total ');
    });

    it('exposes only the nine fixed statuses for both notification counters', async () => {
      // Given
      const { createApp } = await import('../src/server.js');
      const receiver = createApp({ storage: persistentStorage });
      const statuses = ['200', '400', '403', '413', '429', '500', '503', 'other', 'aborted'];

      // When
      const metrics = await request(receiver).get('/metrics');

      // Then
      const series = metrics.text
        .split('\n')
        .filter((line) => line.startsWith('demo_ingest_notification_'));
      expect(series.sort()).toEqual(
        statuses
          .flatMap((status) => [
            `demo_ingest_notification_requests_total{status="${status}"} 0`,
            `demo_ingest_notification_duration_seconds_total{status="${status}"} 0`,
          ])
          .sort(),
      );
    });

    it.each(['{secret-sentinel', '{"private":"secret-sentinel"}'])(
      'reports invalid payloads acknowledged with 200',
      async (body) => {
        // Given
        const { createApp } = await import('../src/server.js');
        const receiver = createApp({ storage: persistentStorage });
        vi.spyOn(performance, 'now').mockReturnValue(0);

        // When
        const response = await request(receiver).post(route).type('json').send(body);
        const records = diagnostics.slice();
        const metrics = await request(receiver).get('/metrics');

        // Then
        expect(response.status).toBe(200);
        expect(response.body.ok).toBe(true);
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ status: 200, reason: 'validation', durationMs: 0 });
        expect(JSON.stringify(records)).not.toContain('secret-sentinel');
        expect(metrics.text).toContain('demo_ingest_notification_requests_total{status="200"} 1\n');
      },
    );

    it.each(['unavailable', 'rate-limit'] as const)(
      'distinguishes a sample skipped for %s',
      async (reason) => {
        // Given
        const { createApp } = await import('../src/server.js');
        const { DemoStorage } = await import('../src/modules/retention/demo-storage.js');
        const storage = new DemoStorage({ ...persistentStorage.settings, mode: 'sample' });
        vi.spyOn(storage, 'record').mockResolvedValue({
          storage: 'skipped',
          reason,
          storedItems: 0,
        });
        vi.spyOn(performance, 'now').mockReturnValue(0);
        const receiver = createApp({ storage });

        // When
        const response = await request(receiver).post(route).send(classifiedNotificationExample);

        // Then
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ ok: true, storage: 'skipped', reason });
        expect(response.headers['x-request-id']).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(diagnostics).toHaveLength(reason === 'unavailable' ? 1 : 0);
        if (reason === 'unavailable')
          expect(diagnostics[0]).toMatchObject({
            status: 200,
            reason: 'storage',
            requestId: response.headers['x-request-id'],
          });
      },
    );

    it('counts a busy receiver rejection before parsing the ninth notification', async () => {
      // Given
      const { createApp } = await import('../src/server.js');
      const receiver = createApp({ storage: persistentStorage });
      let release!: (available: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const persist = vi.spyOn(persistentStorage, 'canPersist').mockReturnValue(pending);
      const held = Promise.all(
        Array.from({ length: 8 }, () => request(receiver).post(route).send({})),
      );

      try {
        await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(8));

        // When
        const response = await request(receiver).post(route).send({ private: 'secret-sentinel' });
        const records = diagnostics.slice();
        const metrics = await request(receiver).get('/metrics');

        // Then
        expect(response.status).toBe(429);
        expect(response.headers['retry-after']).toBe('1');
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ status: 429, reason: 'http_status' });
        expect(metrics.text).toContain('demo_ingest_notification_requests_total{status="429"} 1\n');
      } finally {
        release(false);
        await held;
      }
    });

    it.each([
      [403, 'http_status'],
      [413, 'http_status'],
      [503, 'storage'],
      [500, 'unhandled'],
    ] as const)('reports a redacted %i once', async (status, reason) => {
      // Given
      const { createApp } = await import('../src/server.js');
      const receiver = createApp({
        storage: persistentStorage,
        webhookAllowedIp: status === 403 ? '192.0.2.1' : undefined,
      });
      // Exercise unavailable storage and an unexpected backend exception without taking PostgreSQL down.
      if (status === 503) vi.spyOn(persistentStorage, 'canPersist').mockResolvedValue(false);
      if (status === 500)
        vi.spyOn(persistentStorage, 'canPersist').mockRejectedValue(new Error('secret-sentinel'));

      // When
      const response = await request(receiver)
        .post(route + '?private=secret-sentinel')
        .set('X-Request-ID', 'secret-sentinel')
        .set('X-Private', 'secret-sentinel')
        .send({ private: status === 413 ? 'x'.repeat(10 * 1024 * 1024) : 'secret-sentinel' });
      const records = diagnostics.slice();
      const metrics = await request(receiver).get('/metrics');

      // Then
      expect(response.status).toBe(status);
      expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/);
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual({
        level: status >= 500 ? 50 : 40,
        time: expect.any(Number),
        pid: process.pid,
        hostname: expect.any(String),
        msg: 'notification access',
        requestId: response.headers['x-request-id'],
        method: 'POST',
        route,
        status,
        durationMs: expect.any(Number),
        reason,
      });
      expect(metrics.text).toContain(
        `demo_ingest_notification_requests_total{status="${status}"} 1\n`,
      );
      expect(metrics.text).toContain(
        `demo_ingest_notification_duration_seconds_total{status="${status}"} `,
      );
    });

    it('counts an interrupted response once without logging request details', async () => {
      // Given
      const { createApp } = await import('../src/server.js');
      const receiver = createApp({ storage: persistentStorage });
      const server = receiver.listen(0);
      const closed = new Promise<void>((resolve) => {
        server.once('request', (_req, res) => {
          res.once('close', resolve);
          res.destroy();
        });
      });

      // When
      try {
        await expect(
          request(server).post(route).send({ private: 'secret-sentinel' }),
        ).rejects.toMatchObject({ code: 'ECONNRESET' });
        await closed;
      } finally {
        server.close();
      }
      const records = diagnostics.slice();
      const metrics = await request(receiver).get('/metrics');

      // Then
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        reason: 'aborted',
        status: null,
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      });
      expect(JSON.stringify(records)).not.toContain('secret-sentinel');
      expect(metrics.text).toContain(
        'demo_ingest_notification_requests_total{status="aborted"} 1\n',
      );
      expect(metrics.text).toContain(
        'demo_ingest_notification_duration_seconds_total{status="aborted"} ',
      );
    });

    it.each([route + '-single', route + '-batch', '/webhooks/classifieds-export', route])(
      'preserves other access logs for %s',
      async (path) => {
        // Given
        const client = request(app);

        // When
        const result = await (path === route ? client.get(path) : client.post(path).send({}));

        // Then
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            msg: 'request completed',
            req: expect.objectContaining({ url: path }),
            res: expect.objectContaining({ statusCode: result.status }),
          }),
        );
      },
    );
  });

  it.each([1, 10])('accepts a batch of %i distinct classifieds', async (count) => {
    // Given
    const items = Array.from({ length: count }, (_, index) => ({
      ...structuredClone(classifiedNotificationExample),
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }));

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set('User-Agent', 'Immoteur/test')
      .set('X-Immoteur-Service-Id', '00000000-0000-4000-8000-000000000001')
      .set('X-Immoteur-Event-Id', '00000000-0000-4000-8000-000000000002')
      .set('X-Immoteur-Delivery-Id', '00000000-0000-4000-8000-000000000003')
      .set('X-Immoteur-Timestamp', '1757926800')
      .send({ items });

    // Then
    expect(res.status).toBe(200);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(count);
    const events = await db.select().from(webhookEvents);
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe('classified-notification-batch');
  });

  it('correlates accepted retries with distinct receipt and delivery IDs in bounded logs', async () => {
    // Given
    const secondDeliveryId = '00000000-0000-4000-8000-000000000008';
    const body = { items: [classifiedNotificationExample] };

    // When
    const first = await request(diagnosticApp)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send(body);
    const second = await request(diagnosticApp)
      .post('/webhooks/classified-notification-batch')
      .set({ ...batchHeaders, 'X-Immoteur-Delivery-Id': secondDeliveryId })
      .send(body);

    // Then
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(1);
    const receipts = await db.select().from(webhookEvents);
    expect(receipts).toHaveLength(2);
    expect(diagnostics).toHaveLength(2);
    expect(new Set(diagnostics.map((entry) => entry.webhookEventId))).toEqual(
      new Set(receipts.map((receipt) => receipt.id)),
    );
    for (const [index, deliveryId] of [
      batchHeaders['X-Immoteur-Delivery-Id'],
      secondDeliveryId,
    ].entries()) {
      expect(diagnostics[index]).toEqual({
        level: 30,
        time: expect.any(Number),
        pid: process.pid,
        hostname: expect.any(String),
        serviceId: batchHeaders['X-Immoteur-Service-Id'],
        eventId: batchHeaders['X-Immoteur-Event-Id'],
        deliveryId,
        webhookEventId: expect.any(String),
        itemCount: 1,
        msg: 'processed batch webhook',
      });
    }
  });

  it('keeps the first snapshot when source timestamps are equal', async () => {
    // Given
    const changed = structuredClone(classifiedNotificationExample);
    changed.transaction.price.current = 1;
    changed.media = { images: [] };
    await request(app)
      .post('/webhooks/classified-notification')
      .send(classifiedNotificationExample);
    const before = await db.select().from(classifieds);

    // When
    await request(app).post('/webhooks/classified-notification').send(changed);

    // Then
    await expect(db.select().from(classifieds)).resolves.toEqual(before);
    await expect(db.select().from(classifiedImages)).resolves.toHaveLength(1);
  });

  it.each([
    { items: [] },
    {
      items: Array.from({ length: 11 }, (_, index) => ({
        ...classifiedNotificationExample,
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      })),
    },
    { items: [classifiedNotificationExample, classifiedNotificationExample] },
    { items: [{}] },
    { items: [classifiedNotificationExample], exportId: classifiedsExportExample.exportId },
    '{"items":',
  ])('rejects invalid batch envelopes without storing business state', async (body) => {
    // Given
    const before = await db.select().from(classifieds);

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .set('Content-Type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(400);
    await expect(db.select().from(classifieds)).resolves.toEqual(before);
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(0);
  });

  it.each(Object.keys(batchHeaders))('rejects malformed batch header %s', async (header) => {
    // Given
    const headers = { ...batchHeaders, [header]: '' };

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(headers)
      .send({ items: [classifiedNotificationExample] });

    // Then
    expect(res.status).toBe(400);
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(0);
  });

  it.each([
    ['X-Immoteur-Service-Id', 'not-a-uuid'],
    ['X-Immoteur-Event-Id', 'not-a-uuid'],
    ['X-Immoteur-Delivery-Id', 'not-a-uuid'],
    ['X-Immoteur-Timestamp', 'not-a-timestamp'],
  ])('rejects nonempty invalid batch header %s', async (header, value) => {
    // Given
    const headers = { ...batchHeaders, [header]: value };

    // When
    const response = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(headers)
      .send({ items: [classifiedNotificationExample] });

    // Then
    expect(response.status).toBe(400);
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(0);
  });

  it('keeps the newer row and both child tables after an older batch arrives', async () => {
    // Given
    const newer = structuredClone(classifiedNotificationExample);
    newer.meta.lastModifiedAt = '2025-09-16T09:00:00Z';
    newer.meta.lastSeenAt = '2025-09-16T09:00:00Z';
    newer.media = {
      images: [
        {
          id: '00000000-0000-4000-8000-000000000004',
          position: 1,
          url: 'https://example.com/newer.jpg',
        },
      ],
    };
    newer.transaction.price.current = 600000;
    newer.transaction.price.history = [
      {
        id: '00000000-0000-4000-8000-000000000005',
        timestamp: '2025-09-16T09:00:00Z',
        value: 600000,
      },
    ];
    await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [newer] });
    const rows = await db.select().from(classifieds);
    const images = await db.select().from(classifiedImages);
    const history = await db.select().from(classifiedPriceHistory);

    // When
    const response = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [classifiedNotificationExample] });

    // Then
    expect(response.status).toBe(200);
    await expect(db.select().from(classifieds)).resolves.toEqual(rows);
    await expect(db.select().from(classifiedImages)).resolves.toEqual(images);
    await expect(db.select().from(classifiedPriceHistory)).resolves.toEqual(history);
  });

  it.each(['webhook_events', 'classifieds'])('returns 500 when %s storage fails', async (table) => {
    // Given
    await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_unavailable`);

    // When
    let res;
    try {
      res = await request(diagnosticApp)
        .post('/webhooks/classified-notification-batch')
        .set(batchHeaders)
        .send({ items: [classifiedNotificationExample] });
    } finally {
      await pool.query(`ALTER TABLE ${table}_unavailable RENAME TO ${table}`);
    }

    // Then
    expect(res.status).toBe(500);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
    const receipts = await db.select().from(webhookEvents);
    expect(receipts).toHaveLength(table === 'classifieds' ? 1 : 0);
    if (table === 'classifieds') {
      expect(receipts[0]?.eventType).toBe('classified-notification-batch');
    } else {
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toEqual({
        level: 50,
        time: expect.any(Number),
        pid: process.pid,
        hostname: expect.any(String),
        serviceId: batchHeaders['X-Immoteur-Service-Id'],
        eventId: batchHeaders['X-Immoteur-Event-Id'],
        deliveryId: batchHeaders['X-Immoteur-Delivery-Id'],
        itemCount: 1,
        errorType: 'Error',
        causeType: 'error',
        msg: 'failed to store batch webhook event',
      });
    }
  });

  it('rolls back parent and child changes when a newer price-history insert fails', async () => {
    // Given
    await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [classifiedNotificationExample] });
    const rows = await db.select().from(classifieds);
    const images = await db.select().from(classifiedImages);
    const history = await db.select().from(classifiedPriceHistory);
    const newer = structuredClone(classifiedNotificationExample);
    newer.meta.lastModifiedAt = '2025-09-16T09:00:00Z';
    newer.media = { images: [] };
    newer.transaction.price.current = 600000;
    newer.transaction.price.history = [
      {
        id: '00000000-0000-4000-8000-000000000005',
        timestamp: '2025-09-16T09:00:00Z',
        value: 600000,
      },
    ];
    await pool.query(
      'ALTER TABLE classified_price_history ADD CONSTRAINT test_history_failure CHECK (value <> 600000)',
    );

    // When
    let failed;
    try {
      failed = await request(app)
        .post('/webhooks/classified-notification-batch')
        .set(batchHeaders)
        .send({ items: [newer] });
    } finally {
      await pool.query('ALTER TABLE classified_price_history DROP CONSTRAINT test_history_failure');
    }

    // Then
    expect(failed.status).toBe(503);
    await expect(db.select().from(classifieds)).resolves.toEqual(rows);
    await expect(db.select().from(classifiedImages)).resolves.toEqual(images);
    await expect(db.select().from(classifiedPriceHistory)).resolves.toEqual(history);
    const replayed = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [newer] });
    expect(replayed.status).toBe(200);
    expect((await db.select().from(classifieds))[0]?.transactionPriceCurrent).toBe(600000);
    await expect(db.select().from(classifiedImages)).resolves.toHaveLength(0);
    expect((await db.select().from(classifiedPriceHistory))[0]?.value).toBe(600000);
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(3);
  });

  it.each([
    ['192.0.2.10', 200, 1],
    ['203.0.113.30', 403, 0],
  ] as const)(
    'enforces the batch allowlist for proxied source %s',
    async (sourceIp, status, count) => {
      // Given
      const { createApp } = await import('../src/server.js');
      const restrictedApp = createApp({
        storage: persistentStorage,
        webhookAllowedIp: '192.0.2.10',
      });
      restrictedApp.set('trust proxy', 1);

      // When
      const response = await request(restrictedApp)
        .post('/webhooks/classified-notification-batch')
        .set(batchHeaders)
        .set('X-Forwarded-For', sourceIp)
        .send({ items: [classifiedNotificationExample] });

      // Then
      expect(response.status).toBe(status);
      await expect(db.select().from(webhookEvents)).resolves.toHaveLength(count);
      await expect(db.select().from(classifieds)).resolves.toHaveLength(count);
    },
  );

  it('returns 503 for a partial persistent batch and safely replays its successful item', async () => {
    // Given
    const rejected = structuredClone(classifiedNotificationExample);
    rejected.id = '00000000-0000-4000-8000-000000000009';
    rejected.transaction.price.current = 1;
    const body = { items: [classifiedNotificationExample, rejected] };
    await pool.query(
      'ALTER TABLE classifieds ADD CONSTRAINT test_price_failure CHECK (transaction_price_current <> 1)',
    );

    // When
    let failed;
    try {
      failed = await request(app)
        .post('/webhooks/classified-notification-batch')
        .set(batchHeaders)
        .send(body);
    } finally {
      await pool.query('ALTER TABLE classifieds DROP CONSTRAINT test_price_failure');
    }
    const acceptedBefore = await db.select().from(classifieds);
    const receiptsBefore = await db.select().from(webhookEvents);
    const replayed = await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send(body);

    // Then
    expect(failed.status).toBe(503);
    expect(acceptedBefore).toHaveLength(1);
    expect(receiptsBefore).toHaveLength(1);
    expect(receiptsBefore[0]?.eventType).toBe('classified-notification-batch');
    expect(replayed.status).toBe(200);
    const acceptedAfter = await db
      .select()
      .from(classifieds)
      .where(eq(classifieds.id, classifiedNotificationExample.id));
    expect(acceptedAfter).toEqual(acceptedBefore);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(2);
    const receiptsAfter = await db.select().from(webhookEvents);
    expect(receiptsAfter).toHaveLength(2);
    expect(receiptsAfter.map((receipt) => receipt.eventType)).toEqual([
      'classified-notification-batch',
      'classified-notification-batch',
    ]);
  });

  it('retains newer business state under concurrent old and new batch attempts', async () => {
    // Given
    const newer = structuredClone(classifiedNotificationExample);
    newer.meta.lastModifiedAt = '2025-09-16T09:00:00Z';
    newer.transaction.price.current = 600000;
    newer.media = { images: [] };

    // When
    const responses = await Promise.all(
      [newer, classifiedNotificationExample, newer].map((item) =>
        request(app)
          .post('/webhooks/classified-notification-batch')
          .set(batchHeaders)
          .send({ items: [item] }),
      ),
    );

    // Then
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    const rows = await db.select().from(classifieds);
    expect(rows[0]?.transactionPriceCurrent).toBe(600000);
    await expect(db.select().from(classifiedImages)).resolves.toHaveLength(0);
  });

  it('advances lastSeenAt only when lastModifiedAt is equal', async () => {
    // Given
    const newer = structuredClone(classifiedNotificationExample);
    newer.meta.lastSeenAt = '2025-09-16T09:00:00Z';
    newer.transaction.price.current = 600000;
    await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [classifiedNotificationExample] });

    // When
    await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [newer] });
    await request(app)
      .post('/webhooks/classified-notification-batch')
      .set(batchHeaders)
      .send({ items: [classifiedNotificationExample] });

    // Then
    const rows = await db.select().from(classifieds);
    expect(rows[0]?.transactionPriceCurrent).toBe(600000);
    expect(rows[0]?.metaLastSeenAt).toEqual(new Date(newer.meta.lastSeenAt));
  });

  it.each(['/webhooks/classified-notification-single', '/webhooks/classified-export'])(
    'accepts canonical alias %s without redirecting',
    async (route) => {
      // Given
      const body = route.endsWith('export')
        ? classifiedsExportExample
        : classifiedNotificationExample;

      // When
      const response = await request(app).post(route).send(body);

      // Then
      expect(response.status).toBe(200);
      await expect(db.select().from(classifieds)).resolves.toHaveLength(1);
    },
  );

  it('stores a webhook event row', async () => {
    // Given
    const id = '7f6e3b4d-9c22-46a0-8f20-0d1a2b3c4d5e';
    const body = { id, type: 'created' };

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.eventType).toBe('classified-notification');
    expect(rows[0]?.bodySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.payload).not.toBeNull();
    expect(rows[0]?.error).toMatch(/^schema_invalid:/);
  });

  it('stores a valid payload with no error', async () => {
    // Given
    const requestId = 'req_123';
    const forwardedFor = '203.0.113.10';

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .set('authorization', 'Bearer should-not-be-stored')
      .set('cookie', 'a=b')
      .set('x-request-id', requestId)
      .set('x-forwarded-for', forwardedFor)
      .send(classifiedNotificationExample);

    // Then
    expect(res.status).toBe(200);

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(1);

    const row = rows[0]!;
    expect(row.eventType).toBe('classified-notification');
    expect(row.error).toBeNull();
    const payload = row.payload as { id?: string; type?: string };
    expect(payload.id).toBe(classifiedNotificationExample.id);
    expect(payload.type).toBe(classifiedNotificationExample.type);
    expect(row.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upserts a classifieds row with flattened columns', async () => {
    // Given
    const id = classifiedNotificationExample.id;
    const exampleImages = classifiedNotificationExample.media?.images ?? [];
    const examplePriceHistory = classifiedNotificationExample.transaction.price.history;

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(classifiedNotificationExample);

    // Then
    expect(res.status).toBe(200);

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);

    const classifiedRows = await db.select().from(classifieds).where(eq(classifieds.id, id));
    expect(classifiedRows).toHaveLength(1);

    const row = classifiedRows[0]!;
    expect(row.provider).toBe('immoteur');
    expect(row.lastWebhookEventId).toBe(eventRows[0]!.id);
    expect(row.currency).toBe('euro');
    expect(row.locationDepartment).toBe('75');
    expect(row.propertyType).toBe('apartment');
    expect(row.transactionType).toBe('sale');
    expect(row.transactionPriceCurrent).toBeTypeOf('number');

    const imageRows = await db
      .select()
      .from(classifiedImages)
      .where(eq(classifiedImages.classifiedId, id));
    expect(imageRows.length).toBe(exampleImages.length);
    if (imageRows.length > 0) {
      expect(imageRows[0]!.url).toMatch(/^https?:\/\//);
    }

    const priceHistoryRows = await db
      .select()
      .from(classifiedPriceHistory)
      .where(eq(classifiedPriceHistory.classifiedId, id));
    expect(priceHistoryRows.length).toBe(examplePriceHistory.length);
  });

  it('stores a classifieds export webhook and upserts all items', async () => {
    // Given
    const items = classifiedsExportExample.items;
    const firstItemId = items[0]?.id;

    // When
    const res = await request(app)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(classifiedsExportExample);

    // Then
    expect(res.status).toBe(200);

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]!.eventType).toBe('classifieds-export');
    expect(eventRows[0]!.error).toBeNull();
    expect(eventRows[0]!.payload).not.toBeNull();

    if (firstItemId) {
      const classifiedRows = await db
        .select()
        .from(classifieds)
        .where(eq(classifieds.id, firstItemId));
      expect(classifiedRows).toHaveLength(1);
      expect(classifiedRows[0]!.lastWebhookEventId).toBe(eventRows[0]!.id);
    }
  });

  it('metadata-only export stores receipt without listings', async () => {
    // Given
    const body = classifiedsExportExample;

    // When
    const res = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, duplicate: false });

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]).toMatchObject({
      eventType: 'classifieds-export',
      payload: null,
      error: null,
    });
    expect(eventRows[0]?.bodySha256).toMatch(/^[0-9a-f]{64}$/);

    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
    await expect(db.select().from(classifiedImages)).resolves.toHaveLength(0);
    await expect(db.select().from(classifiedPriceHistory)).resolves.toHaveLength(0);
  });

  it('metadata-only export stores validation errors without payloads', async () => {
    // Given
    const body = { exportId: classifiedsExportExample.exportId, items: [{}] };

    // When
    const res = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.payload).toBeNull();
    expect(eventRows[0]?.error).toBe('schema_invalid');
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('metadata-only export stores malformed JSON errors without payloads', async () => {
    // Given
    const raw = '{"exportId":';

    // When
    const res = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(raw);

    // Then
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, duplicate: false });

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.payload).toBeNull();
    expect(eventRows[0]?.error).toBe('invalid_json');
    expect(eventRows[0]?.bodySha256).toBe(createHash('sha256').update(raw, 'utf8').digest('hex'));
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('metadata-only oversized invalid export stores bounded receipt', async () => {
    // Given
    const body = {
      exportId: classifiedsExportExample.exportId,
      items: [{ unexpected: 'x'.repeat(9 * 1024 * 1024) }],
    };

    // When
    const res = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, duplicate: false });

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.payload).toBeNull();
    expect(eventRows[0]?.error).toBe('schema_invalid');
    expect(eventRows[0]?.error?.length).toBeLessThanOrEqual(32);
    expect(eventRows[0]?.bodySha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('metadata-only export stores append-only receipts for repeated payloads', async () => {
    // Given
    const body = classifiedsExportExample;

    // When
    const firstResponse = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);
    const secondResponse = await request(metadataOnlyApp)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body).toMatchObject({ ok: true, duplicate: false });
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body).toMatchObject({ ok: true, duplicate: false });

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(2);
    expect(eventRows.every((row) => row.payload === null)).toBe(true);
    expect(eventRows[0]?.bodySha256).toBe(eventRows[1]?.bodySha256);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('explicit persistence returns 503 when legacy metadata-only receipt storage fails', async () => {
    // Given
    await pool.query('ALTER TABLE webhook_events RENAME TO webhook_events_unavailable');

    // When
    let res;
    try {
      res = await request(metadataOnlyApp)
        .post('/webhooks/classifieds-export')
        .set('content-type', 'application/json')
        .send(classifiedsExportExample);
    } finally {
      await pool.query('ALTER TABLE webhook_events_unavailable RENAME TO webhook_events');
    }

    // Then
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false });
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(0);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('metadata-only export mode keeps notification persistence', async () => {
    // Given
    const body = classifiedNotificationExample;

    // When
    const res = await request(metadataOnlyApp)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.payload).not.toBeNull();
    await expect(db.select().from(classifieds)).resolves.toHaveLength(1);
    await expect(db.select().from(classifiedImages)).resolves.toHaveLength(1);
    await expect(db.select().from(classifiedPriceHistory)).resolves.toHaveLength(1);
  });

  it('stores multiple export events for repeated payloads', async () => {
    // When
    const res1 = await request(app)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(classifiedsExportExample);
    const res2 = await request(app)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(classifiedsExportExample);

    // Then
    expect(res1.status).toBe(200);
    expect(res1.body).toMatchObject({ ok: true, duplicate: false });
    expect(res2.status).toBe(200);
    expect(res2.body).toMatchObject({ ok: true, duplicate: false });

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(2);
  });

  it('stores schema_invalid for malformed export payloads', async () => {
    // Given
    const body = { exportId: '2f9b734d-9c22-46a0-8f20-0d1a2b3c4d5e', items: [{}] };

    // When
    const res = await request(app)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);

    const eventRows = await db.select().from(webhookEvents);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]!.error).toMatch(/^schema_invalid:/);

    const classifiedRows = await db.select().from(classifieds);
    expect(classifiedRows).toHaveLength(0);
  });

  it('only exposes the classified webhook route', async () => {
    // Given
    const body = {};

    // When
    const res1 = await request(app)
      .post('/webhooks/property-notification')
      .set('content-type', 'application/json')
      .send(body);
    const res2 = await request(app)
      .post('/webhooks/classifieds')
      .set('content-type', 'application/json')
      .send(body);
    const res3 = await request(app)
      .post('/webhooks/classifieds-export')
      .set('content-type', 'application/json')
      .send({ exportId: '2f9b734d-9c22-46a0-8f20-0d1a2b3c4d5e', items: [] });

    // Then
    expect(res1.status).toBe(404);
    expect(res2.status).toBe(404);
    expect(res3.status).toBe(200);
  });

  it('stores audit body hash even when JSON is invalid', async () => {
    // Given
    const raw = '{"id":';

    // When
    const res = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(raw);

    // Then
    expect(res.status).toBe(200);

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.bodySha256).toBe(createHash('sha256').update(raw, 'utf8').digest('hex'));
    expect(rows[0]?.error).toMatch(/^invalid_json:/);
  });

  it('rejects requests when webhook IP allowlist does not match', async () => {
    // Given
    const { createApp } = await import('../src/server.js');
    const blockedApp = createApp({ storage: persistentStorage, webhookAllowedIp: '10.0.0.1' });
    const body = { id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', type: 'created' };

    // When
    const res = await request(blockedApp)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(403);

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(0);
  });

  it('accepts requests when webhook IP allowlist matches', async () => {
    // Given
    const { createApp } = await import('../src/server.js');
    const allowedApp = createApp({ storage: persistentStorage, webhookAllowedIp: '127.0.0.1' });

    const id = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const body = { id, type: 'created' };

    // When
    const res = await request(allowedApp)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res.status).toBe(200);

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts both webhook routes from each listed egress source in metadata-only mode', async () => {
    // Given
    const { createApp } = await import('../src/server.js');
    const allowedApp = createApp({
      storage: persistentStorage,
      webhookAllowedIp: '192.0.2.10, 198.51.100.20',
      classifiedsExportStorageMode: 'metadata-only',
    });
    allowedApp.set('trust proxy', 1);

    // When
    const responses = [];
    for (const sourceIp of ['192.0.2.10', '198.51.100.20']) {
      responses.push(
        await request(allowedApp)
          .post('/webhooks/classified-notification')
          .set('X-Forwarded-For', sourceIp)
          .send(classifiedNotificationExample),
      );
      responses.push(
        await request(allowedApp)
          .post('/webhooks/classifieds-export')
          .set('X-Forwarded-For', sourceIp)
          .send(classifiedsExportExample),
      );
    }

    // Then
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(4);
    expect(rows.filter((row) => row.eventType === 'classified-notification')).toHaveLength(2);
    expect(rows.filter((row) => row.eventType === 'classifieds-export')).toHaveLength(2);
    expect(
      rows
        .filter((row) => row.eventType === 'classifieds-export')
        .every((row) => row.payload === null),
    ).toBe(true);
  });

  it('blocks unlisted sources on both routes without a receipt while health stays public', async () => {
    // Given
    const { createApp } = await import('../src/server.js');
    const blockedApp = createApp({ webhookAllowedIp: '192.0.2.10,198.51.100.20' });
    blockedApp.set('trust proxy', 1);

    // When
    const notification = await request(blockedApp)
      .post('/webhooks/classified-notification')
      .set('X-Forwarded-For', '192.0.2.10, 203.0.113.30')
      .send(classifiedNotificationExample);
    const exported = await request(blockedApp)
      .post('/webhooks/classifieds-export')
      .set('X-Forwarded-For', '203.0.113.30')
      .send(classifiedsExportExample);
    const health = await request(blockedApp).get('/health');

    // Then
    expect(notification.status).toBe(403);
    expect(notification.body).toEqual({ ok: false });
    expect(exported.status).toBe(403);
    expect(exported.body).toEqual({ ok: false });
    expect(health.status).toBe(200);
    await expect(db.select().from(webhookEvents)).resolves.toHaveLength(0);
    await expect(db.select().from(classifieds)).resolves.toHaveLength(0);
  });

  it('stores multiple events for the same classified id', async () => {
    // Given
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const body = { id, type: 'created' };

    // When
    const res1 = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);
    const res2 = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(body);

    // Then
    expect(res1.status).toBe(200);
    expect(res1.body).toMatchObject({ ok: true });
    expect(res2.status).toBe(200);
    expect(res2.body).toMatchObject({ ok: true });

    const rows = await db.select().from(webhookEvents);
    expect(rows).toHaveLength(2);
  });

  it('replaces images and price history on subsequent notifications', async () => {
    // Given
    const id = classifiedNotificationExample.id;

    const payload1 = structuredClone(classifiedNotificationExample);
    const payload2 = structuredClone(classifiedNotificationExample);

    const originalImageId = payload1.media?.images?.[0]?.id;
    const originalHistoryTimestamp = payload1.transaction.price.history[0]?.timestamp;

    const baseImage = payload1.media?.images?.[0];
    payload2.media = {
      images: [
        {
          ...(baseImage ?? {
            id: '11111111-1111-1111-8111-111111111111',
            position: 1,
            url: 'https://example.com/new.jpg',
          }),
          id: '11111111-1111-1111-8111-111111111111',
          position: 1,
          url: 'https://example.com/new.jpg',
        },
      ],
    };

    payload2.transaction.price.current = 640000;
    payload2.transaction.price.history = [
      {
        ...payload1.transaction.price.history[0]!,
        timestamp: '2025-09-16T09:00:00Z',
        value: 640000,
      },
    ];

    payload2.meta.lastModifiedAt = '2025-09-16T09:00:00Z';
    payload2.meta.lastSeenAt = '2025-09-16T09:00:00Z';

    // When
    const res1 = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(payload1);
    const eventRowsAfter1 = await db.select().from(webhookEvents);
    const res2 = await request(app)
      .post('/webhooks/classified-notification')
      .set('content-type', 'application/json')
      .send(payload2);

    // Then
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    expect(eventRowsAfter1).toHaveLength(1);
    const firstEventId = eventRowsAfter1[0]!.id;

    const eventRowsAfter2 = await db.select().from(webhookEvents);
    expect(eventRowsAfter2).toHaveLength(2);

    const secondEventId = eventRowsAfter2.find((row) => row.id !== firstEventId)?.id;
    expect(secondEventId).toBeTruthy();

    const classifiedRow = (await db.select().from(classifieds).where(eq(classifieds.id, id)))[0]!;
    expect(classifiedRow.lastWebhookEventId).toBe(secondEventId);
    expect(classifiedRow.transactionPriceCurrent).toBe(640000);

    const imageRows = await db
      .select()
      .from(classifiedImages)
      .where(eq(classifiedImages.classifiedId, id));
    expect(imageRows).toHaveLength(1);
    expect(imageRows[0]!.id).toBe('11111111-1111-1111-8111-111111111111');
    if (originalImageId) {
      expect(imageRows.find((img) => img.id === originalImageId)).toBeUndefined();
    }

    const priceHistoryRows = await db
      .select()
      .from(classifiedPriceHistory)
      .where(eq(classifiedPriceHistory.classifiedId, id));
    expect(priceHistoryRows).toHaveLength(1);
    if (originalHistoryTimestamp) {
      expect(
        priceHistoryRows.find(
          (h) => h.timestamp.toISOString() === new Date(originalHistoryTimestamp).toISOString(),
        ),
      ).toBeUndefined();
    }
  });

  it('enforces foreign keys for classifieds child tables', async () => {
    // Given
    const classifiedId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    // When
    let imagesErrorCode: string | undefined;
    try {
      await db.insert(classifiedImages).values({
        classifiedId,
        id: '11111111-1111-1111-1111-111111111111',
        position: 1,
        url: 'https://example.com/1.jpg',
        averageHash: null,
        differenceHash: null,
        perceptualHash: null,
      });
    } catch (err: CodedError) {
      imagesErrorCode = getPgErrorCode(err);
    }

    let priceHistoryErrorCode: string | undefined;
    try {
      await db.insert(classifiedPriceHistory).values({
        classifiedId,
        timestamp: new Date('2025-09-15T09:00:00Z'),
        value: 650000,
      });
    } catch (err: CodedError) {
      priceHistoryErrorCode = getPgErrorCode(err);
    }

    // Then
    expect(imagesErrorCode).toBe('23503');
    expect(priceHistoryErrorCode).toBe('23503');
  });
});
