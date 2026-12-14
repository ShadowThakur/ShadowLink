import test from 'node:test';
import assert from 'node:assert/strict';

import { handleAdminRequest } from '../netlify/edge-functions/admin.ts';
import redirectHandler from '../netlify/edge-functions/redirect.ts';
import shortenHandler from '../netlify/edge-functions/shorten.ts';
import { createMemoryAdminFailureStore } from '../netlify/lib/botdefense.ts';

function makeEnv(overrides = {}) {
  const map = {
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
    ADMIN_PIN: 'shadow-9999',
    ...overrides,
  };
  return (k) => map[k];
}

test('admin endpoint validates Bearer / x-admin-pin and locks out after 5 bad attempts', async () => {
  const store = createMemoryAdminFailureStore();
  await store.clearFailures('admin_fail:198.51.100.7');

  for (let i = 1; i <= 4; i++) {
    const res = await handleAdminRequest(
      new Request('https://link.shadowthakur.in/api/admin', {
        method: 'GET',
        headers: { 'x-admin-pin': 'wrong-pin' },
      }),
      { ip: '198.51.100.7' },
      { getEnv: makeEnv(), failureStore: store },
    );
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  }

  const fifth = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'GET',
      headers: { Authorization: 'Bearer wrong-pin' },
    }),
    { ip: '198.51.100.7' },
    { getEnv: makeEnv(), failureStore: store },
  );
  assert.equal(fifth.status, 429);
  assert.equal(fifth.headers.get('Retry-After'), '3600');

  // Even the correct PIN is locked out while IP lockout is active
  const locked = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'GET',
      headers: { Authorization: 'Bearer shadow-9999' },
    }),
    { ip: '198.51.100.7' },
    { getEnv: makeEnv(), failureStore: store },
  );
  assert.equal(locked.status, 429);
});

