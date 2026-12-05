import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { eq } from 'drizzle-orm';

import { createTempTestEnv, type TempTestEnvironment } from '../../db/__tests__/tempSqlitePool.js';
import * as schema from '../../db/schema.js';
import { env } from '../../config/env.js';
import { ensureCsrfCookie, csrfAndOriginProtection } from '../../middleware/csrf.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { authRouter } from '../auth.js';
import { aiRouter } from '../ai.js';
import { runKoeEvalHarness } from '../../services/__tests__/koeLabEvalHarness.js';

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

const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
const MP4_MAGIC = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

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

  private buildHeaders(hasJsonBody: boolean) {
    const headers: Record<string, string> = { origin: 'http://localhost:3000' };
    const cookieStr = Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookieStr) headers['cookie'] = cookieStr;
    const csrf = this.cookies.get('kando_csrf') ?? this.cookies.get('__Host-kando_csrf');
    if (csrf) headers['x-csrf-token'] = csrf;
    if (hasJsonBody) headers['content-type'] = 'application/json';
    return headers;
  }

  async req(method: string, urlPath: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: this.buildHeaders(body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.captureSetCookies(res);
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }

  async uploadAudio(urlPath: string, fileBuf: Buffer, mimeType: string, fields: Record<string, string>) {
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array(fileBuf)], { type: mimeType }), 'clip.webm');
    for (const [k, v] of Object.entries(fields)) {
      form.append(k, v);
    }
    const headers = this.buildHeaders(false);
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: 'POST',
      headers,
      body: form,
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
  env.GROQ_API_KEY = 'test-groq-key';

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(ensureCsrfCookie);
  app.use(csrfAndOriginProtection);
  app.use('/api/auth', authRouter);
  app.use('/api/ai', aiRouter);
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
  vi.unstubAllGlobals();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tempEnv) await tempEnv.cleanup();
});

beforeEach(() => {
  tempEnv.resetData();
  env.KOE_AI_ENABLED = true;
  env.KOE_AI_USER_DAILY_CAP = 40;
  env.KOE_AI_GLOBAL_DAILY_CAP = 2000;
  env.KOE_TOUGH_WORD_THRESHOLD = 75;
});

