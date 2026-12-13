import type { Context } from "https://edge.netlify.com";
import {
  CUSTOM_SLUG_RE,
  isReservedSlug,
  timingSafeEqual,
  validateTargetUrl,
} from "./_shared.ts";
import { checkGoogleSafeBrowsing } from "./_safebrowsing.ts";

const PUBLIC_EXPIRY_HOURS: Record<string, number> = {
  "4h": 4,
  "6h": 6,
  "12h": 12,
  "24h": 24,
};

const SLUG_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

// Per-isolate sliding-window fallback when optional rate_limits table is absent.
const memoryHits = new Map<string, number[]>();

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function generateSlug(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  }
  return out;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function checkMemoryRateLimit(ipHash: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const recent = (memoryHits.get(ipHash) ?? []).filter((t) => t > cutoff);
  if (recent.length >= RATE_LIMIT_MAX) {
    memoryHits.set(ipHash, recent);
    return { allowed: false, remaining: 0 };
  }
  recent.push(now);
  memoryHits.set(ipHash, recent);
  return { allowed: true, remaining: RATE_LIMIT_MAX - recent.length };
}

async function checkRateLimit(
  ip: string,
  supabaseUrl: string,
  serviceKey: string,
): Promise<{ allowed: boolean; remaining: number }> {
  const ipHash = await sha256Hex(ip);
  const cutoffIso = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString();

  try {
    const countRes = await fetch(
      `${supabaseUrl}/rest/v1/rate_limits?ip_hash=eq.${ipHash}&created_at=gte.${encodeURIComponent(cutoffIso)}&select=id&limit=21`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Prefer: "count=exact",
        },
      },
    );

    if (countRes.ok) {
      const rows = (await countRes.json()) as Array<{ id: string }>;
      const used = rows.length;
      if (used >= RATE_LIMIT_MAX) {
        return { allowed: false, remaining: 0 };
      }

      // Record hit (best-effort)
      await fetch(`${supabaseUrl}/rest/v1/rate_limits`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ ip_hash: ipHash }),
      });

      return { allowed: true, remaining: Math.max(0, RATE_LIMIT_MAX - (used + 1)) };
    }
  } catch {
    // Fall back to per-isolate sliding window if rate_limits table is unavailable.
  }

  return checkMemoryRateLimit(ipHash);
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed." },
      405,
      { Allow: "POST" },
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse(
      { error: "Shortener service is not configured yet." },
      503,
    );
  }

  let payload: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > 8192) {
      return jsonResponse({ error: "Request payload is too large." }, 413);
    }
    payload = JSON.parse(text) as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse({ error: "Invalid JSON body." }, 400);
    }
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const rawExpiry = typeof payload.expiry === "string" ? payload.expiry.trim().toLowerCase() : "24h";
  const rawPin = typeof payload.admin_pin === "string" ? payload.admin_pin : "";
  const rawCustomSlug = typeof payload.custom_slug === "string" ? payload.custom_slug.trim() : "";

  const configuredPin = Deno.env.get("ADMIN_PIN") ?? "";
  let isAdmin = false;

  if (rawPin.length > 0) {
    if (!configuredPin || !timingSafeEqual(rawPin, configuredPin)) {
      return jsonResponse({ error: "Invalid admin PIN." }, 401);
    }
    isAdmin = true;
  }

  const reqUrl = new URL(request.url);
  const urlCheck = validateTargetUrl(payload.target_url, reqUrl.host, { isAdmin });
  if (!urlCheck.ok) {
    return jsonResponse({ error: urlCheck.error }, 400);
  }

  const safeBrowsingKey = Deno.env.get("GOOGLE_SAFE_BROWSING_KEY");
  const safeCheck = await checkGoogleSafeBrowsing(urlCheck.url, safeBrowsingKey);
  if (!safeCheck.safe) {
    return jsonResponse({ error: "Destination URL flagged as unsafe" }, 400);
  }

  if (rawExpiry === "permanent" && !isAdmin) {
    return jsonResponse({ error: "Admin PIN is required for permanent links." }, 403);
  }

  if (rawCustomSlug.length > 0 && !isAdmin) {
    return jsonResponse({ error: "Admin PIN is required for custom slugs." }, 403);
  }

  let expiresAt: string | null = null;
  if (rawExpiry === "permanent") {
    expiresAt = null;
  } else {
    const hours = PUBLIC_EXPIRY_HOURS[rawExpiry];
    if (!hours) {
      return jsonResponse(
        { error: "Invalid expiry option. Choose 4h, 6h, 12h, or 24h." },
        400,
      );
    }
    expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  }

  if (rawCustomSlug.length > 0) {
    if (!CUSTOM_SLUG_RE.test(rawCustomSlug)) {
      return jsonResponse(
        { error: "Custom slug must be 2 to 32 characters (letters, numbers, - or _)." },
        400,
      );
    }
    if (isReservedSlug(rawCustomSlug)) {
      return jsonResponse({ error: "That custom slug is reserved." }, 409);
    }
  }

  const rateHeaders: Record<string, string> = {};
  if (!isAdmin) {
    const clientIp =
      context.ip ||
      request.headers.get("x-nf-client-connection-ip") ||
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown";
    const limit = await checkRateLimit(clientIp, supabaseUrl, serviceKey);
    rateHeaders["X-RateLimit-Limit"] = String(RATE_LIMIT_MAX);
    rateHeaders["X-RateLimit-Remaining"] = String(limit.remaining);

    if (!limit.allowed) {
      return jsonResponse(
        { error: "Rate limit reached (20 links per hour). Please try again later." },
        429,
        { ...rateHeaders, "Retry-After": "3600" },
      );
    }
  }

  const isPermanent = rawExpiry === "permanent";
  const maxAttempts = rawCustomSlug ? 1 : 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const slug = rawCustomSlug || generateSlug(6);
    if (!rawCustomSlug && isReservedSlug(slug)) continue;

    const baseRow = {
      slug,
      target_url: urlCheck.url,
      expires_at: expiresAt,
      clicks: 0,
    };

    let insertRes = await fetch(`${supabaseUrl}/rest/v1/short_links`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({ ...baseRow, is_permanent: isPermanent }),
    });

    let errText = insertRes.ok ? "" : await insertRes.text();
    // Backward compatibility if Supabase short_links does not yet have is_permanent column
    if (!insertRes.ok && insertRes.status === 400 && errText.includes("is_permanent")) {
      insertRes = await fetch(`${supabaseUrl}/rest/v1/short_links`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(baseRow),
      });
      errText = insertRes.ok ? "" : await insertRes.text();
    }

    if (insertRes.ok) {
      const shortUrl = `${reqUrl.origin}/${slug}`;
      return jsonResponse(
        {
          slug,
          short_url: shortUrl,
          target_url: urlCheck.url,
          expires_at: expiresAt,
          expiry: rawExpiry,
          is_permanent: isPermanent,
        },
        201,
        rateHeaders,
      );
    }

    const isConflict = insertRes.status === 409 || errText.includes("23505");
    if (isConflict) {
      if (rawCustomSlug) {
        return jsonResponse(
          { error: "This custom slug is already in use. Choose another." },
          409,
          rateHeaders,
        );
      }
      continue;
    }

    return jsonResponse(
      { error: "Could not save short link. Please try again." },
      502,
      rateHeaders,
    );
  }

  return jsonResponse(
    { error: "Unable to allocate a unique slug. Please try again." },
    503,
    rateHeaders,
  );
}
