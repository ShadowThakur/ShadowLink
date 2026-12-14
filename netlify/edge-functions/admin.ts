import type { Context } from "https://edge.netlify.com";
import {
  buildSupabaseHeaders,
  CUSTOM_SLUG_RE,
  generateSlug,
  getClientIp,
  isAllowedOrigin,
  isReservedSlug,
  jsonResponse,
  timingSafeEqual,
  validateTargetUrl,
} from "../lib/shared.ts";
import { checkGoogleSafeBrowsing } from "../lib/safebrowsing.ts";
import {
  createSupabaseAdminFailureStore,
  isAdminIpLockedOut,
  recordAdminFailureAndCheckLockout,
  type AdminFailureStore,
} from "../lib/botdefense.ts";

export interface AdminLinkRow {
  id?: string;
  slug: string;
  target_url: string;
  expires_at: string | null;
  is_permanent?: boolean | null;
  clicks: number | null;
  created_at: string;
  ip_hash?: string | null;
  user_agent?: string | null;
  reported?: boolean | null;
  report_count?: number | null;
}

export interface AbuseReportRow {
  id?: string;
  slug?: string;
  reason?: string;
  reporter_note?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface EnrichedAdminLink {
  id: string | null;
  slug: string;
  short_url: string;
  target_url: string;
  target_host: string;
  status: "active" | "permanent" | "expired";
  is_permanent: boolean;
  is_expired: boolean;
  is_reported: boolean;
  report_count: number;
  clicks: number;
  expires_at: string | null;
  remaining_ms: number | null;
  created_at: string;
  ip_hash: string | null;
  user_agent: string | null;
}

export interface AdminDeps {
  fetchImpl?: typeof fetch;
  getEnv?: (key: string) => string | undefined;
  failureStore?: AdminFailureStore;
  now?: () => number;
}

type AdminFilter = "all" | "active" | "permanent" | "expired" | "reported";

const ADMIN_NOINDEX_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow",
};

function defaultGetEnv(key: string): string | undefined {
  const denoEnv = (globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }).Deno?.env;
  if (denoEnv?.get) return denoEnv.get(key);
  const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return procEnv?.[key];
}

function extractAdminPin(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const headerPin = request.headers.get("x-admin-pin") ?? "";
  return headerPin.trim();
}

function enrichLink(
  row: AdminLinkRow,
  origin: string,
  nowMs: number,
  reportedSlugs: Map<string, number>,
): EnrichedAdminLink {
  const isPermanent =
    typeof row.is_permanent === "boolean" ? row.is_permanent : row.expires_at === null;
  const expMs = row.expires_at ? Date.parse(row.expires_at) : NaN;
  const isExpired = !isPermanent && row.expires_at !== null && (Number.isNaN(expMs) || expMs <= nowMs);
  const status: EnrichedAdminLink["status"] = isPermanent
    ? "permanent"
    : isExpired
      ? "expired"
      : "active";

  let targetHost = "";
  try {
    targetHost = new URL(row.target_url).hostname;
  } catch {
    targetHost = row.target_url;
  }

  const externalReports = reportedSlugs.get(row.slug) ?? 0;
  const rowReports = typeof row.report_count === "number" ? row.report_count : 0;
  const reportCount = Math.max(externalReports, rowReports, row.reported ? 1 : 0);

  return {
    id: typeof row.id === "string" ? row.id : null,
    slug: row.slug,
    short_url: `${origin}/${row.slug}`,
    target_url: row.target_url,
    target_host: targetHost,
    status,
    is_permanent: isPermanent,
    is_expired: isExpired,
    is_reported: Boolean(row.reported) || reportCount > 0,
    report_count: reportCount,
    clicks: typeof row.clicks === "number" && Number.isFinite(row.clicks) ? row.clicks : 0,
    expires_at: row.expires_at ?? null,
    remaining_ms:
      !isPermanent && !isExpired && Number.isFinite(expMs) ? Math.max(0, expMs - nowMs) : null,
    created_at: row.created_at,
    ip_hash: typeof row.ip_hash === "string" ? row.ip_hash : null,
    user_agent: typeof row.user_agent === "string" ? row.user_agent : null,
  };
}

