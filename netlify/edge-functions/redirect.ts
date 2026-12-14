import type { Context } from "https://edge.netlify.com";
import { buildSupabaseHeaders, CUSTOM_SLUG_RE, isReservedSlug } from "../lib/shared.ts";

interface ShortLinkRow {
  slug: string;
  target_url: string;
  expires_at: string | null;
  clicks: number | null;
  is_permanent?: boolean | null;
}

const STATIC_EXT_RE = /\.(?:html|css|js|mjs|map|json|svg|png|jpe?g|webp|ico|txt|xml|woff2?)$/i;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeJsonStringForScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderExpiredOrMissingPage(status: 404 | 410, isExpired: boolean): Response {
  const title = isExpired ? "Link expired" : "Link not found";
  const bodyCopy = isExpired
    ? "This short link has passed its scheduled expiry window and is no longer active."
    : "This short link does not exist or may have already expired.";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${title} - ShadowLink</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #FAF8F5;
      --surface: #FFFFFF;
      --border: #D6CEC2;
      --ink: #1A1A18;
      --muted: #6B645C;
      --copper: #9A5B34;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--paper);
      color: var(--ink);
      font-family: "Avenir Next", "Segoe UI", system-ui, -apple-system, sans-serif;
      line-height: 1.5;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px;
    }
    .wordmark {
      display: inline-block;
      margin-bottom: 20px;
      font-size: 0.9rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--ink);
      text-decoration: none;
    }
    .status {
      margin: 0 0 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.75rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--copper);
    }
    h1 {
      margin: 0 0 10px;
      font-family: Georgia, "Times New Roman", serif;
      font-weight: 400;
      font-size: 1.75rem;
      line-height: 1.15;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0 0 24px;
      color: var(--muted);
      font-size: 0.95rem;
    }
    .cta {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      padding: 0 18px;
      border-radius: 8px;
      background: var(--ink);
      color: var(--paper);
      font-size: 0.92rem;
      font-weight: 500;
      text-decoration: none;
      transition: background-color 160ms ease-out, transform 120ms ease-out;
    }
    .cta:hover { background: var(--copper); }
    .cta:active { transform: scale(0.98); }
  </style>
