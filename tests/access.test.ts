import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessFor, normaliseAccess, DEFAULT_ACCESS, withEmailGrant } from '../src/domain/access.ts';
const base = { owner: 'sean', validLink: true, settings: DEFAULT_ACCESS };
test('links default to view only; owner alone manages access', () => {
  assert.deepEqual(accessFor({ ...base, identity: {} }), { view: true, comment: false, edit: false, manage: false });
  assert.equal(accessFor({ ...base, validLink: false, identity: { id: 'sean' } }).manage, true);
});
test('verified comments elevate a reader but never allow edits', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, verifiedEmailComments: true });
  assert.equal(accessFor({ ...base, settings, identity: {} }).comment, false);
  const caps = accessFor({ ...base, settings, identity: { verifiedEmail: 'friend@example.com' } });
  assert.equal(caps.comment, true); assert.equal(caps.edit, false);
});
test('editor links require verified identity and revoked links grant nothing', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, linkRole: 'editor' });
  assert.equal(accessFor({ ...base, settings, identity: {} }).edit, false);
  assert.equal(accessFor({ ...base, settings, identity: { verifiedEmail: 'a@b.com' } }).edit, true);
  assert.equal(accessFor({ ...base, settings, validLink: false, identity: { verifiedEmail: 'a@b.com' } }).view, false);
});
test('named grants require verified email; gated viewing cannot be bypassed', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, linkRole: null, grants: [{ email: 'Friend@Example.com', role: 'commenter' }] });
  assert.equal(accessFor({ ...base, settings, identity: {} }).view, false);
  assert.equal(accessFor({ ...base, settings, identity: { verifiedEmail: 'friend@example.com' } }).comment, true);
  assert.equal(accessFor({ ...base, settings: { ...DEFAULT_ACCESS, requireVerifiedEmail: true }, identity: {} }).view, false);
  assert.throws(() => normaliseAccess({ ...DEFAULT_ACCESS, linkRole: 'owner' }));
});

test('replacing a grant keeps other grants and explicit link restrictions intact', () => {
  const other = { email: 'other@example.test', role: 'viewer' } as const;
  const settings = normaliseAccess({
    ...DEFAULT_ACCESS, linkRole: null, captureLeads: true,
    grants: [other, { email: 'reader@example.test', role: 'viewer' }],
  });
  const updated = withEmailGrant({ settings, hasShareLink: true, email: ' Reader@example.test ', role: 'commenter' });
  assert.deepEqual(updated, { ...settings, grants: [other, { email: 'reader@example.test', role: 'commenter' }] });
  assert.equal(settings.grants[1]?.role, 'viewer');
});
