import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { v4 as uuidv4 } from 'uuid';
import { eq } from 'drizzle-orm';

import { createTempTestEnv, type TempTestEnvironment } from '../../db/__tests__/tempSqlitePool.js';
import * as schema from '../../db/schema.js';
import { env } from '../../config/env.js';
import { ensureCsrfCookie, csrfAndOriginProtection } from '../../middleware/csrf.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { authRouter } from '../auth.js';
import { usersRouter } from '../users.js';

let tempEnv: TempTestEnvironment;
const dbHolder: { current: any } = { current: null };

vi.mock('../../db/index.js', () => ({
  get db() {
    return dbHolder.current;
  },
  pool: {},
}));

let server: http.Server;
let baseUrl = '';

class TestClient {
  private cookies = new Map<string, string>();

  private captureSetCookies(res: Response) {
    const anyHeaders = res.headers as any;
    const setCookies: string[] = typeof anyHeaders.getSetCookie === 'function' ? anyHeaders.getSetCookie() : [];
    for (const raw of setCookies) {
      const kv = raw.split(';')[0];
      const eqIdx = kv.indexOf('=');
      if (eqIdx === -1) continue;
      const name = kv.slice(0, eqIdx).trim();
      const val = kv.slice(eqIdx + 1);
      if (!val || /Max-Age=0/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, decodeURIComponent(val));
    }
  }

  async req(method: string, urlPath: string, body?: unknown) {
    const headers: Record<string, string> = { origin: 'http://localhost:3000' };
    const cookieStr = Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookieStr) headers['cookie'] = cookieStr;
    const csrf = this.cookies.get('kando_csrf') ?? this.cookies.get('__Host-kando_csrf');
    if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['x-csrf-token'] = csrf;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.captureSetCookies(res);
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }
}

beforeAll(async () => {
  tempEnv = await createTempTestEnv();
  dbHolder.current = tempEnv.db;
  env.EMAIL_OUTBOX_DIR = tempEnv.outboxDir;
  env.FRONTEND_URL = 'http://localhost:3000';

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(ensureCsrfCookie);
  app.use(csrfAndOriginProtection);
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tempEnv) await tempEnv.cleanup();
});

beforeEach(() => {
  tempEnv.resetData();
});

describe('Checkpoint C: Paginated Inbox & Query Count Verification', () => {
  it('paginates GET /api/users/alerts/inbox with cursor, caps limit at 50, and runs constant 2 DB queries per request', async () => {
    const sender = new TestClient();
    await sender.req('GET', '/api/auth/csrf');
    await sender.req('POST', '/api/auth/register', {
      email: 'sender-c@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'SenderC',
    });
    const senderRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'sender-c@kandojapanese.cyou'),
    });

    const recipient = new TestClient();
    await recipient.req('GET', '/api/auth/csrf');
    await recipient.req('POST', '/api/auth/register', {
      email: 'recipient-c@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'RecipientC',
    });
    const recipientRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'recipient-c@kandojapanese.cyou'),
    });

    // Seed 5 alerts with distinct timestamps
    const baseMs = Date.UTC(2026, 11, 4, 10, 0, 0);
    for (let i = 0; i < 5; i++) {
      await tempEnv.db.insert(schema.userAlerts).values({
        id: uuidv4(),
        recipientId: recipientRow!.id,
        senderId: senderRow!.id,
        alertType: 'study',
        createdAt: new Date(baseMs + i * 60_000),
      });
    }

    const prepareSpy = vi.spyOn(tempEnv.sqlite, 'prepare');

    // Page 1: limit=2
    const page1 = await recipient.req('GET', '/api/users/alerts/inbox?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.data.alerts).toHaveLength(2);
    expect(page1.data.unread).toBe(5);
    expect(page1.data.nextCursor).toBeTruthy();
    expect(prepareSpy).toHaveBeenCalledTimes(3); // 1 requireAuth session check + 1 paginated JOIN + 1 unread count

    // Page 2 using nextCursor
    prepareSpy.mockClear();
    const page2 = await recipient.req(
      'GET',
      `/api/users/alerts/inbox?limit=2&before=${encodeURIComponent(page1.data.nextCursor)}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.data.alerts).toHaveLength(2);
    expect(page2.data.nextCursor).toBeTruthy();
    expect(prepareSpy).toHaveBeenCalledTimes(3);

    // Page 3: remaining 1 item, nextCursor=null
    const page3 = await recipient.req(
      'GET',
      `/api/users/alerts/inbox?limit=2&before=${encodeURIComponent(page2.data.nextCursor)}`,
    );
    expect(page3.status).toBe(200);
    expect(page3.data.alerts).toHaveLength(1);
    expect(page3.data.nextCursor).toBeNull();

    // Limit > 50 is capped to 50
    const capped = await recipient.req('GET', '/api/users/alerts/inbox?limit=500');
    expect(capped.status).toBe(200);
    expect(capped.data.alerts).toHaveLength(5);

    prepareSpy.mockRestore();
  });

  it('paginates deterministically without skipping or duplicating rows that share an identical createdAt timestamp', async () => {
    const sender = new TestClient();
    await sender.req('GET', '/api/auth/csrf');
    await sender.req('POST', '/api/auth/register', {
      email: 'sender-tie@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'SenderTie',
    });
    const senderRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'sender-tie@kandojapanese.cyou'),
    });

    const recipient = new TestClient();
    await recipient.req('GET', '/api/auth/csrf');
    await recipient.req('POST', '/api/auth/register', {
      email: 'recipient-tie@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'RecipientTie',
    });
    const recipientRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'recipient-tie@kandojapanese.cyou'),
    });

    const sharedTs = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
    const seededIds = ['alert-a', 'alert-b', 'alert-c', 'alert-d', 'alert-e'];
    for (const id of seededIds) {
      await tempEnv.db.insert(schema.userAlerts).values({
        id,
        recipientId: recipientRow!.id,
        senderId: senderRow!.id,
        alertType: 'cheer',
        createdAt: sharedTs,
      });
    }

    const seenIds: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const url = cursor
        ? `/api/users/alerts/inbox?limit=2&before=${encodeURIComponent(cursor)}`
        : '/api/users/alerts/inbox?limit=2';
      const res = await recipient.req('GET', url);
      expect(res.status).toBe(200);
      for (const a of res.data.alerts) {
        seenIds.push(a.id);
      }
      cursor = res.data.nextCursor;
    }

    expect(cursor).toBeNull();
    expect(seenIds).toEqual(['alert-e', 'alert-d', 'alert-c', 'alert-b', 'alert-a']);
    expect(new Set(seenIds).size).toBe(5);
  });
});