describe('Checkpoint G1: Koe Lab AI Pronunciation Studio', () => {
  it('requires explicit revocable consent before audio upload and rejects spoofed magic bytes or >10s duration', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'koe-consent@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'KoeConsent',
    });

    // Without consent -> 403 KOE_CONSENT_REQUIRED
    const blocked = await client.uploadAudio('/api/ai/pronunciation-check', WEBM_MAGIC, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '2.5',
    });
    expect(blocked.status).toBe(403);
    expect(blocked.data.error.code).toBe('KOE_CONSENT_REQUIRED');

    // Grant consent
    const granted = await client.req('PUT', '/api/ai/koe-lab/consent', { consented: true });
    expect(granted.status).toBe(200);
    expect(granted.data.consented).toBe(true);

    // Spoofed magic bytes (text labeled as audio/webm) -> 400 INVALID_AUDIO_FORMAT
    const spoofed = await client.uploadAudio(
      '/api/ai/pronunciation-check',
      Buffer.from('not-really-webm-bytes-here'),
      'audio/webm',
      { targetJapanese: '切手', targetReading: 'きって', durationSeconds: '2.0' },
    );
    expect(spoofed.status).toBe(400);
    expect(spoofed.data.error.code).toBe('INVALID_AUDIO_FORMAT');

    // Large (>200 KB) file claiming short durationSeconds ("1.5") is rejected (never trust client durationSeconds)
    const oversizedWebm = Buffer.concat([WEBM_MAGIC, Buffer.alloc(210 * 1024)]);
    const tooLarge = await client.uploadAudio('/api/ai/pronunciation-check', oversizedWebm, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '1.5',
    });
    expect(tooLarge.status).toBeGreaterThanOrEqual(400);
    expect(tooLarge.status).toBeLessThan(500);

    // Revoke consent -> blocked again
    const revoked = await client.req('PUT', '/api/ai/koe-lab/consent', { consented: false });
    expect(revoked.status).toBe(200);
    expect(revoked.data.consented).toBe(false);
    const afterRevoke = await client.uploadAudio('/api/ai/pronunciation-check', WEBM_MAGIC, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '2.0',
    });
    expect(afterRevoke.status).toBe(403);
    expect(afterRevoke.data.error.code).toBe('KOE_CONSENT_REQUIRED');
  });

  it('scores deterministically with Whisper, updates My Tough Words (<75), enforces daily quota & KOE_AI_ENABLED kill switch', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'koe-ai@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'KoeAI',
    });
    await client.req('PUT', '/api/ai/koe-lab/consent', { consented: true });

    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.groq.com/openai/v1/audio/transcriptions')) {
        // Verify no target prompt bias is sent
        const body = init?.body as FormData;
        expect(body.get('prompt')).toBeNull();
        expect(body.get('temperature')).toBe('0');
        expect(body.get('language')).toBe('ja');

        return new Response(
          JSON.stringify({
            text: 'きて',
            duration: 1.4,
            words: [{ word: 'きて', start: 0.1, end: 1.1 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(input, init);
    });
    vi.stubGlobal('fetch', mockFetch);

    env.KOE_AI_USER_DAILY_CAP = 2;

    // 1. きって vs きて -> 2/3 morae = 67 (<75 -> saved to My Tough Words)
    const r1 = await client.uploadAudio('/api/ai/pronunciation-check', WEBM_MAGIC, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      targetRomaji: 'kitte',
      meaning: 'stamp',
      nativeLanguage: 'Tamil',
      durationSeconds: '1.4',
    });
    expect(r1.status).toBe(200);
    expect(r1.data.estimateLabel).toBe('AI estimate');
    expect(r1.data.tipsReviewed).toBe(false);
    expect(r1.data.score).toBe(67);
    expect(r1.data.addedToToughWords).toBe(true);
    expect(r1.data.tips[0].language).toBe('ta');

    const toughList = await client.req('GET', '/api/ai/koe-lab/tough-words');
    expect(toughList.status).toBe(200);
    expect(toughList.data.words).toHaveLength(1);
    expect(toughList.data.words[0].wordKey).toBe('きって');

    // 2. Second request succeeds (reaches cap 2/2)
    const r2 = await client.uploadAudio('/api/ai/pronunciation-check', MP4_MAGIC, 'audio/mp4', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '1.4',
    });
    expect(r2.status).toBe(200);

    // 3. Third request hits durable per-user daily quota -> 429 KOE_USER_QUOTA_EXCEEDED
    const r3 = await client.uploadAudio('/api/ai/pronunciation-check', WEBM_MAGIC, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '1.4',
    });
    expect(r3.status).toBe(429);
    expect(r3.data.error.code).toBe('KOE_USER_QUOTA_EXCEEDED');

    // 4. Kill switch KOE_AI_ENABLED=false -> 503 KOE_AI_DISABLED
    env.KOE_AI_ENABLED = false;
    const r4 = await client.uploadAudio('/api/ai/pronunciation-check', WEBM_MAGIC, 'audio/webm', {
      targetJapanese: '切手',
      targetReading: 'きって',
      durationSeconds: '1.4',
    });
    expect(r4.status).toBe(503);
    expect(r4.data.error.code).toBe('KOE_AI_DISABLED');

    vi.stubGlobal('fetch', originalFetch);
  });

  it('runs Koe Lab evaluation harness and reports not_yet_measured_with_real_recordings', () => {
    const report = runKoeEvalHarness([
      {
        id: 's1',
        targetJapanese: 'お祖母さん',
        targetReading: 'おばあさん',
        expectedError: 'long_vowel',
        simulatedTranscript: 'おばさん',
      },
      {
        id: 's2',
        targetJapanese: '切手',
        targetReading: 'きって',
        expectedError: 'sokuon',
        simulatedTranscript: 'きて',
      },
      {
        id: 's3',
        targetJapanese: '机',
        targetReading: 'つくえ',
        expectedError: 'tsu',
        simulatedTranscript: 'すくえ',
      },
    ]);

    expect(report.measurementStatus).toBe('not_yet_measured_with_real_recordings');
    expect(report.sampleCount).toBe(3);
    expect(report.results.every((r) => r.detectedExpectedError)).toBe(true);
  });
});
