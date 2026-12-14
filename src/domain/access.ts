import { invalid } from './errors.ts';
import type { Level } from './level/level.ts';

/**
 * Collaboration roles, lowest to highest (ADR 0006 section 2). `contributor` is the additive role between
 * `commenter` and `editor`: signed in, may write where a page's `db` rules allow (level `interact`), may not
 * republish the page.
 */
export type AccessRole = 'viewer' | 'commenter' | 'contributor' | 'editor';
export const ACCESS_ROLES: readonly AccessRole[] = ['viewer', 'commenter', 'contributor', 'editor'];
export interface AccessSettings {
  readonly linkRole: AccessRole | null;
  readonly verifiedEmailComments: boolean;
  readonly requireVerifiedEmail: boolean;
  readonly captureLeads: boolean;
  readonly grants: readonly { email: string; role: AccessRole }[];
}
/** Identity is supplied by trusted host code, never from an artifact's message/body. */
export interface AccessIdentity { readonly id?: string; readonly verifiedEmail?: string }
export interface AccessCapabilities { view: boolean; comment: boolean; edit: boolean; manage: boolean }
export const DEFAULT_ACCESS: AccessSettings = Object.freeze({ linkRole: 'viewer', verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false, grants: Object.freeze([]) });
const role = (value: unknown): value is AccessRole => ACCESS_ROLES.includes(value as AccessRole);
export function normaliseAccess(value: unknown): AccessSettings {
  if (!value || typeof value !== 'object') throw invalid('Access settings are required');
  const v = value as Record<string, unknown>;
  if (v.linkRole !== null && !role(v.linkRole)) throw invalid('Choose viewer, commenter, contributor, editor or restricted access');
  for (const key of ['verifiedEmailComments', 'requireVerifiedEmail', 'captureLeads']) if (typeof v[key] !== 'boolean') throw invalid(`${key} must be a boolean`);
  if (!Array.isArray(v.grants) || v.grants.length > 100) throw invalid('At most 100 email grants are allowed');
  const grants = v.grants.map((g: unknown) => {
    if (!g || typeof g !== 'object') throw invalid('Invalid email grant');
    const grant = g as Record<string, unknown>;
    if (typeof grant.email !== 'string' || grant.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(grant.email) || !role(grant.role)) throw invalid('Invalid email or role');
    return { email: grant.email.toLowerCase(), role: grant.role };
  });
  if (new Set(grants.map(g => g.email)).size !== grants.length) throw invalid('Each email may have only one grant');
  return { linkRole: v.linkRole as AccessRole | null, verifiedEmailComments: v.verifiedEmailComments as boolean, requireVerifiedEmail: v.requireVerifiedEmail as boolean, captureLeads: v.captureLeads as boolean, grants };
}
/**
 * Add or replace one named grant without changing how other readers get in.
 * A live link already has viewer access before the first settings write. A private
 * artifact stays restricted, and explicit settings always take precedence.
 */
export function withEmailGrant(input: {
  settings: AccessSettings | null;
  email: string;
  role: AccessRole;
}): AccessSettings {
  // A role describes a valid link. Only sharing can mint one, so a grant
  // must not freeze today's absence of a link into a permanent restriction.
  const settings = input.settings ? readAccess(input.settings) : DEFAULT_ACCESS;
  const email = input.email.trim().toLowerCase();
  const grants = settings.grants.filter((grant) => grant.email !== email);
  return normaliseAccess({ ...settings, grants: [...grants, { email, role: input.role }] });
}

/** The level a role holds. `commenter` and `viewer` both hold `view`; commenting is a permission, not a level. */
export const levelOfRole = (r: AccessRole): Level => (r === 'editor' ? 'admin' : r === 'contributor' ? 'interact' : 'view');

/**
 * Fail closed on read: a stored role this build does not know (a document written by a newer build, then
 * read after a rollback) counts as the least privilege, `viewer`. Writes still refuse it (`normaliseAccess`).
 */
const rankOf = (r: unknown): number => {
  const rank = ACCESS_ROLES.indexOf(r as AccessRole) + 1;
  return rank > 0 ? rank : 1;
};

/** What a stored settings document means on read: unknown roles become `viewer`, nothing else changes. */
export function readAccess(settings: AccessSettings): AccessSettings {
  const known = (r: unknown): AccessRole => (role(r) ? r : 'viewer');
  return {
    ...settings,
    linkRole: settings.linkRole === null ? null : known(settings.linkRole),
    grants: settings.grants.map((g) => ({ email: g.email, role: known(g.role) })),
  };
}

export interface AccessLevelInput { owner: string; validLink: boolean; identity: AccessIdentity; settings: AccessSettings }
/** `level` is null when the visitor may not view at all. `comment` is the orthogonal permission. */
export interface AccessDecision { level: Level | null; comment: boolean }

/**
 * ADR 0006: the one place that turns stored `AccessSettings` into a capability level plus the `comment`
 * permission. Pure.
 *
 *  - the owner is `owner`, decided by `owner` alone, never by settings;
 *  - everyone else needs the artifact's live share link (`validLink`), as before;
 *  - `requireVerifiedEmail` denies everything to a visitor without a verified email;
 *  - the link role is a cap and identity lowers it: an anonymous or unverified visitor holds at most `view`
 *    and never comments, whatever the link is set to;
 *  - a verified visitor holds the highest of the link role and the grant naming their email, never a sum;
 *  - commenter, contributor and editor carry `comment`; a plain viewer only when `verifiedEmailComments`.
 */
export function levelFor(input: AccessLevelInput): AccessDecision {
  if (input.identity.id !== undefined && input.identity.id === input.owner) return { level: 'owner', comment: true };
  const denied: AccessDecision = { level: null, comment: false };
  if (!input.validLink) return denied;
  const email = input.identity.verifiedEmail?.toLowerCase();
  if (input.settings.requireVerifiedEmail && !email) return denied;
  const grant = email ? input.settings.grants.find((g) => g.email === email)?.role : undefined;
  const link = input.settings.linkRole;
  const rank = Math.max(link ? rankOf(link) : 0, grant ? rankOf(grant) : 0);
  if (rank === 0) return denied;
  // Identity ceiling (section 3): without a verified email the most anyone holds is plain `view`.
  if (!email) return { level: 'view', comment: false };
  const held = ACCESS_ROLES[rank - 1] as AccessRole;
  return { level: levelOfRole(held), comment: rank >= 2 || input.settings.verifiedEmailComments };
}

/** The four booleans collaboration callers have always used, now derived from `levelFor` so the two cannot disagree. */
export function accessFor(input: AccessLevelInput): AccessCapabilities {
  const { level, comment } = levelFor(input);
  const view = level !== null;
  return { view, comment: view && comment, edit: level === 'admin' || level === 'owner', manage: level === 'owner' };
}
