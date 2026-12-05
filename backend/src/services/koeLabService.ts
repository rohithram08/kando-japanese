import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { koeAiQuotas, userKoeConsents, userKoeToughWords } from '../db/schema.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { getUserDbDayKey } from './xpIntegrityService.js';
import { analyzeMoraPronunciation, type MoraAnalysisResult } from './moraAnalysis.js';

// ~10s at 128 kbps voice Opus/AAC (~160 KB) + container framing overhead = 200 KB.
// Do NOT trust client-supplied durationSeconds; enforce this byte-size cap server-side.
export const KOE_MAX_AUDIO_BYTES = 200 * 1024;
export const KOE_MAX_DURATION_SECONDS = 10;

export const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
]);

export function normalizeBaseMime(mime: string): string {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

export function validateAudioMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 12) return false;
  const base = normalizeBaseMime(mimeType);
  if (base === 'audio/webm') {
    return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
  }
  if (base === 'audio/mp4' || base === 'audio/m4a' || base === 'audio/x-m4a') {
    // ISO Base Media File Format: bytes 4..7 == 'ftyp'
    return buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  if (base === 'audio/ogg') {
    return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  }
  if (base === 'audio/wav' || base === 'audio/x-wav') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WAVE'
    );
  }
  return false;
}

export async function getKoeConsent(userId: string): Promise<{ consented: boolean; consentedAt: string | null }> {
  const row = await db.query.userKoeConsents.findFirst({
    where: eq(userKoeConsents.userId, userId),
  });
  const consented = Boolean(row?.consentedAt && !row?.revokedAt);
  return {
    consented,
    consentedAt: consented && row?.consentedAt
      ? (row.consentedAt instanceof Date ? row.consentedAt.toISOString() : String(row.consentedAt))
      : null,
  };
}

export async function setKoeConsent(userId: string, consented: boolean) {
  const now = new Date();
  if (consented) {
    await db.execute(sql`
      INSERT INTO user_koe_consents (user_id, consented_at, revoked_at, updated_at)
      VALUES (${userId}, ${now}, NULL, ${now})
      ON DUPLICATE KEY UPDATE consented_at = ${now}, revoked_at = NULL, updated_at = ${now}
    `);
  } else {
    await db.execute(sql`
      INSERT INTO user_koe_consents (user_id, consented_at, revoked_at, updated_at)
      VALUES (${userId}, NULL, ${now}, ${now})
      ON DUPLICATE KEY UPDATE consented_at = NULL, revoked_at = ${now}, updated_at = ${now}
    `);
  }
  return getKoeConsent(userId);
}

/**
 * Durable per-user + global daily quota enforcement in koe_ai_quotas.
 */
export async function consumeKoeAiQuota(userId: string): Promise<void> {
  const { dayKey } = await getUserDbDayKey(userId);
  const userQuotaKey = `user:${userId}:${dayKey}`;
  const globalQuotaKey = `global:${dayKey}`;
  const now = new Date();

  // Check current counts before incrementing
  const [userRow, globalRow] = await Promise.all([
    db.query.koeAiQuotas.findFirst({ where: eq(koeAiQuotas.quotaKey, userQuotaKey) }),
    db.query.koeAiQuotas.findFirst({ where: eq(koeAiQuotas.quotaKey, globalQuotaKey) }),
  ]);

  if ((userRow?.usedCount ?? 0) >= env.KOE_AI_USER_DAILY_CAP) {
    throw new AppError(429, 'Daily Koe Lab AI check limit reached for your account.', 'KOE_USER_QUOTA_EXCEEDED');
  }
  if ((globalRow?.usedCount ?? 0) >= env.KOE_AI_GLOBAL_DAILY_CAP) {
    throw new AppError(429, 'Daily Koe Lab AI capacity reached. Using offline analyzer.', 'KOE_GLOBAL_QUOTA_EXCEEDED');
  }

  await db.execute(sql`
    INSERT INTO koe_ai_quotas (quota_key, scope, day_key, used_count, updated_at)
    VALUES (${userQuotaKey}, 'user', ${dayKey}, 1, ${now})
    ON DUPLICATE KEY UPDATE used_count = used_count + 1, updated_at = ${now}
  `);

  await db.execute(sql`
    INSERT INTO koe_ai_quotas (quota_key, scope, day_key, used_count, updated_at)
    VALUES (${globalQuotaKey}, 'global', ${dayKey}, 1, ${now})
    ON DUPLICATE KEY UPDATE used_count = used_count + 1, updated_at = ${now}
  `);
}

export interface WhisperTranscriptionResult {
  text: string;
  advisoryDurationSec: number | null;
  words: Array<{ word: string; start: number; end: number }>;
}

const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

