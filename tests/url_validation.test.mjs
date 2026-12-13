import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSupabaseHeaders,
  CUSTOM_SLUG_RE,
  hasDangerousExtension,
  isAllowedOrigin,
  isHighAbuseTld,
  isNestedShortener,
  isRawIpHostname,
  isReservedSlug,
  timingSafeEqual,
  validateTargetUrl,
} from '../netlify/lib/shared.ts';
import {
  cleanupExpiredRecords,
  createMemoryAdminFailureStore,
  isAdminIpLockedOut,
  recordAdminFailureAndCheckLockout,
  verifyTurnstileToken,
} from '../netlify/lib/botdefense.ts';
import { checkGoogleSafeBrowsing } from '../netlify/lib/safebrowsing.ts';
import {
  escapeHtml,
  renderRedirectPreviewPage,
  safeJsonStringForScript,
} from '../netlify/edge-functions/redirect.ts';

test('accepts valid public http and https URLs', () => {
  assert.equal(validateTargetUrl('https://shadowthakur.in/spaces/design.html').ok, true);
  assert.equal(validateTargetUrl('http://example.com/docs/apk-guide?v=1').ok, true);
});

test('rejects unsafe schemes, credentials, localhost, and self domains', () => {
  assert.equal(validateTargetUrl('javascript:alert(1)').ok, false);
  assert.equal(validateTargetUrl('data:text/html,hi').ok, false);
  assert.equal(validateTargetUrl('https://user:pass@example.com').ok, false);
  assert.equal(validateTargetUrl('http://localhost:8080/test').ok, false);
  assert.equal(validateTargetUrl('https://go.shadowthakur.in/abc').ok, false);
  assert.equal(validateTargetUrl('https://link.shadowthakur.in/abc').ok, false);
  assert.equal(validateTargetUrl('https://qr.shadowthakur.in/abc').ok, false);
  assert.equal(validateTargetUrl('https://shadow-qr.netlify.app/abc').ok, false);
});

test('blocks nested URL shortener domains', () => {
  const shorteners = [
    'https://bit.ly/3xAbCdE',
    'https://tinyurl.com/yck9z',
    'https://t.co/xyz123',
    'https://goo.gl/maps/test',
    'https://ow.ly/12345',
    'https://is.gd/abc123',
    'https://buff.ly/3abc',
    'https://cutt.ly/sample',
    'https://rebrand.ly/demo',
    'https://rb.gy/demo',
    'https://shorturl.at/demo',
    'https://tiny.cc/demo',
    'https://www.bit.ly/sub',
  ];
  for (const url of shorteners) {
    assert.equal(validateTargetUrl(url).ok, false, `Expected nested shortener to be blocked: ${url}`);
  }
  assert.equal(isNestedShortener('bit.ly'), true);
  assert.equal(isNestedShortener('example.com'), false);
});

test('blocks direct raw IPv4, IPv6, and obfuscated numeric IP hostnames', () => {
  const rawIpUrls = [
    'http://1.2.3.4/login',
    'https://8.8.8.8/dns',
    'http://127.0.0.1/admin',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[2001:db8::1]/test',
    'http://[::1]/',
    'http://2130706433/',
    'http://0x7f000001/',
  ];
  for (const url of rawIpUrls) {
    assert.equal(validateTargetUrl(url).ok, false, `Expected raw IP URL to be blocked: ${url}`);
  }
  assert.equal(isRawIpHostname('1.2.3.4'), true);
  assert.equal(isRawIpHostname('[2001:db8::1]'), true);
  assert.equal(isRawIpHostname('example.com'), false);
});

