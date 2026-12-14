import { DomainError } from '../domain/errors.ts';

/** Optional host port. Credentials and checkout sessions never cross the tool boundary. */
export interface UsageProvider {
  readonly billingUrl?: string;
  usageFor(owner: string): Promise<{ remaining: number; limit: number }>;
}

export async function readUsage(provider: UsageProvider, owner: string) {
  const { remaining, limit } = await provider.usageFor(owner);
  if (![remaining, limit].every(Number.isSafeInteger) || remaining < 0 || limit < remaining)
    throw new DomainError('invalid', 'Invalid allowance');
  if (!provider.billingUrl) return { remaining, limit };
  const url = URL.parse(provider.billingUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search)
    throw new DomainError('invalid', 'Expected a public HTTPS billing page');
  return { remaining, limit, billingUrl: url.href };
}
