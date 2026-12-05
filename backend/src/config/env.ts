import { z } from 'zod';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load from root .env file reliably
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Database
  DATABASE_HOST: z.string().min(1),
  DATABASE_PORT: z.coerce.number().default(4000),
  DATABASE_USER: z.string().min(1),
  DATABASE_PASSWORD: z.string().min(1),
  DATABASE_NAME: z.string().default('nihongo_master'),
  DATABASE_SSL: z.string().transform(v => v === 'true').default('true'),

  // JWT & Key Rotation (comma-separated previous secrets allow zero-downtime key rotation)
  JWT_SECRET: z.string().min(32),
  JWT_PREVIOUS_SECRETS: z.string().optional().default(''),
  ACCESS_TOKEN_EXPIRES_IN: z.string().default('15m'),
  REFRESH_TOKEN_EXPIRES_IN: z.string().default('30d'),
  // Retained temporarily only for env validation backward compatibility; unused for session lifetimes.
  JWT_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),

  // AI
  GROQ_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),

  // CORS & Origin Allowlist (must come strictly from environment in production)
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:5173'),

  // Rate Limiting (global non-auth limiter)
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(900000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(100),

  // Google OAuth
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CALLBACK_URL: z.string().optional(),
  FRONTEND_URL: z.string().default('http://localhost:5173'),

  // Transactional email (Resend primary + Brevo fallback + dev file outbox)
  EMAIL_PROVIDER: z.enum(['auto', 'resend', 'brevo', 'outbox']).default('auto'),
  RESEND_API_KEY: z.string().optional(),
  BREVO_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('Kando Japanese <noreply@mail.kandojapanese.cyou>'),
  EMAIL_DAILY_CAP: z.coerce.number().int().min(1).default(100),
  EMAIL_RESET_RESERVE: z.coerce.number().int().min(0).default(25),
  EMAIL_OUTBOX_DIR: z.string().optional(),
  // Dedicated AES-256-GCM envelope key (never derived from JWT_SECRET)
  EMAIL_ENVELOPE_KEY: z.string().optional(),

  // Internal scheduled cron bearer secret (e.g., Vercel Cron -> /api/internal/cron/retry-emails)
  CRON_SECRET: z.string().optional(),

  // Server-graded placement configuration (Checkpoint B1)
  PLACEMENT_ENABLED: z.string().transform(v => v !== 'false').default('true'),
  PLACEMENT_QUESTIONS_PER_ATTEMPT: z.coerce.number().int().min(1).max(50).default(8),
  PLACEMENT_PASS_SCORE: z.coerce.number().int().min(1).max(50).default(7),
  PLACEMENT_MIN_POOL_PER_LEVEL: z.coerce.number().int().min(1).max(500).default(24),
  PLACEMENT_COOLDOWN_MINUTES: z.coerce.number().int().min(0).max(1440).default(15),
  PLACEMENT_DAILY_CAP: z.coerce.number().int().min(1).max(50).default(3),
  PLACEMENT_MIN_DURATION_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  PLACEMENT_ATTEMPT_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),

  // XP & Progress Integrity (Checkpoint B3)
  DAILY_XP_CAP: z.coerce.number().int().min(1).max(10000).default(500),
  PROGRESS_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(5000).default(60),

  // Koe Lab AI Pronunciation Studio (Checkpoint G1)
  KOE_AI_ENABLED: z.string().transform(v => v !== 'false').default('true'),
  KOE_TIPS_REVIEWED: z.string().transform(v => v === 'true').default('false'),
  KOE_AI_USER_DAILY_CAP: z.coerce.number().int().min(1).max(1000).default(40),
  KOE_AI_GLOBAL_DAILY_CAP: z.coerce.number().int().min(1).max(100000).default(2000),
  KOE_TOUGH_WORD_THRESHOLD: z.coerce.number().int().min(1).max(100).default(75),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

/**
 * Returns JWT secrets for token verification: active signing secret first,
 * followed by valid (>=32 chars) previous secrets during rotation windows.
 */
export function getJwtVerificationSecrets(): string[] {
  const previous = (env.JWT_PREVIOUS_SECRETS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length >= 32 && s !== env.JWT_SECRET);
  return [env.JWT_SECRET, ...previous];
}

/**
 * Strict origin allowlist derived purely from environment configuration
 * (CORS_ORIGINS + FRONTEND_URL origin). Localhost origins are included in non-production only.
 */
export function getAllowedOrigins(): Set<string> {
  const set = new Set<string>();
  const addOrigin = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      set.add(new URL(trimmed).origin);
    } catch {
      // Ignore malformed env origin entries rather than matching substrings
    }
  };

  for (const entry of env.CORS_ORIGINS.split(',')) {
    addOrigin(entry);
  }
  addOrigin(env.FRONTEND_URL);

  if (env.NODE_ENV !== 'production') {
    set.add('http://localhost:3000');
    set.add('http://localhost:5173');
    set.add('http://127.0.0.1:3000');
    set.add('http://127.0.0.1:5173');
  }
  return set;
}