test('blocks dangerous executable and disk image file extensions', () => {
  const dangerous = [
    'https://example.com/files/setup.exe',
    'https://example.com/files/app-release.APK',
    'https://example.com/files/saver.scr',
    'https://example.com/files/run.bat',
    'https://example.com/files/run.cmd',
    'https://example.com/files/install.msi',
    'https://example.com/files/script.vbs',
    'https://example.com/files/script.ps1',
    'https://example.com/files/image.dmg',
    'https://example.com/files/boot.iso',
  ];
  for (const url of dangerous) {
    assert.equal(validateTargetUrl(url).ok, false, `Expected dangerous extension to be blocked: ${url}`);
  }
  assert.equal(hasDangerousExtension('/files/app.exe/'), true);
  assert.equal(hasDangerousExtension('/articles/about-apk-files'), false);
});

test('blocks high-abuse free TLDs for public links while allowing Admin override', () => {
  for (const tld of ['.tk', '.ml', '.ga', '.cf', '.gq']) {
    const url = `https://example${tld}/promo`;
    assert.equal(validateTargetUrl(url, undefined, { isAdmin: false }).ok, false, `Expected public ${tld} to be blocked`);
    assert.equal(validateTargetUrl(url, undefined, { isAdmin: true }).ok, true, `Expected admin ${tld} to be allowed`);
    assert.equal(isHighAbuseTld(`example${tld}`), true);
  }
});

test('Google Safe Browsing helper skips when unconfigured, rejects flagged URLs, and fails open on timeout/error', async () => {
  assert.deepEqual(await checkGoogleSafeBrowsing('https://example.com', undefined), { safe: true });

  const flaggedFetch = async () => new Response(JSON.stringify({ matches: [{ threatType: 'SOCIAL_ENGINEERING' }] }), { status: 200 });
  assert.deepEqual(await checkGoogleSafeBrowsing('https://phish.example', 'test-key', flaggedFetch), { safe: false });

  const cleanFetch = async () => new Response(JSON.stringify({}), { status: 200 });
  assert.deepEqual(await checkGoogleSafeBrowsing('https://example.com', 'test-key', cleanFetch), { safe: true });

  const errorFetch = async () => {
    throw new Error('Network timeout');
  };
  assert.deepEqual(await checkGoogleSafeBrowsing('https://example.com', 'test-key', errorFetch), { safe: true });
});

test('redirect preview sets noindex/no-referrer headers, includes safety notice & slug abuse link, and escapes XSS payloads safely', async () => {
  const xssTarget = 'https://example.com/?q=</script><img src=x onerror=alert(1)>&a="\'';
  const res = renderRedirectPreviewPage(xssTarget, 'example.com', 'k9P2mX');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');

  const html = await res.text();
  assert.equal(html.includes('Review destination URL before continuing...'), true);
  assert.equal(
    html.includes('Destination links are user-generated. Always verify the domain before entering sensitive information.'),
    true,
  );
  assert.equal(
    html.includes('mailto:shivamsinghsingh977@gmail.com?subject=ShadowLink%20Abuse%20Report%20(%2Fk9P2mX)'),
    true,
  );
  assert.equal(html.match(/<\/script>/g)?.length, 1);
  assert.equal(escapeHtml('<script>"\'&'), '&lt;script&gt;&quot;&#39;&amp;');
  assert.equal(safeJsonStringForScript('</script>').includes('\\u003c/script\\u003e'), true);
});

test('slug and timingSafeEqual helpers enforce expected constraints', () => {
  assert.equal(CUSTOM_SLUG_RE.test('launch-2026_v2'), true);
  assert.equal(CUSTOM_SLUG_RE.test('a'), false);
  assert.equal(isReservedSlug('llms.txt'), true);
  assert.equal(timingSafeEqual('pin-123', 'pin-123'), true);
  assert.equal(timingSafeEqual('pin-123', 'pin-124'), false);
});