async function fetchAllShortLinks(
  supabaseUrl: string,
  serviceKey: string,
  fetchImpl: typeof fetch,
): Promise<AdminLinkRow[]> {
  const pageSize = 1000;
  const allRows: AdminLinkRow[] = [];

  for (let offset = 0; offset < 10000; offset += pageSize) {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/short_links?select=*&order=created_at.desc&limit=${pageSize}&offset=${offset}`,
      {
        headers: buildSupabaseHeaders(serviceKey),
      },
    );
    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`Supabase short_links query failed (${res.status}): ${detail}`);
    }
    const batch = (await res.json()) as AdminLinkRow[];
    allRows.push(...batch);
    if (batch.length < pageSize) break;
  }

  return allRows;
}

async function fetchRateTelemetry(
  supabaseUrl: string,
  serviceKey: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ rateLimitHitsLastHour: number; adminLockoutCount: number }> {
  const cutoff1h = new Date(nowMs - 60 * 60 * 1000).toISOString();
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/rate_limits?created_at=gte.${encodeURIComponent(cutoff1h)}&select=ip_hash&limit=1000`,
      { headers: buildSupabaseHeaders(serviceKey) },
    );
    if (!res.ok) return { rateLimitHitsLastHour: 0, adminLockoutCount: 0 };
    const rows = (await res.json()) as Array<{ ip_hash?: string }>;
    let rateLimitHitsLastHour = 0;
    const failCounts = new Map<string, number>();
    for (const r of rows) {
      const hash = r.ip_hash ?? "";
      if (hash.startsWith("admin_fail:")) {
        failCounts.set(hash, (failCounts.get(hash) ?? 0) + 1);
      } else {
        rateLimitHitsLastHour += 1;
      }
    }
    let adminLockoutCount = 0;
    for (const c of failCounts.values()) {
      if (c >= 5) adminLockoutCount += 1;
    }
    return { rateLimitHitsLastHour, adminLockoutCount };
  } catch {
    return { rateLimitHitsLastHour: 0, adminLockoutCount: 0 };
  }
}