</head>
<body>
  <main class="card">
    <a class="wordmark" href="/">ShadowLink</a>
    <p class="status">${status} - ${isExpired ? "Expired" : "Unavailable"}</p>
    <h1>${title}</h1>
    <p>${bodyCopy}</p>
    <a class="cta" href="/">Create a new short link</a>
  </main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function renderRedirectPreviewPage(
  targetUrl: string,
  hostname: string,
  slug = "",
): Response {
  const safeTargetAttr = escapeHtml(targetUrl);
  const safeHostHtml = escapeHtml(hostname);
  const safeTargetJs = safeJsonStringForScript(targetUrl);
  const abuseHref = slug
    ? `mailto:shivamsinghsingh977@gmail.com?subject=ShadowLink%20Abuse%20Report%20(${encodeURIComponent(`/${slug}`)})`
    : "mailto:shivamsinghsingh977@gmail.com?subject=ShadowLink%20Abuse%20Report";
  const safeAbuseHref = escapeHtml(abuseHref);
  const nonce = crypto.randomUUID().replace(/-/g, "");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="no-referrer" />
  <meta name="theme-color" content="#FAF8F5" />
  <title>Redirecting to ${safeHostHtml} - ShadowLink</title>
  <style>
    :root {
      color-scheme: light;
      --canvas: #FAF8F5;
      --surface: #FFFFFF;
      --surface-subtle: #F4EFE8;
      --border: #D6CEC2;
      --ink: #1A1A18;
      --muted: #6B645C;
      --copper: #9A5B34;
      --champagne: #C6A66B;
      --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      background: var(--canvas);
      color: var(--ink);
      font-family: "Avenir Next", "Segoe UI", system-ui, -apple-system, sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      border-bottom: 1px solid var(--border);
      background: var(--canvas);
    }
    .topbar-inner {
      max-width: 680px;
      margin: 0 auto;
      min-height: 60px;
      padding: 0 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--ink);
      text-decoration: none;
      font-weight: 600;
      font-size: 0.96rem;
      min-height: 44px;
    }
    .badge-safety {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.72rem;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--copper);
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 9px;
    }
    .workspace {
      flex: 1 0 auto;
      width: 100%;
      max-width: 680px;
      margin: 0 auto;
      padding: clamp(20px, 4vw, 36px) 20px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .ad-slot-wrap {
      width: 100%;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 14px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ad-slot-wrap:has(.ad-slot-inner:empty) {
      display: none;
    }
    .ad-label {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.68rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .ad-slot-inner {
      width: 100%;
      min-height: 100px;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    @media (max-width: 640px) {
      .ad-slot-inner { min-height: 90px; }
    }
    .preview-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: clamp(22px, 4vw, 34px);
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .domain-pill {
      align-self: flex-start;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface-subtle);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.78rem;
      color: var(--ink);
    }
    .domain-pill span { color: var(--copper); font-weight: 600; }
    h1 {
      margin: 0;
      font-family: Georgia, "Iowan Old Style", "Palatino Linotype", serif;
      font-weight: 400;
      font-size: clamp(1.55rem, 3.6vw, 2.05rem);
      line-height: 1.15;
      letter-spacing: -0.02em;
    }
    .dest-box {
      margin: 0;
      padding: 12px 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--canvas);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.84rem;
      color: var(--muted);
      word-break: break-all;
    }
    .progress-track {
      height: 4px;
      border-radius: 999px;
      background: var(--surface-subtle);
      overflow: hidden;
    }
    .progress-bar {
      height: 100%;
      width: 100%;
      background: var(--copper);
      transform-origin: left center;
      transform: scaleX(0);
      transition: transform 240ms var(--ease-out);
    }
    .timer-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 0.88rem;
      color: var(--muted);
    }
    .timer-value {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-variant-numeric: tabular-nums;
      font-weight: 600;
      color: var(--ink);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      margin-top: 4px;
    }
    .btn-continue {
      min-height: 48px;
      padding: 0 20px;
      border-radius: 8px;
      border: 1px solid var(--ink);
      background: var(--ink);
      color: var(--canvas);
      font-family: inherit;
      font-size: 0.94rem;
      font-weight: 500;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      cursor: pointer;
      transition: background-color 160ms var(--ease-out), border-color 160ms var(--ease-out), opacity 160ms var(--ease-out), transform 120ms var(--ease-out);
    }
    .btn-continue[aria-disabled="true"] {
      opacity: 0.52;
      pointer-events: none;
      cursor: wait;
    }
    .btn-continue:hover {
      background: var(--copper);
      border-color: var(--copper);
    }
    .btn-continue:active { transform: scale(0.98); }
    .btn-fallback {
      min-height: 44px;
      padding: 0 12px;
      font-size: 0.86rem;
      color: var(--muted);
      text-decoration: underline;
      text-underline-offset: 3px;
      display: inline-flex;
      align-items: center;
    }
    .btn-fallback:hover { color: var(--copper); }
    .safety-notice {
      margin: 4px 0 0;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 0.82rem;
      color: var(--muted);
      line-height: 1.45;
    }
    .site-footer {
      border-top: 1px solid var(--border);
      padding: 16px 20px;
      text-align: center;
      font-size: 0.82rem;
      color: var(--muted);
    }
    .site-footer a {
      color: var(--muted);
      text-decoration: none;
    }
    .site-footer a:hover { color: var(--copper); }
    @media (prefers-reduced-motion: reduce) {
      .progress-bar, .btn-continue { transition-duration: 0.01ms !important; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
          <rect x="4" y="4" width="4" height="4" fill="#FAF8F5" />
          <rect x="14" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
          <rect x="16" y="4" width="4" height="4" fill="#FAF8F5" />
          <rect x="2" y="14" width="8" height="8" rx="1.5" fill="currentColor" />
          <rect x="4" y="16" width="4" height="4" fill="#FAF8F5" />
          <rect x="14" y="14" width="3.5" height="3.5" fill="#9A5B34" />
          <rect x="18.5" y="18.5" width="3.5" height="3.5" fill="currentColor" />
        </svg>
        <span>ShadowLink</span>
      </a>
      <span class="badge-safety">Safety Preview</span>
    </div>
  </header>

  <main class="workspace">
    <aside class="ad-slot-wrap" aria-label="Advertisement">
      <span class="ad-label">Advertisement</span>
      <div class="ad-slot-inner" id="ad-redirect-top"></div>
    </aside>

    <section class="preview-card" aria-labelledby="preview-title">
      <div class="domain-pill">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        Redirecting to: <span>${safeHostHtml}</span>
      </div>

      <h1 id="preview-title">Preparing your destination</h1>
      <p class="dest-box" id="dest-url">${safeTargetAttr}</p>

      <div class="progress-track" aria-hidden="true">
        <div class="progress-bar" id="progress-bar"></div>
      </div>

      <div class="timer-row">
        <span id="status-copy">Review destination URL before continuing...</span>
        <span class="timer-value" id="countdown-readout" aria-live="polite">5s</span>
      </div>

      <div class="actions">
        <a
          id="continue-btn"
          class="btn-continue"
          href="${safeTargetAttr}"
          rel="noopener noreferrer nofollow"
          aria-disabled="true"
        >Wait 5s...</a>
      </div>

      <p class="safety-notice">Destination links are user-generated. Always verify the domain before entering sensitive information.</p>
    </section>

    <aside class="ad-slot-wrap" aria-label="Advertisement">
      <span class="ad-label">Advertisement</span>
      <div class="ad-slot-inner" id="ad-redirect-bottom"></div>
    </aside>
  </main>

  <footer class="site-footer">
    <a href="/">Create an expiring link</a> · <a href="${safeAbuseHref}">Report Abuse</a>
  </footer>

  <script nonce="${nonce}">
    (function () {
      var TARGET_URL = ${safeTargetJs};
      var TOTAL = 5;
      var remaining = TOTAL;
      var readout = document.getElementById("countdown-readout");
      var statusCopy = document.getElementById("status-copy");
      var progressBar = document.getElementById("progress-bar");
      var btn = document.getElementById("continue-btn");

      function updateUi() {
        if (readout) readout.textContent = remaining + "s";
        if (progressBar) {
          var ratio = (TOTAL - remaining) / TOTAL;
          progressBar.style.transform = "scaleX(" + ratio + ")";
        }
        if (remaining > 0) {
          if (btn) btn.textContent = "Wait " + remaining + "s...";
          return;
        }
        if (statusCopy) statusCopy.textContent = "Ready. Click Continue if not forwarded automatically.";
        if (btn) {
          btn.setAttribute("aria-disabled", "false");
          btn.textContent = "Continue to Destination \u2192";
        }
      }

      updateUi();
      var timer = window.setInterval(function () {
        remaining -= 1;
        if (remaining <= 0) {
          remaining = 0;
          window.clearInterval(timer);
          updateUi();
          window.setTimeout(function () {
            window.location.replace(TARGET_URL);
          }, 350);
          return;
        }
        updateUi();
      }, 1000);
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'self'; script-src 'self' 'nonce-${nonce}' https://pagead2.googlesyndication.com https://adservice.google.com https://tpc.googlesyndication.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://adservice.google.com; connect-src 'self' https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://adservice.google.com; frame-src https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://pagead2.googlesyndication.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
    },
  });
}

async function incrementClicks(
  supabaseUrl: string,
  serviceKey: string,
  slug: string,
  currentClicks: number,
): Promise<void> {
  try {
    const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/increment_short_link_clicks`, {
      method: "POST",
      headers: buildSupabaseHeaders(serviceKey, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ link_slug: slug }),
    });
    if (rpcRes.ok) return;

    await fetch(
      `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`,
      {
        method: "PATCH",
        headers: buildSupabaseHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        }),
        body: JSON.stringify({ clicks: currentClicks + 1 }),
      },
    );
  } catch {
    // Non-blocking telemetry update
  }
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return context.next();
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (
    path === "/" ||
    path === "/index.html" ||
    path === "/admin" ||
    path === "/admin/" ||
    path.startsWith("/api/") ||
    path.startsWith("/.netlify/") ||
    STATIC_EXT_RE.test(path)
  ) {
    return context.next();
  }

  const segments = path.split("/").filter(Boolean);
  if (segments.length !== 1) {
    return renderExpiredOrMissingPage(404, false);
  }

  const slug = decodeURIComponent(segments[0]);
  if (isReservedSlug(slug) || !CUSTOM_SLUG_RE.test(slug)) {
    return renderExpiredOrMissingPage(404, false);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return context.next();
  }

  let rows: ShortLinkRow[] = [];
  try {
    let lookupRes = await fetch(
      `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=slug,target_url,expires_at,clicks,is_permanent&limit=1`,
      {
        headers: buildSupabaseHeaders(serviceKey),
      },
    );
    if (!lookupRes.ok && lookupRes.status === 400) {
      lookupRes = await fetch(
        `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=slug,target_url,expires_at,clicks&limit=1`,
        {
          headers: buildSupabaseHeaders(serviceKey),
        },
      );
    }
    if (!lookupRes.ok) {
      return renderExpiredOrMissingPage(404, false);
    }
    rows = (await lookupRes.json()) as ShortLinkRow[];
  } catch {
    return renderExpiredOrMissingPage(404, false);
  }

  const row = rows[0];
  if (!row) {
    return renderExpiredOrMissingPage(404, false);
  }

  if (row.expires_at !== null) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isNaN(expMs) || expMs <= Date.now()) {
      return renderExpiredOrMissingPage(410, true);
    }
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(row.target_url);
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return renderExpiredOrMissingPage(404, false);
    }
  } catch {
    return renderExpiredOrMissingPage(404, false);
  }

  context.waitUntil(
    incrementClicks(supabaseUrl, serviceKey, row.slug, row.clicks ?? 0),
  );

  const isPermanent =
    typeof row.is_permanent === "boolean" ? row.is_permanent : row.expires_at === null;

  if (isPermanent) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: parsedTarget.toString(),
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  return renderRedirectPreviewPage(parsedTarget.toString(), parsedTarget.hostname, row.slug);
}
