import type { Context } from "https://edge.netlify.com";
import { CUSTOM_SLUG_RE, isReservedSlug } from "./_shared.ts";

interface ShortLinkRow {
  slug: string;
  target_url: string;
  expires_at: string | null;
  clicks: number | null;
}

const STATIC_EXT_RE = /\.(?:html|css|js|mjs|map|json|svg|png|jpe?g|webp|ico|txt|xml|woff2?)$/i;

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
  <meta name="robots" content="noindex" />
  <title>${title} - ShadowQR</title>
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
    <a class="wordmark" href="/">ShadowQR</a>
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
      "X-Robots-Tag": "noindex",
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
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ link_slug: slug }),
    });
    if (rpcRes.ok) return;

    await fetch(
      `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`,
      {
        method: "PATCH",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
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
    const lookupRes = await fetch(
      `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=slug,target_url,expires_at,clicks&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      },
    );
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

  try {
    const target = new URL(row.target_url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return renderExpiredOrMissingPage(404, false);
    }
  } catch {
    return renderExpiredOrMissingPage(404, false);
  }

  context.waitUntil(
    incrementClicks(supabaseUrl, serviceKey, row.slug, row.clicks ?? 0),
  );

  return new Response(null, {
    status: 302,
    headers: {
      Location: row.target_url,
      "Cache-Control": "no-store",
    },
  });
}
