import { hash, verify, Algorithm, type Options } from '@node-rs/argon2';
import bcrypt from 'bcryptjs';

export const MIN_PASSWORD_LENGTH = 10;

/**
 * OWASP Password Storage Cheat Sheet minimum is memoryCost=19456 KiB (19 MiB),
 * timeCost=2, parallelism=1. We strengthen timeCost to 3 while staying within
 * tight Vercel Serverless Function memory bounds (19 MiB).
 */
export const ARGON2_OPTIONS: Options = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456, // 19 MiB
  timeCost: 3,
  parallelism: 1,
  outputLen: 32,
};

// Pre-computed dummy Argon2id hash generated with matching cost profile to neutralize timing attacks
// on unknown emails or OAuth accounts without password hashes.
let cachedDummyHash: string | null = null;

async function getDummyHash(): Promise<string> {
  if (!cachedDummyHash) {
    cachedDummyHash = await hash('kando-dummy-timing-equalizer-2026!', ARGON2_OPTIONS);
  }
  return cachedDummyHash;
}

export function isLegacyBcryptHash(storedHash: string | null | undefined): boolean {
  if (!storedHash) return false;
  return storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$');
}

export async function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
): Promise<{ valid: boolean; needsRehash: boolean }> {
  if (!storedHash) {
    await executeDummyPasswordVerify(password);
    return { valid: false, needsRehash: false };
  }

  if (isLegacyBcryptHash(storedHash)) {
    const valid = await bcrypt.compare(password, storedHash);
    return { valid, needsRehash: valid };
  }

  if (storedHash.startsWith('$argon2')) {
    try {
      const valid = await verify(storedHash, password);
      // Upgrade hash if an older Argon2 variant or lower cost was stored
      const needsRehash = valid && (!storedHash.startsWith('$argon2id$') || !storedHash.includes('m=19456,t=3,p=1'));
      return { valid, needsRehash };
    } catch {
      return { valid: false, needsRehash: false };
    }
  }

  await executeDummyPasswordVerify(password);
  return { valid: false, needsRehash: false };
}

export async function executeDummyPasswordVerify(password: string): Promise<boolean> {
  try {
    const dummy = await getDummyHash();
    await verify(dummy, password);
  } catch {
    // Ignore errors; purpose is constant CPU work
  }
  return false;
}
