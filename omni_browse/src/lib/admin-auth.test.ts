import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { adminGate, checkAdminKey, safeEqual, suppliedAdminKey } from './admin-auth.ts';
import { resetLimiter } from './rate-limit.ts';

beforeEach(() => resetLimiter());

const req = (headers: Record<string, string> = {}, url = 'http://localhost:3000/api/leads') =>
  new Request(url, { method: 'GET', headers: { host: 'localhost:3000', ...headers } });

const route = { name: 'admin-test', perMinute: 100 };
const deps = (extra: Record<string, unknown> = {}) => ({ now: () => 1_000_000, env: {}, adminKey: 'correct-horse', ...extra });

test('safeEqual: equal strings match, different content or length do not, and nothing throws', () => {
  assert.equal(safeEqual('correct-horse', 'correct-horse'), true);
  assert.equal(safeEqual('correct-horse', 'correct-horsf'), false);
  assert.equal(safeEqual('a', 'abc'), false); // timingSafeEqual alone throws on unequal lengths; hashing first avoids it
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('', 'x'), false);
});

test('the key is read from X-Admin-Key or a Bearer token, and never from the query string', () => {
  assert.equal(suppliedAdminKey(req({ 'x-admin-key': ' k1 ' })), 'k1');
  assert.equal(suppliedAdminKey(req({ authorization: 'Bearer k2' })), 'k2');
  assert.equal(suppliedAdminKey(req({ authorization: 'Basic abc' })), '');
  assert.equal(suppliedAdminKey(req({}, 'http://localhost:3000/api/leads?key=k3')), '');
});

test('the correct key in the header is accepted', () => {
  assert.equal(adminGate(req({ 'x-admin-key': 'correct-horse' }), route, deps()), null);
  assert.equal(adminGate(req({ authorization: 'Bearer correct-horse' }), route, deps()), null);
});

test('a wrong or missing key is 401, and a key in the URL does not count', async () => {
  assert.equal(adminGate(req({ 'x-admin-key': 'nope' }), route, deps())?.status, 401);
  assert.equal(adminGate(req(), route, deps())?.status, 401);
  assert.equal(adminGate(req({}, 'http://localhost:3000/api/leads?key=correct-horse'), route, deps())?.status, 401);
});

test('the admin view is closed (404) when no ADMIN_KEY is configured, even for a matching empty key', () => {
  assert.equal(adminGate(req({ 'x-admin-key': '' }), route, deps({ adminKey: undefined }))?.status, 404);
  assert.equal(checkAdminKey(req(), deps({ adminKey: '' }))?.status, 404);
});

test('the route rate limit runs BEFORE the key check: a throttled caller gets 429 even with the right key', () => {
  const tight = { name: 'admin-tight', perMinute: 2 };
  const ok = { 'x-admin-key': 'correct-horse' };
  assert.equal(adminGate(req(ok), tight, deps()), null);
  assert.equal(adminGate(req(ok), tight, deps()), null);
  const blocked = adminGate(req(ok), tight, deps());
  assert.equal(blocked?.status, 429);
  assert.ok(Number(blocked?.headers.get('retry-after')) >= 1);
});

test('guessing is bounded: after 10 wrong keys a minute the next is 429, not 401', () => {
  const wrong = { 'x-admin-key': 'guess' };
  for (let i = 0; i < 10; i++) assert.equal(adminGate(req(wrong), route, deps())?.status, 401, `guess ${i + 1}`);
  assert.equal(adminGate(req(wrong), route, deps())?.status, 429);
});

test('a real admin never spends from the failure bucket', () => {
  const ok = { 'x-admin-key': 'correct-horse' };
  for (let i = 0; i < 30; i++) assert.equal(adminGate(req(ok), route, deps()), null);
  assert.equal(adminGate(req({ 'x-admin-key': 'typo' }), route, deps())?.status, 401);
});

test('checkAdminKey alone (a route that already ran its own guard) accepts and rejects the same way', () => {
  assert.equal(checkAdminKey(req({ 'x-admin-key': 'correct-horse' }), deps()), null);
  assert.equal(checkAdminKey(req({ 'x-admin-key': 'bad' }), deps())?.status, 401);
});