test('admin GET computes accurate KPIs, filters, search, and pagination from Supabase', async () => {
  const store = createMemoryAdminFailureStore();
  const fixedNow = Date.parse('2026-12-14T12:00:00.000Z');
  const rows = [
    {
      id: '1',
      slug: 'perm-one',
      target_url: 'https://shadowthakur.in/resume',
      expires_at: null,
      is_permanent: true,
      clicks: 42,
      created_at: '2026-12-14T10:00:00.000Z',
    },
    {
      id: '2',
      slug: 'actv24',
      target_url: 'https://github.com/ShadowThakur/ShadowLink',
      expires_at: '2026-12-15T10:00:00.000Z',
      is_permanent: false,
      clicks: 10,
      created_at: '2026-12-14T09:00:00.000Z',
    },
    {
      id: '3',
      slug: 'old-exp',
      target_url: 'https://example.com/old',
      expires_at: '2026-12-13T10:00:00.000Z',
      is_permanent: false,
      clicks: 3,
      created_at: '2026-12-10T09:00:00.000Z',
    },
  ];

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('/rest/v1/short_links')) {
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (s.includes('/rest/v1/rate_limits')) {
      return new Response(JSON.stringify([{ ip_hash: 'h1' }, { ip_hash: 'h2' }]), { status: 200 });
    }
    if (s.includes('/rest/v1/abuse_reports')) {
      return new Response(JSON.stringify([{ slug: 'old-exp', reason: 'spam' }]), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin?filter=permanent&page=1&limit=10', {
      method: 'GET',
      headers: { Authorization: 'Bearer shadow-9999' },
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.metrics, {
    totalLinks: 3,
    activeLinks: 1,
    permanentLinks: 1,
    expiredLinks: 1,
    totalClicks: 55,
    createdLast24h: 2,
    reportedLinks: 1,
    rateLimitHitsLastHour: 2,
    adminLockoutCount: 0,
  });
  assert.equal(body.links.length, 1);
  assert.equal(body.links[0].slug, 'perm-one');
  assert.equal(body.links[0].status, 'permanent');

  // Search filter test
  const searchRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin?q=old&filter=reported', {
      method: 'GET',
      headers: { 'x-admin-pin': 'shadow-9999' },
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  const searchBody = await searchRes.json();
  assert.equal(searchBody.links.length, 1);
  assert.equal(searchBody.links[0].slug, 'old-exp');
  assert.equal(searchBody.links[0].is_reported, true);
});

test('admin moderation supports expire, make_permanent, create_permanent, and DELETE', async () => {
  const store = createMemoryAdminFailureStore();
  const fixedNow = Date.parse('2026-12-14T12:00:00.000Z');
  const calls = [];

  const mockFetch = async (url, init) => {
    const s = String(url);
    const method = init?.method ?? 'GET';
    calls.push({ url: s, method, body: init?.body ? String(init.body) : null });

    if (s.includes('/rest/v1/short_links') && method === 'PATCH') {
      const patch = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify([
          {
            slug: 'demo12',
            target_url: 'https://example.com',
            expires_at: patch.expires_at ?? null,
            is_permanent: Boolean(patch.is_permanent),
            clicks: 7,
            created_at: '2026-12-14T08:00:00.000Z',
          },
        ]),
        { status: 200 },
      );
    }

    if (s.includes('/rest/v1/short_links') && method === 'POST') {
      const insert = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify([{ ...insert, created_at: '2026-12-14T12:00:00.000Z' }]),
        { status: 201 },
      );
    }

    if (s.includes('/rest/v1/short_links') && method === 'DELETE') {
      return new Response(JSON.stringify([{ slug: 'demo12' }]), { status: 200 });
    }

    return new Response('{}', { status: 404 });
  };

  // Expire Now
  const expRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'POST',
      headers: { Authorization: 'Bearer shadow-9999', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'expire', slug: 'demo12' }),
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(expRes.status, 200);
  const expData = await expRes.json();
  assert.equal(expData.link.status, 'expired');

  // Make Permanent
  const permRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'POST',
      headers: { Authorization: 'Bearer shadow-9999', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'make_permanent', slug: 'demo12' }),
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(permRes.status, 200);
  const permData = await permRes.json();
  assert.equal(permData.link.status, 'permanent');
  assert.equal(permData.link.expires_at, null);

  // Reserved slug rejected for create_permanent
  const reservedRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'POST',
      headers: { Authorization: 'Bearer shadow-9999', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_permanent', target_url: 'https://example.com', custom_slug: 'admin' }),
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(reservedRes.status, 409);

  // Valid create_permanent
  const createRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin', {
      method: 'POST',
      headers: { Authorization: 'Bearer shadow-9999', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_permanent', target_url: 'https://shadowthakur.in/', custom_slug: 'portfolio' }),
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(createRes.status, 201);
  const createData = await createRes.json();
  assert.equal(createData.link.short_url, 'https://link.shadowthakur.in/portfolio');
  assert.equal(createData.link.is_permanent, true);

  // Delete
  const delRes = await handleAdminRequest(
    new Request('https://link.shadowthakur.in/api/admin?slug=demo12', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer shadow-9999' },
    }),
    { ip: '203.0.113.5' },
    { getEnv: makeEnv(), fetchImpl: mockFetch, failureStore: store, now: () => fixedNow },
  );
  assert.equal(delRes.status, 200);
});

test('redirect edge function delegates /admin and /admin/ to context.next() and exports shorten/redirect intact', async () => {
  assert.equal(typeof shortenHandler, 'function');
  let nextCalled = 0;
  const ctx = {
    next: async () => {
      nextCalled += 1;
      return new Response('admin-static', { status: 200 });
    },
  };
  const r1 = await redirectHandler(new Request('https://link.shadowthakur.in/admin'), ctx);
  const r2 = await redirectHandler(new Request('https://link.shadowthakur.in/admin/'), ctx);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(nextCalled, 2);
});
