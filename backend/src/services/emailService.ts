import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { waitUntil } from '@vercel/functions';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { emailDeliveryLogs } from '../db/schema.js';
import { env } from '../config/env.js';

export type EmailCategory = 'password_reset' | 'transactional';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  category?: EmailCategory;
  userId?: string | null;
  expiresAt?: Date | null;
}

export interface ProviderSendResult {
  ok: boolean;
  provider: 'resend' | 'brevo' | 'outbox';
  messageId?: string;
  retryable?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface EmailProvider {
  readonly name: 'resend' | 'brevo' | 'outbox';
  isConfigured(): boolean;
  send(msg: { to: string; subject: string; text: string; html?: string; category: EmailCategory }): Promise<ProviderSendResult>;
}

interface EncryptedEnvelope {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

// Ephemeral per-process fallback key used ONLY in local dev/test when EMAIL_ENVELOPE_KEY is unset.
// Never derived from JWT_SECRET.
const ephemeralDevEnvelopeKey = randomBytes(32);

function getEnvelopeKey(): Buffer {
  const configured = env.EMAIL_ENVELOPE_KEY?.trim();
  if (configured && configured.length >= 16) {
    return createHash('sha256').update(`kando-email-envelope-v1:${configured}`, 'utf8').digest();
  }
  if (env.NODE_ENV === 'production' && (env.RESEND_API_KEY || env.BREVO_API_KEY)) {
    throw new Error('EMAIL_ENVELOPE_KEY must be set in production when transactional email providers are enabled');
  }
  return ephemeralDevEnvelopeKey;
}

export function encryptEnvelope(payload: EncryptedEnvelope): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEnvelopeKey(), iv);
  const json = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptEnvelope(encoded: string): EncryptedEnvelope | null {
  try {
    const parts = encoded.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      getEnvelopeKey(),
      Buffer.from(ivB64, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(decrypted) as EncryptedEnvelope;
  } catch {
    return null;
  }
}

export function hashRecipient(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function parseFromHeader(raw: string): { name: string; email: string } {
  const m = /^(.*?)\s*<([^>]+)>$/.exec(raw.trim());
  if (m) {
    return { name: m[1].replace(/^["']|["']$/g, '').trim() || 'Kando Japanese', email: m[2].trim() };
  }
  return { name: 'Kando Japanese', email: raw.trim() };
}

function defaultOutboxDir(): string {
  return env.EMAIL_OUTBOX_DIR
    ? path.resolve(env.EMAIL_OUTBOX_DIR)
    : path.resolve(process.cwd(), '.tmp/email-outbox');
}

// ─── Providers ───────────────────────────────────────────────────────────────

export class ResendEmailProvider implements EmailProvider {
  readonly name = 'resend' as const;

  isConfigured(): boolean {
    return Boolean(env.RESEND_API_KEY);
  }

  async send(msg: { to: string; subject: string; text: string; html?: string }): Promise<ProviderSendResult> {
    if (!env.RESEND_API_KEY) {
      return { ok: false, provider: 'resend', retryable: false, errorCode: 'NOT_CONFIGURED', errorMessage: 'RESEND_API_KEY not set' };
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [msg.to],
          subject: msg.subject,
          text: msg.text,
          ...(msg.html ? { html: msg.html } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });

      const body = (await res.json().catch(() => null)) as { id?: string; message?: string; name?: string } | null;
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        return {
          ok: false,
          provider: 'resend',
          retryable,
          errorCode: `HTTP_${res.status}`,
          errorMessage: (body?.message || res.statusText || 'Resend rejected message').slice(0, 240),
        };
      }
      return { ok: true, provider: 'resend', messageId: body?.id || undefined };
    } catch (err: any) {
      return {
        ok: false,
        provider: 'resend',
        retryable: true,
        errorCode: 'NETWORK_ERROR',
        errorMessage: String(err?.message || 'Network failure').slice(0, 240),
      };
    }
  }
}

export class BrevoEmailProvider implements EmailProvider {
  readonly name = 'brevo' as const;

  isConfigured(): boolean {
    return Boolean(env.BREVO_API_KEY);
  }

  async send(msg: { to: string; subject: string; text: string; html?: string }): Promise<ProviderSendResult> {
    if (!env.BREVO_API_KEY) {
      return { ok: false, provider: 'brevo', retryable: false, errorCode: 'NOT_CONFIGURED', errorMessage: 'BREVO_API_KEY not set' };
    }
    const sender = parseFromHeader(env.EMAIL_FROM);
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': env.BREVO_API_KEY,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sender,
          to: [{ email: msg.to }],
          subject: msg.subject,
          textContent: msg.text,
          ...(msg.html ? { htmlContent: msg.html } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });

      const body = (await res.json().catch(() => null)) as { messageId?: string; message?: string; code?: string } | null;
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        return {
          ok: false,
          provider: 'brevo',
          retryable,
          errorCode: body?.code || `HTTP_${res.status}`,
          errorMessage: (body?.message || res.statusText || 'Brevo rejected message').slice(0, 240),
        };
      }
      return { ok: true, provider: 'brevo', messageId: body?.messageId || undefined };
    } catch (err: any) {
      return {
        ok: false,
        provider: 'brevo',
        retryable: true,
        errorCode: 'NETWORK_ERROR',
        errorMessage: String(err?.message || 'Network failure').slice(0, 240),
      };
    }
  }
}

export class DevOutboxProvider implements EmailProvider {
  readonly name = 'outbox' as const;

