// Bot-defense, Admin PIN brute-force lockout, and probabilistic DB cleanup helpers.

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 3000;

export const ADMIN_LOCKOUT_MAX_FAILS = 5;
export const ADMIN_LOCKOUT_WINDOW_MS = 60 * 60 * 1000;
const CLEANUP_STALE_RATE_LIMIT_MS = 24 * 60 * 60 * 1000;

export interface AdminFailureStore {
  getCount(key: string, cutoffIso: string): Promise<number>;
  recordFailure(key: string): Promise<void>;
  clearFailures(key: string): Promise<void>;
}

const memoryAdminFailures = new Map<string, number[]>();

export function createMemoryAdminFailureStore(): AdminFailureStore {
  return {
    async getCount(key: string, cutoffIso: string): Promise<number> {
      const cutoffMs = Date.parse(cutoffIso);
      const recent = (memoryAdminFailures.get(key) ?? []).filter((t) => t > cutoffMs);
      memoryAdminFailures.set(key, recent);
      return recent.length;
    },
    async recordFailure(key: string): Promise<void> {
      const recent = memoryAdminFailures.get(key) ?? [];
      recent.push(Date.now());
      memoryAdminFailures.set(key, recent);
    },
    async clearFailures(key: string): Promise<void> {
      memoryAdminFailures.delete(key);
    },
  };
}

export function createSupabaseAdminFailureStore(
  supabaseUrl: string,
  serviceKey: string,
  fallbackStore: AdminFailureStore = createMemoryAdminFailureStore(),
): AdminFailureStore {
  return {
    async getCount(key: string, cutoffIso: string): Promise<number> {
      try {
        const res = await fetch(
          `${supabaseUrl}/rest/v1/rate_limits?ip_hash=eq.${encodeURIComponent(key)}&created_at=gte.${encodeURIComponent(cutoffIso)}&select=id&limit=${ADMIN_LOCKOUT_MAX_FAILS + 1}`,
          {
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
            },
          },
        );
        if (res.ok) {
          const rows = (await res.json()) as Array<{ id: string }>;
          return rows.length;
        }
      } catch {
        // Fallback below
      }
      return fallbackStore.getCount(key, cutoffIso);
    },
    async recordFailure(key: string): Promise<void> {
      await fallbackStore.recordFailure(key);
      try {
        await fetch(`${supabaseUrl}/rest/v1/rate_limits`, {
          method: "POST",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({ ip_hash: key }),
        });
      } catch {
        // Best effort
      }
    },
    async clearFailures(key: string): Promise<void> {
      await fallbackStore.clearFailures(key);
      try {
        await fetch(
          `${supabaseUrl}/rest/v1/rate_limits?ip_hash=eq.${encodeURIComponent(key)}`,
          {
            method: "DELETE",
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
              Prefer: "return=minimal",
            },
          },
        );
      } catch {
        // Best effort
      }
    },
  };
}

export async function isAdminIpLockedOut(
  failKey: string,
  store: AdminFailureStore,
): Promise<boolean> {
  const cutoffIso = new Date(Date.now() - ADMIN_LOCKOUT_WINDOW_MS).toISOString();
  const count = await store.getCount(failKey, cutoffIso);
  return count >= ADMIN_LOCKOUT_MAX_FAILS;
}

export async function recordAdminFailureAndCheckLockout(
  failKey: string,
  store: AdminFailureStore,
): Promise<{ lockedOut: boolean; count: number }> {
  await store.recordFailure(failKey);
  const cutoffIso = new Date(Date.now() - ADMIN_LOCKOUT_WINDOW_MS).toISOString();
  const count = await store.getCount(failKey, cutoffIso);
  return { lockedOut: count >= ADMIN_LOCKOUT_MAX_FAILS, count };
}

export async function verifyTurnstileToken(
  token: string,
  remoteIp: string,
  secretKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string }> {
  if (!secretKey) {
    return { ok: true };
  }

  const trimmed = token.trim();
  if (!trimmed) {
    return { ok: false, error: "Please complete the verification check and try again." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);

  try {
    const body = new URLSearchParams({
      secret: secretKey,
      response: trimmed,
      remoteip: remoteIp,
    });

    const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });

    if (!res.ok) {
      return { ok: false, error: "Verification service unavailable. Please retry." };
    }

    const data = (await res.json()) as { success?: boolean };
    if (!data.success) {
      return { ok: false, error: "Verification check failed. Please retry." };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "Verification timed out. Please retry." };
  } finally {
    clearTimeout(timer);
  }
}

export async function cleanupExpiredRecords(
  supabaseUrl: string,
  serviceKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const staleRateCutoffIso = new Date(Date.now() - CLEANUP_STALE_RATE_LIMIT_MS).toISOString();

  try {
    const shortRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/short_links?is_permanent=eq.false&expires_at=lt.${encodeURIComponent(nowIso)}`,
      {
        method: "DELETE",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Prefer: "return=minimal",
        },
      },
    );

    if (!shortRes.ok && shortRes.status === 400) {
      await fetchImpl(
        `${supabaseUrl}/rest/v1/short_links?expires_at=lt.${encodeURIComponent(nowIso)}`,
        {
          method: "DELETE",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            Prefer: "return=minimal",
          },
        },
      );
    }
  } catch {
    // Non-blocking cleanup
  }

  try {
    await fetchImpl(
      `${supabaseUrl}/rest/v1/rate_limits?created_at=lt.${encodeURIComponent(staleRateCutoffIso)}`,
      {
        method: "DELETE",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Prefer: "return=minimal",
        },
      },
    );
  } catch {
    // Non-blocking cleanup
  }
}
