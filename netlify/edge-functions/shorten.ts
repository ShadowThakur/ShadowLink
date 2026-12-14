import type { Context } from "https://edge.netlify.com";
import {
  buildSupabaseHeaders,
  CUSTOM_SLUG_RE,
  generateSlug,
  getClientIp,
  isAllowedOrigin,
  isReservedSlug,
  jsonResponse,
  sha256Hex,
  timingSafeEqual,
  validateTargetUrl,
} from "../lib/shared.ts";
import { checkGoogleSafeBrowsing } from "../lib/safebrowsing.ts";
import {
  cleanupExpiredRecords,
  createSupabaseAdminFailureStore,
  isAdminIpLockedOut,
  recordAdminFailureAndCheckLockout,
  verifyTurnstileToken,
} from "../lib/botdefense.ts";

const PUBLIC_EXPIRY_HOURS: Record<string, number> = {
  "4h": 4,
  "6h": 6,
  "12h": 12,
  "24h": 24,
};

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const CLEANUP_PROBABILITY = 0.05;

// Per-isolate sliding-window fallback when optional rate_limits table is absent.
const memoryHits = new Map<string, number[]>();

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
  ipHash: string,
  supabaseUrl: string,
  serviceKey: string,
): Promise<{ allowed: boolean; remaining: number }> {
  const cutoffIso = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString();

  try {
    const countRes = await fetch(
      `${supabaseUrl}/rest/v1/rate_limits?ip_hash=eq.${ipHash}&created_at=gte.${encodeURIComponent(cutoffIso)}&select=id&limit=21`,
      {
        headers: buildSupabaseHeaders(serviceKey, {
          Prefer: "count=exact",
        }),
      },
    );

    if (countRes.ok) {
      const rows = (await countRes.json()) as Array<{ id: string }>;
      const used = rows.length;
      if (used >= RATE_LIMIT_MAX) {
        return { allowed: false, remaining: 0 };
      }

      await fetch(`${supabaseUrl}/rest/v1/rate_limits`, {
        method: "POST",
        headers: buildSupabaseHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        }),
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

  const reqUrl = new URL(request.url);
  const originHeader = request.headers.get("origin");
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (!isAllowedOrigin(originHeader, reqUrl.host) || secFetchSite === "cross-site") {
    return jsonResponse(
      { error: "Cross-origin requests are not allowed." },
      403,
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

  // Probabilistic ~5% background cleanup of expired public rows & stale rate_limits
  if (Math.random() < CLEANUP_PROBABILITY) {
    context.waitUntil(cleanupExpiredRecords(supabaseUrl, serviceKey));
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

  const clientIp = getClientIp(request, context);
  const ipHash = await sha256Hex(clientIp);

  const rawExpiry = typeof payload.expiry === "string" ? payload.expiry.trim().toLowerCase() : "24h";
  const rawPin = typeof payload.admin_pin === "string" ? payload.admin_pin : "";
  const rawCustomSlug = typeof payload.custom_slug === "string" ? payload.custom_slug.trim() : "";

  const configuredPin = Deno.env.get("ADMIN_PIN") ?? "";
  let isAdmin = false;

  if (rawPin.length > 0) {
    const failKey = `admin_fail:${clientIp}`;
    const adminStore = createSupabaseAdminFailureStore(supabaseUrl, serviceKey);

    if (await isAdminIpLockedOut(failKey, adminStore)) {
      return jsonResponse(
        { error: "Too many failed Admin PIN attempts. Please try again in 1 hour." },
        429,
        { "Retry-After": "3600" },
      );
    }

    if (!configuredPin || !timingSafeEqual(rawPin, configuredPin)) {
      const outcome = await recordAdminFailureAndCheckLockout(failKey, adminStore);
      if (outcome.lockedOut) {
        return jsonResponse(
          { error: "Too many failed Admin PIN attempts. Please try again in 1 hour." },
          429,
          { "Retry-After": "3600" },
        );
      }
      return jsonResponse({ error: "Invalid admin PIN." }, 401);
    }

    await adminStore.clearFailures(failKey);
    isAdmin = true;
  }

  const urlCheck = validateTargetUrl(payload.target_url, reqUrl.host, { isAdmin });
  if (!urlCheck.ok) {
    return jsonResponse({ error: urlCheck.error }, 400);
  }

  if (!isAdmin) {
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    const turnstileToken =
      typeof payload["cf-turnstile-response"] === "string"
        ? payload["cf-turnstile-response"]
        : typeof payload.cf_turnstile_response === "string"
          ? payload.cf_turnstile_response
          : "";
    const turnstileCheck = await verifyTurnstileToken(turnstileToken, clientIp, turnstileSecret);
    if (!turnstileCheck.ok) {
      return jsonResponse({ error: turnstileCheck.error || "Bot verification failed." }, 403);
    }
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
    const limit = await checkRateLimit(ipHash, supabaseUrl, serviceKey);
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
      headers: buildSupabaseHeaders(serviceKey, {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      }),
      body: JSON.stringify({ ...baseRow, is_permanent: isPermanent }),
    });

    let errText = insertRes.ok ? "" : await insertRes.text();
    if (!insertRes.ok && insertRes.status === 400 && errText.includes("is_permanent")) {
      insertRes = await fetch(`${supabaseUrl}/rest/v1/short_links`, {
        method: "POST",
        headers: buildSupabaseHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "return=representation",
        }),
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

    console.error("Supabase insert failed:", insertRes.status, errText);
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