  isConfigured(): boolean {
    return env.NODE_ENV !== 'production';
  }

  async send(msg: { to: string; subject: string; text: string; html?: string; category: EmailCategory }): Promise<ProviderSendResult> {
    const dir = defaultOutboxDir();
    await fs.mkdir(dir, { recursive: true });
    const messageId = `outbox-${uuidv4()}`;
    const record = {
      id: messageId,
      createdAt: new Date().toISOString(),
      from: env.EMAIL_FROM,
      to: msg.to,
      category: msg.category,
      subject: msg.subject,
      text: msg.text,
      html: msg.html || null,
    };
    await fs.appendFile(path.join(dir, 'emails.jsonl'), `${JSON.stringify(record)}\n`, 'utf8');
    return { ok: true, provider: 'outbox', messageId };
  }
}

let customProvidersForTest: EmailProvider[] | null = null;
export function _setEmailProvidersForTest(providers: EmailProvider[] | null): void {
  customProvidersForTest = providers;
}

export function resolveActiveProviders(): EmailProvider[] {
  if (customProvidersForTest) return customProvidersForTest;

  const resend = new ResendEmailProvider();
  const brevo = new BrevoEmailProvider();
  const outbox = new DevOutboxProvider();

  if (env.EMAIL_PROVIDER === 'outbox') {
    return [outbox];
  }
  if (env.EMAIL_PROVIDER === 'resend') {
    return brevo.isConfigured() ? [resend, brevo] : [resend];
  }
  if (env.EMAIL_PROVIDER === 'brevo') {
    return resend.isConfigured() ? [brevo, resend] : [brevo];
  }

  // 'auto': Resend primary -> Brevo fallback in production; local dev outbox when keys omitted
  const list: EmailProvider[] = [];
  if (resend.isConfigured()) list.push(resend);
  if (brevo.isConfigured()) list.push(brevo);
  if (list.length === 0 && outbox.isConfigured()) list.push(outbox);
  return list;
}

// ─── Quota & Reserve Logic ───────────────────────────────────────────────────

export async function checkDailyQuota(
  category: EmailCategory,
  now: Date = new Date(),
): Promise<{ allowed: boolean; totalUsed: number; cap: number; reserve: number; reason?: string }> {
  const dayKey = utcDayKey(now);
  const rows = await db
    .select({
      n: sql<number>`count(*)`,
    })
    .from(emailDeliveryLogs)
    .where(
      and(
        eq(emailDeliveryLogs.dayKey, dayKey),
        eq(emailDeliveryLogs.status, 'sent'),
      ),
    );

  const totalUsed = Number(rows?.[0]?.n ?? 0);
  const cap = env.EMAIL_DAILY_CAP;
  const reserve = Math.min(env.EMAIL_RESET_RESERVE, cap);
  const generalCap = Math.max(0, cap - reserve);

  if (totalUsed >= cap) {
    console.error(`[email] ALERT: global daily email cap reached (${totalUsed}/${cap}) on ${dayKey}`);
    return { allowed: false, totalUsed, cap, reserve, reason: 'GLOBAL_DAILY_CAP_REACHED' };
  }

  if (category !== 'password_reset' && totalUsed >= generalCap) {
    console.error(
      `[email] ALERT: non-reset email quota reached (${totalUsed}/${generalCap}); reserving remaining ${cap - totalUsed} sends for password_reset`,
    );
    return { allowed: false, totalUsed, cap, reserve, reason: 'RESET_RESERVE_PROTECTED' };
  }

  return { allowed: true, totalUsed, cap, reserve };
}

// ─── Delivery Execution + Retries ────────────────────────────────────────────

const MAX_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

export async function attemptDelivery(deliveryId: string, now: Date = new Date()): Promise<{
  status: 'sent' | 'failed' | 'deferred_quota' | 'expired';
  provider?: string;
  messageId?: string;
}> {
  const row = await db.query.emailDeliveryLogs.findFirst({
    where: eq(emailDeliveryLogs.id, deliveryId),
  });
  if (!row) return { status: 'failed' };
  if (row.status === 'sent') return { status: 'sent', provider: row.provider || undefined, messageId: row.providerMessageId || undefined };

  if (row.expiresAt && new Date(row.expiresAt).getTime() <= now.getTime()) {
    await db
      .update(emailDeliveryLogs)
      .set({
        status: 'expired',
        lastError: 'Message expired before delivery',
        encryptedPayload: null,
        nextRetryAt: null,
      })
      .where(eq(emailDeliveryLogs.id, deliveryId));
    return { status: 'expired' };
  }

  const envelope = row.encryptedPayload ? decryptEnvelope(row.encryptedPayload) : null;
  if (!envelope) {
    await db
      .update(emailDeliveryLogs)
      .set({ status: 'failed', lastError: 'Missing or undecryptable envelope', encryptedPayload: null })
      .where(eq(emailDeliveryLogs.id, deliveryId));
    return { status: 'failed' };
  }

  const category = (row.category === 'password_reset' ? 'password_reset' : 'transactional') as EmailCategory;
  const quota = await checkDailyQuota(category, now);
  if (!quota.allowed) {
    await db
      .update(emailDeliveryLogs)
      .set({
        status: 'deferred_quota',
        lastError: quota.reason || 'Daily quota limit reached',
        nextRetryAt: new Date(now.getTime() + 15 * 60_000),
      })
      .where(eq(emailDeliveryLogs.id, deliveryId));
    return { status: 'deferred_quota' };
  }

  const providers = resolveActiveProviders();
  if (providers.length === 0) {
    await db
      .update(emailDeliveryLogs)
      .set({
        status: 'failed',
        attempts: row.attempts + 1,
        lastError: 'No configured email provider available',
        nextRetryAt: new Date(now.getTime() + RETRY_DELAYS_MS[0]),
      })
      .where(eq(emailDeliveryLogs.id, deliveryId));
    console.error('[email] No email provider configured; queued delivery for retry', { deliveryId, category });
    return { status: 'failed' };
  }

  let lastResult: ProviderSendResult | null = null;
  for (const provider of providers) {
    if (!provider.isConfigured()) continue;
    const res = await provider.send({
      to: envelope.to,
      subject: envelope.subject,
      text: envelope.text,
      html: envelope.html,
      category,
    });
    lastResult = res;
    if (res.ok) {
      await db
        .update(emailDeliveryLogs)
        .set({
          status: 'sent',
          provider: res.provider,
          providerMessageId: res.messageId || null,
          attempts: row.attempts + 1,
          sentAt: now,
          nextRetryAt: null,
          lastError: null,
          encryptedPayload: null, // Wipe payload (never retain token after send)
        })
        .where(eq(emailDeliveryLogs.id, deliveryId));
      return { status: 'sent', provider: res.provider, messageId: res.messageId };
    }
    console.error('[email] Provider rejected or failed, attempting fallback if available', {
      deliveryId,
      provider: res.provider,
      errorCode: res.errorCode,
    });
  }

  const nextAttempts = row.attempts + 1;
  const retryDelay = RETRY_DELAYS_MS[Math.min(nextAttempts - 1, RETRY_DELAYS_MS.length - 1)];
  await db
    .update(emailDeliveryLogs)
    .set({
      status: 'failed',
      provider: lastResult?.provider || null,
      attempts: nextAttempts,
      lastError: (lastResult?.errorMessage || lastResult?.errorCode || 'All providers failed').slice(0, 250),
      nextRetryAt: nextAttempts < row.maxAttempts ? new Date(now.getTime() + retryDelay) : null,
    })
    .where(eq(emailDeliveryLogs.id, deliveryId));

  return { status: 'failed', provider: lastResult?.provider };
}

/**
 * Persists a delivery record in email_delivery_logs and runs asynchronous delivery via
 * Vercel `waitUntil` (keeping HTTP responses fast and timing-uniform). Never logs tokens.
 */
export async function dispatchEmail(msg: EmailMessage, options?: { sync?: boolean }): Promise<string> {
  const now = new Date();
  const deliveryId = uuidv4();
  const category: EmailCategory = msg.category || 'transactional';
  const effectiveExpiresAt =
    msg.expiresAt ?? (category === 'password_reset' ? new Date(now.getTime() + 30 * 60 * 1000) : null);
  const encryptedPayload = encryptEnvelope({
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
  });

  await db.insert(emailDeliveryLogs).values({
    id: deliveryId,
    userId: msg.userId ?? null,
    recipientHash: hashRecipient(msg.to),
    category,
    dayKey: utcDayKey(now),
    subject: msg.subject.slice(0, 195),
    status: 'pending',
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    encryptedPayload,
    expiresAt: effectiveExpiresAt,
    nextRetryAt: now,
  });

  if (options?.sync) {
    await attemptDelivery(deliveryId, now);
    return deliveryId;
  }

  const backgroundTask = (async () => {
    try {
      const first = await attemptDelivery(deliveryId);
      if (first.status === 'failed') {
        // Quick second-chance retry in the same background invocation before leaving for cron
        await new Promise((r) => setTimeout(r, 400));
        await attemptDelivery(deliveryId);
      }
    } catch (err: any) {
      console.error('[email] Background dispatch failure', { deliveryId, message: err?.message });
    }
  })();

  try {
    waitUntil(backgroundTask);
  } catch {
    // Local Node/Vitest environments run backgroundTask cleanly without Vercel context
  }

  return deliveryId;
}

/**
 * Scheduled retry worker (triggered by Vercel Cron or external cron runner).
 * Expires stale reset emails, retries pending/failed rows under maxAttempts with provider failover.
 */
export async function retryPendingEmails(now: Date = new Date()): Promise<{
  processed: number;
  sent: number;
  failed: number;
  expired: number;
  deferred: number;
}> {
  const candidates = await db.query.emailDeliveryLogs.findMany({
    where: and(
      inArray(emailDeliveryLogs.status, ['pending', 'failed', 'deferred_quota']),
      sql`${emailDeliveryLogs.attempts} < ${emailDeliveryLogs.maxAttempts}`,
      or(isNull(emailDeliveryLogs.nextRetryAt), lte(emailDeliveryLogs.nextRetryAt, now)),
    ),
    orderBy: [asc(emailDeliveryLogs.createdAt)],
    limit: 25,
  });

  let sent = 0;
  let failed = 0;
  let expired = 0;
  let deferred = 0;

  // Prioritize password_reset ahead of general transactional emails
  const sorted = [...candidates].sort((a, b) => {
    if (a.category === b.category) return 0;
    return a.category === 'password_reset' ? -1 : 1;
  });

  for (const row of sorted) {
    const res = await attemptDelivery(row.id, now);
    if (res.status === 'sent') sent += 1;
    else if (res.status === 'expired') expired += 1;
    else if (res.status === 'deferred_quota') deferred += 1;
    else failed += 1;
  }

  return { processed: sorted.length, sent, failed, expired, deferred };
}
