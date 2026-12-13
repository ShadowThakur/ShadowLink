// Optional Google Safe Browsing v4 lookup helper (fails open on timeout/error).

const SAFE_BROWSING_ENDPOINT = "https://safebrowsing.googleapis.com/v4/threatMatches:find";
const SAFE_BROWSING_TIMEOUT_MS = 1500;

export async function checkGoogleSafeBrowsing(
  targetUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ safe: boolean }> {
  if (!apiKey) {
    return { safe: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SAFE_BROWSING_TIMEOUT_MS);

  try {
    const res = await fetchImpl(
      `${SAFE_BROWSING_ENDPOINT}?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          client: {
            clientId: "shadowlink",
            clientVersion: "2.0.0",
          },
          threatInfo: {
            threatTypes: [
              "MALWARE",
              "SOCIAL_ENGINEERING",
              "UNWANTED_SOFTWARE",
              "POTENTIALLY_HARMFUL_APPLICATION",
            ],
            platformTypes: ["ANY_PLATFORM"],
            threatEntryTypes: ["URL"],
            threatEntries: [{ url: targetUrl }],
          },
        }),
      },
    );

    if (!res.ok) {
      return { safe: true };
    }

    const data = (await res.json()) as { matches?: unknown[] };
    if (Array.isArray(data.matches) && data.matches.length > 0) {
      return { safe: false };
    }
    return { safe: true };
  } catch {
    // Fail open gracefully on timeout (>1.5s) or transient network errors.
    return { safe: true };
  } finally {
    clearTimeout(timer);
  }
}