export async function transcribeWithGroqWhisper(
  buffer: Buffer,
  mimeType: string,
): Promise<WhisperTranscriptionResult> {
  if (!env.GROQ_API_KEY) {
    throw new AppError(503, 'AI speech service not configured', 'AI_NOT_CONFIGURED');
  }

  const baseMime = normalizeBaseMime(mimeType);
  const ext = baseMime.includes('mp4') || baseMime.includes('m4a')
    ? 'm4a'
    : baseMime.includes('ogg')
    ? 'ogg'
    : baseMime.includes('wav')
    ? 'wav'
    : 'webm';

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: baseMime }), `clip.${ext}`);
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'ja');
  form.append('temperature', '0');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  // Intentionally NO `prompt` parameter to avoid target-word bias.

  const res = await fetch(GROQ_WHISPER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: form,
    signal: AbortSignal.timeout(25_000),
  });

  if (res.status === 429) {
    throw new AppError(429, 'AI speech service busy. Falling back to local analysis.', 'AI_RATE_LIMITED');
  }
  if (!res.ok) {
    throw new AppError(503, 'AI speech service unavailable', 'AI_UNAVAILABLE');
  }

  const data = (await res.json()) as {
    text?: string;
    duration?: number;
    words?: Array<{ word?: string; start?: number; end?: number }>;
  };

  const words = Array.isArray(data.words)
    ? data.words
        .filter((w) => typeof w?.word === 'string')
        .map((w) => ({
          word: String(w.word),
          start: Number(w.start ?? 0),
          end: Number(w.end ?? 0),
        }))
    : [];

  return {
    text: String(data.text ?? '').trim(),
    advisoryDurationSec: typeof data.duration === 'number' ? data.duration : null,
    words,
  };
}

export async function recordToughWordAttempt(params: {
  userId: string;
  japanese: string;
  reading: string;
  romaji?: string;
  meaning?: string;
  score: number;
}): Promise<boolean> {
  const wordKey = (params.reading || params.japanese).slice(0, 160);
  const isTough = params.score < env.KOE_TOUGH_WORD_THRESHOLD;
  const now = new Date();

  const existing = await db.query.userKoeToughWords.findFirst({
    where: and(eq(userKoeToughWords.userId, params.userId), eq(userKoeToughWords.wordKey, wordKey)),
  });

  if (!existing && !isTough) {
    return false;
  }

  const mastered = !isTough;
  if (!existing) {
    await db.insert(userKoeToughWords).values({
      id: randomUUID(),
      userId: params.userId,
      wordKey,
      japanese: params.japanese.slice(0, 120),
      reading: params.reading.slice(0, 120),
      romaji: String(params.romaji || '').slice(0, 160),
      meaning: String(params.meaning || '').slice(0, 255),
      lastScore: params.score,
      attempts: 1,
      mastered,
      updatedAt: now,
    });
    return true;
  }

  await db
    .update(userKoeToughWords)
    .set({
      lastScore: params.score,
      attempts: sql`${userKoeToughWords.attempts} + 1`,
      mastered,
      updatedAt: now,
    })
    .where(eq(userKoeToughWords.id, existing.id));

  return !mastered;
}

export async function listToughWords(userId: string) {
  return db.query.userKoeToughWords.findMany({
    where: eq(userKoeToughWords.userId, userId),
    orderBy: [desc(userKoeToughWords.updatedAt)],
    limit: 100,
  });
}

export async function removeToughWord(userId: string, wordKey: string) {
  await db
    .delete(userKoeToughWords)
    .where(and(eq(userKoeToughWords.userId, userId), eq(userKoeToughWords.wordKey, wordKey)));
}

export async function evaluatePronunciationAudio(params: {
  userId: string;
  audioBuffer: Buffer;
  mimeType: string;
  targetJapanese: string;
  targetReading: string;
  targetRomaji?: string;
  meaning?: string;
  nativeLanguage?: string;
  transcriber?: (buffer: Buffer, mimeType: string) => Promise<WhisperTranscriptionResult>;
}): Promise<
  MoraAnalysisResult & {
    transcript: string;
    advisoryDurationSec: number | null;
    addedToToughWords: boolean;
    tipsReviewed: boolean;
  }
> {
  if (!env.KOE_AI_ENABLED) {
    throw new AppError(503, 'Koe Lab AI checking is currently disabled', 'KOE_AI_DISABLED');
  }

  const consent = await getKoeConsent(params.userId);
  if (!consent.consented) {
    throw new AppError(403, 'Explicit audio upload consent is required before using AI pronunciation check.', 'KOE_CONSENT_REQUIRED');
  }

  if (params.audioBuffer.length > KOE_MAX_AUDIO_BYTES) {
    throw new AppError(400, 'Audio clip exceeds the 200 KB (~10s) limit.', 'AUDIO_TOO_LONG');
  }

  if (!validateAudioMagicBytes(params.audioBuffer, params.mimeType)) {
    throw new AppError(400, 'Uploaded file content does not match an allowed audio format.', 'INVALID_AUDIO_FORMAT');
  }

  await consumeKoeAiQuota(params.userId);

  const transcribe = params.transcriber ?? transcribeWithGroqWhisper;
  const whisper = await transcribe(params.audioBuffer, params.mimeType);

  if (whisper.advisoryDurationSec !== null && whisper.advisoryDurationSec > KOE_MAX_DURATION_SECONDS + 1) {
    throw new AppError(400, `Audio clip must be ${KOE_MAX_DURATION_SECONDS} seconds or shorter.`, 'AUDIO_TOO_LONG');
  }

  const analysis = analyzeMoraPronunciation({
    targetJapanese: params.targetJapanese,
    targetReading: params.targetReading,
    heardTranscript: whisper.text,
    nativeLanguage: params.nativeLanguage,
  });

  const addedToToughWords = await recordToughWordAttempt({
    userId: params.userId,
    japanese: params.targetJapanese,
    reading: params.targetReading,
    romaji: params.targetRomaji,
    meaning: params.meaning,
    score: analysis.score,
  });

  return {
    ...analysis,
    transcript: whisper.text,
    advisoryDurationSec: whisper.advisoryDurationSec,
    addedToToughWords,
    tipsReviewed: env.KOE_TIPS_REVIEWED,
  };
}
