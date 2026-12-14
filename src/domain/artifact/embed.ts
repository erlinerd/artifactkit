import { invalid } from '../errors.ts';
import type { ArtifactId } from './artifact.ts';

export interface EmbedGrant {
  readonly artifactId: ArtifactId;
  readonly id: string;
  readonly tokenDigest: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly origins: readonly string[];
  /** Null follows the current artifact version. */
  readonly version: number | null;
}

export const EMBED_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const MAX_EMBED_TTL_SECONDS = 90 * 24 * 60 * 60;
const DEFAULT_EMBED_TTL_SECONDS = 30 * 24 * 60 * 60;
const ORIGIN = /^https?:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^(?:[0-9]+\.){3}[0-9]+$/;

export function normalizeEmbedOrigins(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw invalid('Provide one to ten exact framing origins');
  }
  const origins = value.map((origin: unknown) => {
    if (typeof origin !== 'string' || origin.trim() !== origin || !ORIGIN.test(origin)) {
      throw invalid('Use an exact HTTPS origin such as https://docs.example.com');
    }
    const url = URL.parse(origin);
    if (!url || url.hostname.length > 253 || !url.hostname.split('.').every((label) => LABEL.test(label))) {
      throw invalid('Use a valid framing origin');
    }
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (!loopback && (url.protocol !== 'https:' || IPV4.test(url.hostname))) {
      throw invalid('Use an HTTPS origin with a DNS hostname outside local development');
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

export function embedExpiry(now: Date, input: unknown): string {
  const seconds = input === undefined ? DEFAULT_EMBED_TTL_SECONDS : input;
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_EMBED_TTL_SECONDS) {
    throw invalid('Embed duration must be between one second and 90 days');
  }
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export function embedVersion(input: unknown, latest: number): number | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1 || input > latest) {
    throw invalid('Choose an existing artifact version or omit it to follow the latest version');
  }
  return input;
}
