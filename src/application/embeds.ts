import { DEFAULT_ACCESS, accessFor } from '../domain/access.ts';
import { ARTIFACT_ID_PATTERN, asArtifactId, bodyKey, type ArtifactMeta } from '../domain/artifact/artifact.ts';
import { EMBED_KEY_PATTERN, embedExpiry, embedVersion, normalizeEmbedOrigins, type EmbedGrant } from '../domain/artifact/embed.ts';
import { privateCapabilities } from '../domain/capability/visibility.ts';
import { conflict, forbidden, notFound, unsupported } from '../domain/errors.ts';
import { DEFAULT_LIMITS } from '../domain/policy/contract.ts';
import { artifactCsp } from '../domain/policy/csp.ts';
import type { EmbedGrantStore } from '../ports/embed-grant-store.ts';
import { getArtifactMeta, type Deps } from './artifacts.ts';

export type EmbedGrantSummary = Omit<EmbedGrant, 'tokenDigest'>;

export interface EmbedGrantInput {
  readonly origins: unknown;
  readonly version?: unknown;
  readonly ttlSeconds?: unknown;
}

const missing = () => notFound('Unknown, expired or revoked embed');

function storeFor(deps: Deps): EmbedGrantStore {
  if (!deps.embedGrants) throw unsupported('This host does not issue embeds');
  return deps.embedGrants;
}

async function ownedArtifact(deps: Deps, artifactId: string, owner: string): Promise<ArtifactMeta> {
  const meta = await getArtifactMeta(deps, asArtifactId(artifactId));
  if (meta.owner !== owner) throw notFound('Artifact not found');
  return meta;
}

async function allowsGuestEmbed(deps: Deps, meta: ArtifactMeta): Promise<boolean> {
  if (meta.sharePasswordHash || privateCapabilities(meta.capabilities).length > 0) return false;
  const settings = (await deps.access?.get(meta.id))?.settings ?? DEFAULT_ACCESS;
  return !settings.captureLeads && accessFor({ owner: meta.owner, validLink: true, identity: {}, settings }).view;
}

const summarize = ({ tokenDigest: _digest, ...summary }: EmbedGrant): EmbedGrantSummary => summary;

async function digestOf(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createEmbedGrant(
  deps: Deps, artifactId: string, owner: string, input: EmbedGrantInput,
): Promise<{ grant: EmbedGrantSummary; token: string }> {
  const store = storeFor(deps);
  const meta = await ownedArtifact(deps, artifactId, owner);
  if (!(await allowsGuestEmbed(deps, meta))) throw forbidden('This artifact requires an authenticated or gated viewer');
  const now = deps.runtime.now();
  const origins = normalizeEmbedOrigins(input.origins);
  const version = embedVersion(input.version, meta.version);
  const expiresAt = embedExpiry(now, input.ttlSeconds);
  const token = deps.runtime.ids.shareToken();
  const id = deps.runtime.ids.shareToken();
  if (!EMBED_KEY_PATTERN.test(token) || !EMBED_KEY_PATTERN.test(id) || id === token) {
    throw unsupported('The host must provide two independently generated embed keys');
  }
  const grant: EmbedGrant = {
    artifactId: meta.id, id, tokenDigest: await digestOf(token),
    createdAt: now.toISOString(), expiresAt, origins, version,
  };
  if (!(await store.insert(grant))) throw conflict('An embed with this ID already exists; retry with a new grant');
  // Deletion can win between the ownership read and insert on hosts without a shared transaction.
  // If it already won, clean up the orphan. If it happens next, deleteArtifact removes the grant.
  try {
    await ownedArtifact(deps, artifactId, owner);
  } catch (error) {
    await store.remove(meta.id, id);
    throw error;
  }
  return { grant: summarize(grant), token };
}

export async function listEmbedGrants(deps: Deps, artifactId: string, owner: string): Promise<EmbedGrantSummary[]> {
  const store = storeFor(deps);
  const meta = await ownedArtifact(deps, artifactId, owner);
  return (await store.list(meta.id)).map(summarize);
}

export async function revokeEmbedGrant(deps: Deps, artifactId: string, owner: string, grantId: string): Promise<boolean> {
  const store = storeFor(deps);
  const meta = await ownedArtifact(deps, artifactId, owner);
  return EMBED_KEY_PATTERN.test(grantId) && store.remove(meta.id, grantId);
}

export async function serveEmbed(
  deps: Deps, artifactId: string, grantId: string, token: string,
): Promise<{ html: string; csp: string }> {
  if (!deps.embedGrants || !ARTIFACT_ID_PATTERN.test(artifactId) || !EMBED_KEY_PATTERN.test(grantId) || !EMBED_KEY_PATTERN.test(token)) {
    throw missing();
  }
  const id = asArtifactId(artifactId);
  const grant = await deps.embedGrants.get(id, grantId);
  if (!grant || grant.artifactId !== id || grant.id !== grantId ||
      !(Date.parse(grant.expiresAt) > deps.runtime.now().getTime()) || grant.tokenDigest !== await digestOf(token)) {
    throw missing();
  }
  const meta = await deps.store.get(id);
  if (!meta || !(await allowsGuestEmbed(deps, meta))) throw missing();
  const version = grant.version ?? meta.version;
  const html = await deps.bodies.get(bodyKey(id, version));
  if (html === null) throw missing();
  return {
    html,
    csp: artifactCsp({
      limits: deps.limits ?? DEFAULT_LIMITS,
      frameAncestors: normalizeEmbedOrigins(grant.origins),
      readOnlyEmbed: true,
    }),
  };
}