test('Origin guard allows same-host production/dev origins and rejects cross-origin requests', () => {
  assert.equal(isAllowedOrigin('https://link.shadowthakur.in', 'link.shadowthakur.in'), true);
  assert.equal(isAllowedOrigin('https://shadow-qr.netlify.app', 'shadow-qr.netlify.app'), true);
  assert.equal(isAllowedOrigin('http://localhost:8888', 'localhost:8888'), true);
  assert.equal(isAllowedOrigin(null, 'link.shadowthakur.in'), true);

  assert.equal(isAllowedOrigin('https://evil.example', 'link.shadowthakur.in'), false);
  assert.equal(isAllowedOrigin('https://link.shadowthakur.in.evil.com', 'link.shadowthakur.in'), false);
  assert.equal(isAllowedOrigin('http://localhost:3000', 'localhost:8888'), false);
  assert.equal(isAllowedOrigin('not-a-url', 'link.shadowthakur.in'), false);
});

test('Turnstile verification skips when unconfigured, rejects missing/failed tokens, and accepts valid tokens', async () => {
  assert.deepEqual(await verifyTurnstileToken('', '1.1.1.1', undefined), { ok: true });

  const missingRes = await verifyTurnstileToken('', '1.1.1.1', 'secret-key');
  assert.equal(missingRes.ok, false);

  const okFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
  assert.deepEqual(await verifyTurnstileToken('valid-token', '1.1.1.1', 'secret-key', okFetch), { ok: true });

  const failFetch = async () => new Response(JSON.stringify({ success: false }), { status: 200 });
  assert.equal((await verifyTurnstileToken('bad-token', '1.1.1.1', 'secret-key', failFetch)).ok, false);

  const errFetch = async () => {
    throw new Error('Timeout');
  };
  assert.equal((await verifyTurnstileToken('tok', '1.1.1.1', 'secret-key', errFetch)).ok, false);
});

test('Admin PIN brute-force lockout triggers after 5 consecutive failures and clears on reset', async () => {
  const store = createMemoryAdminFailureStore();
  const key = 'admin_fail:203.0.113.10';
  await store.clearFailures(key);

  for (let i = 1; i <= 4; i++) {
    const out = await recordAdminFailureAndCheckLockout(key, store);
    assert.equal(out.count, i);
    assert.equal(out.lockedOut, false);
  }
  assert.equal(await isAdminIpLockedOut(key, store), false);

  const fifth = await recordAdminFailureAndCheckLockout(key, store);
  assert.equal(fifth.count, 5);
  assert.equal(fifth.lockedOut, true);
  assert.equal(await isAdminIpLockedOut(key, store), true);

  await store.clearFailures(key);
  assert.equal(await isAdminIpLockedOut(key, store), false);
});

test('Probabilistic cleanup removes expired public short_links and stale rate_limits rows', async () => {
  const deletedUrls = [];
  const mockFetch = async (url, init) => {
    deletedUrls.push({ url: String(url), method: init?.method });
    return new Response(null, { status: 204 });
  };

  await cleanupExpiredRecords('https://example.supabase.co', 'svc-key', mockFetch);
  assert.equal(deletedUrls.length, 2);
  assert.equal(deletedUrls[0].method, 'DELETE');
  assert.equal(deletedUrls[0].url.includes('/rest/v1/short_links?is_permanent=eq.false&expires_at=lt.'), true);
  assert.equal(deletedUrls[1].method, 'DELETE');
  assert.equal(deletedUrls[1].url.includes('/rest/v1/rate_limits?created_at=lt.'), true);
});

test('buildSupabaseHeaders sends apikey always and omits Bearer Authorization for sb_secret_ keys', () => {
  const secretHeaders = buildSupabaseHeaders('sb_secret_abc123', {
    'Content-Type': 'application/json',
  });
  assert.equal(secretHeaders.apikey, 'sb_secret_abc123');
  assert.equal('Authorization' in secretHeaders, false);
  assert.equal(secretHeaders['Content-Type'], 'application/json');

  const jwtHeaders = buildSupabaseHeaders('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test.sig', {
    Prefer: 'return=minimal',
  });
  assert.equal(jwtHeaders.apikey, 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test.sig');
  assert.equal(jwtHeaders.Authorization, 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test.sig');
  assert.equal(jwtHeaders.Prefer, 'return=minimal');
});