async function fetchAbuseReports(
  supabaseUrl: string,
  serviceKey: string,
  fetchImpl: typeof fetch,
): Promise<AbuseReportRow[]> {
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/abuse_reports?select=*&order=created_at.desc&limit=100`,
      { headers: buildSupabaseHeaders(serviceKey) },
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as AbuseReportRow[];
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function patchLinkBySlug(
  supabaseUrl: string,
  serviceKey: string,
  slug: string,
  primaryPatch: Record<string, unknown>,
  fallbackPatch: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; row: AdminLinkRow } | { ok: false; status: number; error: string }> {
  const targetUrl = `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`;
  let res = await fetchImpl(targetUrl, {
    method: "PATCH",
    headers: buildSupabaseHeaders(serviceKey, {
      "Content-Type": "application/json",
      Prefer: "return=representation",
    }),
    body: JSON.stringify(primaryPatch),
  });

  if (!res.ok && res.status === 400) {
    const errText = await res.text();
    if (errText.includes("is_permanent")) {
      res = await fetchImpl(targetUrl, {
        method: "PATCH",
        headers: buildSupabaseHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "return=representation",
        }),
        body: JSON.stringify(fallbackPatch),
      });
    } else {
      return { ok: false, status: 502, error: "Could not update link." };
    }
  }

  if (!res.ok) {
    return { ok: false, status: 502, error: "Could not update link." };
  }

  const rows = (await res.json()) as AdminLinkRow[];
  if (!rows.length) {
    return { ok: false, status: 404, error: "Short link not found." };
  }
  return { ok: true, row: rows[0] };
}

async function deleteLinkBySlug(
  supabaseUrl: string,
  serviceKey: string,
  slug: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const res = await fetchImpl(
    `${supabaseUrl}/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`,
    {
      method: "DELETE",
      headers: buildSupabaseHeaders(serviceKey, {
        Prefer: "return=representation",
      }),
    },
  );
  if (!res.ok) {
    return { ok: false, status: 502, error: "Could not delete short link." };
  }
  const rows = (await res.json()) as AdminLinkRow[];
  if (!rows.length) {
    return { ok: false, status: 404, error: "Short link not found." };
  }
  return { ok: true };
}

function parseAdminFilter(raw: string | null): AdminFilter {
  switch ((raw ?? "all").toLowerCase()) {
    case "active":
      return "active";
    case "permanent":
      return "permanent";
    case "expired":
      return "expired";
    case "reported":
      return "reported";
    default:
      return "all";
  }
}

export async function handleAdminRequest(
  request: Request,
  context: { ip?: string } = {},
  deps: AdminDeps = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getEnv = deps.getEnv ?? defaultGetEnv;
  const now = deps.now ?? Date.now;

  if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") {
    return jsonResponse(
      { error: "Method not allowed." },
      405,
      { ...ADMIN_NOINDEX_HEADERS, Allow: "GET, POST, DELETE" },
    );
  }

  const reqUrl = new URL(request.url);
  const originHeader = request.headers.get("origin");
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (!isAllowedOrigin(originHeader, reqUrl.host) || secFetchSite === "cross-site") {
    return jsonResponse(
      { error: "Cross-origin requests are not allowed." },
      403,
      ADMIN_NOINDEX_HEADERS,
    );
  }

  const supabaseUrl = getEnv("SUPABASE_URL")?.replace(/\/+$/, "");
  const serviceKey = getEnv("SUPABASE_SERVICE_ROLE_KEY");
  const configuredPin = getEnv("ADMIN_PIN") ?? "";

  if (!supabaseUrl || !serviceKey || !configuredPin) {
    return jsonResponse(
      { error: "Admin service is not configured yet." },
      503,
      ADMIN_NOINDEX_HEADERS,
    );
  }

  const clientIp = getClientIp(request, context);
  const failKey = `admin_fail:${clientIp}`;
  const adminStore = deps.failureStore ?? createSupabaseAdminFailureStore(supabaseUrl, serviceKey);

  if (await isAdminIpLockedOut(failKey, adminStore)) {
    return jsonResponse(
      { error: "Too many failed Admin PIN attempts. Please try again in 1 hour." },
      429,
      { ...ADMIN_NOINDEX_HEADERS, "Retry-After": "3600" },
    );
  }

  const providedPin = extractAdminPin(request);
  if (!providedPin || !timingSafeEqual(providedPin, configuredPin)) {
    const outcome = await recordAdminFailureAndCheckLockout(failKey, adminStore);
    if (outcome.lockedOut) {
      return jsonResponse(
        { error: "Too many failed Admin PIN attempts. Please try again in 1 hour." },
        429,
        { ...ADMIN_NOINDEX_HEADERS, "Retry-After": "3600" },
      );
    }
    return jsonResponse({ error: "Invalid admin PIN." }, 401, ADMIN_NOINDEX_HEADERS);
  }

  await adminStore.clearFailures(failKey);

  if (request.method === "GET") {
    try {
      const nowMs = now();
      const [rawLinks, telemetry, abuseReports] = await Promise.all([
        fetchAllShortLinks(supabaseUrl, serviceKey, fetchImpl),
        fetchRateTelemetry(supabaseUrl, serviceKey, fetchImpl, nowMs),
        fetchAbuseReports(supabaseUrl, serviceKey, fetchImpl),
      ]);

      const reportedSlugs = new Map<string, number>();
      for (const rep of abuseReports) {
        if (typeof rep.slug === "string" && rep.slug) {
          reportedSlugs.set(rep.slug, (reportedSlugs.get(rep.slug) ?? 0) + 1);
        }
      }

      const enriched = rawLinks.map((row) =>
        enrichLink(row, reqUrl.origin, nowMs, reportedSlugs),
      );

      const cutoff24hMs = nowMs - 24 * 60 * 60 * 1000;
      let activeLinks = 0;
      let permanentLinks = 0;
      let expiredLinks = 0;
      let totalClicks = 0;
      let createdLast24h = 0;
      let reportedLinks = 0;

      for (const item of enriched) {
        totalClicks += item.clicks;
        if (item.status === "permanent") permanentLinks += 1;
        else if (item.status === "expired") expiredLinks += 1;
        else activeLinks += 1;

        if (item.is_reported) reportedLinks += 1;
        const createdMs = Date.parse(item.created_at);
        if (!Number.isNaN(createdMs) && createdMs >= cutoff24hMs) {
          createdLast24h += 1;
        }
      }

      const query = (reqUrl.searchParams.get("q") ?? "").trim().toLowerCase();
      const filter = parseAdminFilter(reqUrl.searchParams.get("filter"));
      const rawPage = Number(reqUrl.searchParams.get("page") ?? "1");
      const rawLimit = Number(reqUrl.searchParams.get("limit") ?? reqUrl.searchParams.get("pageSize") ?? "25");
      const pageSize = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 25;

      const searched = query
        ? enriched.filter(
            (item) =>
              item.slug.toLowerCase().includes(query) ||
              item.target_url.toLowerCase().includes(query) ||
              item.target_host.toLowerCase().includes(query),
          )
        : enriched;

      const filterCounts = {
        all: searched.length,
        active: searched.filter((i) => i.status === "active").length,
        permanent: searched.filter((i) => i.status === "permanent").length,
        expired: searched.filter((i) => i.status === "expired").length,
        reported: searched.filter((i) => i.is_reported).length,
      };

      const filtered =
        filter === "all"
          ? searched
          : filter === "reported"
            ? searched.filter((i) => i.is_reported)
            : searched.filter((i) => i.status === filter);

      const totalItems = filtered.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const page = Number.isFinite(rawPage)
        ? Math.min(totalPages, Math.max(1, Math.trunc(rawPage)))
        : 1;
      const start = (page - 1) * pageSize;
      const pageLinks = filtered.slice(start, start + pageSize);

      return jsonResponse(
        {
          metrics: {
            totalLinks: enriched.length,
            activeLinks,
            permanentLinks,
            expiredLinks,
            totalClicks,
            createdLast24h,
            reportedLinks,
            rateLimitHitsLastHour: telemetry.rateLimitHitsLastHour,
            adminLockoutCount: telemetry.adminLockoutCount,
          },
          filterCounts,
          abuseReports,
          links: pageLinks,
          pagination: {
            page,
            pageSize,
            totalItems,
            totalPages,
          },
        },
        200,
        ADMIN_NOINDEX_HEADERS,
      );
    } catch (err) {
      console.error("Admin GET failed:", err);
      return jsonResponse(
        { error: "Could not load ShadowLink records from Supabase." },
        502,
        ADMIN_NOINDEX_HEADERS,
      );
    }
  }

  let body: Record<string, unknown> = {};
  if (request.method === "POST" || (request.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      const text = await request.text();
      if (text.length > 8192) {
        return jsonResponse({ error: "Request payload is too large." }, 413, ADMIN_NOINDEX_HEADERS);
      }
      if (text.trim().length > 0) {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ error: "Invalid JSON body." }, 400, ADMIN_NOINDEX_HEADERS);
        }
        body = parsed as Record<string, unknown>;
      }
    } catch {
      return jsonResponse({ error: "Invalid JSON body." }, 400, ADMIN_NOINDEX_HEADERS);
    }
  }

  if (request.method === "DELETE") {
    const slug = (reqUrl.searchParams.get("slug") ?? (typeof body.slug === "string" ? body.slug : "")).trim();
    if (!CUSTOM_SLUG_RE.test(slug)) {
      return jsonResponse({ error: "Valid link slug is required." }, 400, ADMIN_NOINDEX_HEADERS);
    }
    const delRes = await deleteLinkBySlug(supabaseUrl, serviceKey, slug, fetchImpl);
    if (!delRes.ok) {
      return jsonResponse({ error: delRes.error }, delRes.status, ADMIN_NOINDEX_HEADERS);
    }
    return jsonResponse({ ok: true, action: "delete", slug }, 200, ADMIN_NOINDEX_HEADERS);
  }

  const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";

  if (action === "delete") {
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (!CUSTOM_SLUG_RE.test(slug)) {
      return jsonResponse({ error: "Valid link slug is required." }, 400, ADMIN_NOINDEX_HEADERS);
    }
    const delRes = await deleteLinkBySlug(supabaseUrl, serviceKey, slug, fetchImpl);
    if (!delRes.ok) {
      return jsonResponse({ error: delRes.error }, delRes.status, ADMIN_NOINDEX_HEADERS);
    }
    return jsonResponse({ ok: true, action: "delete", slug }, 200, ADMIN_NOINDEX_HEADERS);
  }

  if (action === "expire") {
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (!CUSTOM_SLUG_RE.test(slug)) {
      return jsonResponse({ error: "Valid link slug is required." }, 400, ADMIN_NOINDEX_HEADERS);
    }
    const nowIso = new Date(now()).toISOString();
    const res = await patchLinkBySlug(
      supabaseUrl,
      serviceKey,
      slug,
      { expires_at: nowIso, is_permanent: false },
      { expires_at: nowIso },
      fetchImpl,
    );
    if (!res.ok) {
      return jsonResponse({ error: res.error }, res.status, ADMIN_NOINDEX_HEADERS);
    }
    return jsonResponse(
      { ok: true, action: "expire", link: enrichLink(res.row, reqUrl.origin, now(), new Map()) },
      200,
      ADMIN_NOINDEX_HEADERS,
    );
  }

  if (action === "make_permanent") {
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (!CUSTOM_SLUG_RE.test(slug)) {
      return jsonResponse({ error: "Valid link slug is required." }, 400, ADMIN_NOINDEX_HEADERS);
    }
    const res = await patchLinkBySlug(
      supabaseUrl,
      serviceKey,
      slug,
      { expires_at: null, is_permanent: true },
      { expires_at: null },
      fetchImpl,
    );
    if (!res.ok) {
      return jsonResponse({ error: res.error }, res.status, ADMIN_NOINDEX_HEADERS);
    }
    return jsonResponse(
      { ok: true, action: "make_permanent", link: enrichLink(res.row, reqUrl.origin, now(), new Map()) },
      200,
      ADMIN_NOINDEX_HEADERS,
    );
  }

  if (action === "create_permanent") {
    const urlCheck = validateTargetUrl(body.target_url, reqUrl.host, { isAdmin: true });
    if (!urlCheck.ok) {
      return jsonResponse({ error: urlCheck.error }, 400, ADMIN_NOINDEX_HEADERS);
    }

    const safeCheck = await checkGoogleSafeBrowsing(
      urlCheck.url,
      getEnv("GOOGLE_SAFE_BROWSING_KEY"),
      fetchImpl,
    );
    if (!safeCheck.safe) {
      return jsonResponse({ error: "Destination URL flagged as unsafe" }, 400, ADMIN_NOINDEX_HEADERS);
    }

    const rawCustomSlug = typeof body.custom_slug === "string" ? body.custom_slug.trim() : "";
    if (rawCustomSlug.length > 0) {
      if (!CUSTOM_SLUG_RE.test(rawCustomSlug)) {
        return jsonResponse(
          { error: "Custom slug must be 2 to 32 characters (letters, numbers, - or _)." },
          400,
          ADMIN_NOINDEX_HEADERS,
        );
      }
      if (isReservedSlug(rawCustomSlug)) {
        return jsonResponse({ error: "That custom slug is reserved." }, 409, ADMIN_NOINDEX_HEADERS);
      }
    }

    const maxAttempts = rawCustomSlug ? 1 : 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const slug = rawCustomSlug || generateSlug(6);
      if (!rawCustomSlug && isReservedSlug(slug)) continue;

      const baseRow = {
        slug,
        target_url: urlCheck.url,
        expires_at: null,
        clicks: 0,
      };

      let insertRes = await fetchImpl(`${supabaseUrl}/rest/v1/short_links`, {
        method: "POST",
        headers: buildSupabaseHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "return=representation",
        }),
        body: JSON.stringify({ ...baseRow, is_permanent: true }),
      });

      let errText = insertRes.ok ? "" : await insertRes.text();
      if (!insertRes.ok && insertRes.status === 400 && errText.includes("is_permanent")) {
        insertRes = await fetchImpl(`${supabaseUrl}/rest/v1/short_links`, {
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
        const rows = (await insertRes.json()) as AdminLinkRow[];
        const created = rows[0] ?? {
          ...baseRow,
          is_permanent: true,
          created_at: new Date(now()).toISOString(),
        };
        return jsonResponse(
          {
            ok: true,
            action: "create_permanent",
            link: enrichLink(created, reqUrl.origin, now(), new Map()),
          },
          201,
          ADMIN_NOINDEX_HEADERS,
        );
      }

      if (insertRes.status === 409 || errText.includes("23505")) {
        if (rawCustomSlug) {
          return jsonResponse(
            { error: "This custom slug is already in use. Choose another." },
            409,
            ADMIN_NOINDEX_HEADERS,
          );
        }
        continue;
      }

      return jsonResponse({ error: "Could not save short link." }, 502, ADMIN_NOINDEX_HEADERS);
    }

    return jsonResponse({ error: "Unable to allocate a unique slug." }, 503, ADMIN_NOINDEX_HEADERS);
  }

  return jsonResponse({ error: "Unsupported admin action." }, 400, ADMIN_NOINDEX_HEADERS);
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  return handleAdminRequest(request, context);
}
