import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Constant-time bearer token comparison. Hashing first gives equal-length
 * buffers so `timingSafeEqual` never throws and token length isn't leaked.
 */
export function isValidAdminToken(expected: string | undefined, header: string | undefined): boolean {
  if (!expected || !header?.startsWith('Bearer ')) return false;
  return timingSafeEqual(digest(expected), digest(header.slice('Bearer '.length)));
}
