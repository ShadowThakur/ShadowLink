// Shared URL, slug, and anti-phishing safety helpers for ShadowLink edge functions.

export const SELF_HOSTNAMES = new Set([
  "shadow-qr.netlify.app",
  "go.shadowthakur.in",
  "link.shadowthakur.in",
  "qr.shadowthakur.in",
]);
const SELF_DOMAINS = SELF_HOSTNAMES;

const NESTED_SHORTENER_DOMAINS = new Set([
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "ow.ly",
  "is.gd",
  "buff.ly",
  "cutt.ly",
  "rebrand.ly",
  "rb.gy",
  "shorturl.at",
  "tiny.cc",
]);

const HIGH_ABUSE_TLDS = [".tk", ".ml", ".ga", ".cf", ".gq"];

const DANGEROUS_EXT_RE = /\.(?:exe|apk|scr|bat|cmd|msi|vbs|ps1|dmg|iso)$/i;

const RESERVED_SLUGS = new Set([
  "api",
  "assets",
  "favicon.ico",
  "llms.txt",
  "robots.txt",
  "sitemap.xml",
  "index.html",
  "styles.css",
  "app.js",
  "terms",
  "admin",
  "health",
]);

export const CUSTOM_SLUG_RE = /^[a-zA-Z0-9_-]{2,32}$/;
export const SLUG_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";

export function generateSlug(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  }
  return out;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function getClientIp(request: Request, context?: { ip?: string }): string {
  return (
    context?.ip ||
    request.headers.get("x-nf-client-connection-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export function jsonResponse(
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

function matchesDomainOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;

  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && nums[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isPrivateOrReservedIpv6(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean.includes(":")) return false;

  // Check IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  const v4Match = clean.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match && isPrivateOrReservedIpv4(v4Match[1])) return true;

  if (clean === "::" || clean === "::1") return true;
  if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA fc00::/7
  if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) {
    return true; // Link-local fe80::/10
  }
  if (clean.startsWith("::ffff:")) return true;
  return false;
}

export function isRawIpHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) return true;
  if (lower.startsWith("[") || lower.includes(":")) return true;
  return false;
}

export function isNestedShortener(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  for (const domain of NESTED_SHORTENER_DOMAINS) {
    if (matchesDomainOrSubdomain(lower, domain)) return true;
  }
  return false;
}

export function isHighAbuseTld(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  return HIGH_ABUSE_TLDS.some((tld) => lower.endsWith(tld));
}

export function hasDangerousExtension(pathname: string): boolean {
  const cleanPath = pathname.replace(/\/+$/, "");
  return DANGEROUS_EXT_RE.test(cleanPath);
}

export function isBlockedHostname(hostname: string, requestHost?: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (!lower) return true;

  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".arpa")
  ) {
    return true;
  }

  for (const domain of SELF_DOMAINS) {
    if (matchesDomainOrSubdomain(lower, domain)) {
      return true;
    }
  }

  if (requestHost) {
    const reqDomain = requestHost.split(":")[0].toLowerCase();
    if (reqDomain && lower === reqDomain) {
      return true;
    }
  }

  // Block all direct raw IPv4, IPv6, and obfuscated numeric IP literals
  if (isRawIpHostname(lower)) return true;

  // Require at least one dot for public hostnames
  if (!lower.includes(".")) return true;
  return false;
}

export interface ValidateUrlOptions {
  isAdmin?: boolean;
}

export function validateTargetUrl(
  rawUrl: unknown,
  requestHost?: string,
  options: ValidateUrlOptions = {},
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "Please enter a valid URL." };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: "URL must be between 1 and 2048 characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a full URL starting with https:// or http://." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are supported." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "URLs with embedded credentials are not allowed." };
  }

  if (isBlockedHostname(parsed.hostname, requestHost)) {
    return { ok: false, error: "Direct IP addresses, local hosts, and ShadowLink domains cannot be shortened." };
  }

  if (isNestedShortener(parsed.hostname)) {
    return { ok: false, error: "Nested URL shortener links are not allowed." };
  }

  if (hasDangerousExtension(parsed.pathname)) {
    return { ok: false, error: "Direct links to executable or disk image files are not allowed." };
  }

  if (!options.isAdmin && isHighAbuseTld(parsed.hostname)) {
    return { ok: false, error: "Links on this domain extension are restricted for public shortening." };
  }

  return { ok: true, url: parsed.toString() };
}

export function isAllowedOrigin(originHeader: string | null, requestHost: string): boolean {
  if (!originHeader) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:") {
    return false;
  }

  const originHost = parsedOrigin.host.toLowerCase();
  const originHostname = parsedOrigin.hostname.toLowerCase();
  const reqHostLower = requestHost.toLowerCase();
  const reqHostname = reqHostLower.split(":")[0];

  if (originHost === reqHostLower) {
    return true;
  }

  // Allow localhost / 127.0.0.1 in local dev when port matches or in dev hosts
  if (
    (originHostname === "localhost" || originHostname === "127.0.0.1") &&
    (reqHostname === "localhost" || reqHostname === "127.0.0.1")
  ) {
    return originHost === reqHostLower;
  }

  return false;
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.toLowerCase());
}

export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function buildSupabaseHeaders(
  serviceKey: string,
  extraHeaders: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: serviceKey,
    ...extraHeaders,
  };
  if (serviceKey.startsWith("eyJ")) {
    headers.Authorization = `Bearer ${serviceKey}`;
  }
  return headers;
}
