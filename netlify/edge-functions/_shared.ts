// Shared URL, slug, and IP safety helpers for ShadowQR edge functions.

const SELF_DOMAINS = new Set([
  "shadow-qr.netlify.app",
  "qr.shadowthakur.in",
  "go.shadowthakur.in",
]);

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

  // Check IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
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
    if (lower === domain || lower.endsWith(`.${domain}`)) {
      return true;
    }
  }

  if (requestHost) {
    const reqDomain = requestHost.split(":")[0].toLowerCase();
    if (reqDomain && lower === reqDomain) {
      return true;
    }
  }

  // Reject integer/hex/octal obfuscated IP literals (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) {
    return isPrivateOrReservedIpv4(lower);
  }
  if (lower.startsWith("[") || lower.includes(":")) {
    return isPrivateOrReservedIpv6(lower);
  }

  // Require at least one dot for public hostnames
  if (!lower.includes(".")) return true;
  return false;
}

export function validateTargetUrl(
  rawUrl: unknown,
  requestHost?: string,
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
    return { ok: false, error: "This destination host cannot be shortened." };
  }

  return { ok: true, url: parsed.toString() };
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
