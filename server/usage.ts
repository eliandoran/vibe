/**
 * Claude subscription usage — the data behind Claude Code's `/usage` view.
 *
 * Read from an UNDOCUMENTED endpoint (`GET https://api.anthropic.com/api/oauth/usage`)
 * using the OAuth token that `claude /login` already stored on this machine —
 * the same source Claude Code's own statusline reads. Being undocumented it can
 * change or vanish without notice, so everything here is best-effort: on any
 * failure we return a `UsageResponse` with `error` set rather than throwing.
 *
 * The endpoint rate-limits aggressively — 429 with no `Retry-After`, and it can
 * stay tripped for many minutes once hit — so every attempt (success OR failure)
 * is throttled to TTL_MS: no caller triggers an upstream request more often than
 * that. On a failed refresh we keep serving the last good payload, flagged
 * `stale`, so a transient 429 doesn't blank the meter.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { errorMessage } from "../shared/errors.ts";
import type { UsageLimit, UsageResponse } from "../shared/protocol.ts";

const ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const CREDENTIALS_PATH = join(homedir(), ".claude", ".credentials.json");
/** Usage moves every few hours at most; this both freshens and rate-limits. */
const TTL_MS = 60_000;

let lastGood: UsageResponse | null = null;
let lastResult: UsageResponse | null = null;
let lastAttemptAt = 0;

/** Current subscription usage, throttled and cached — safe to call per request. */
export async function getSubscriptionUsage(): Promise<UsageResponse> {
    const now = Date.now();
    if (lastResult && now - lastAttemptAt < TTL_MS) {
        return lastResult;
    }
    lastAttemptAt = now;

    const fresh = await fetchUsage();
    if (!fresh.error) {
        lastGood = fresh;
        lastResult = fresh;
    } else if (lastGood) {
        // Prefer the last good numbers over a blank meter, but say they're stale
        // and why the refresh failed.
        lastResult = { ...lastGood, stale: true, error: fresh.error };
    } else {
        lastResult = fresh;
    }
    return lastResult;
}

async function fetchUsage(): Promise<UsageResponse> {
    const fetchedAt = new Date().toISOString();

    let token: string | undefined;
    try {
        const creds = JSON.parse(await readFile(CREDENTIALS_PATH, "utf8"));
        token = creds?.claudeAiOauth?.accessToken;
    } catch {
        return { limits: [], fetchedAt, error: "Claude Code is not signed in on this machine — run `claude /login`." };
    }
    if (typeof token !== "string" || !token) {
        // API-key auth (or a token without a subscription) has no `/usage` data.
        return { limits: [], fetchedAt, error: "Usage is only available with a Claude subscription login (`claude /login`)." };
    }

    let res: Response;
    try {
        res = await fetch(ENDPOINT, {
            headers: {
                authorization: `Bearer ${token}`,
                "anthropic-beta": "oauth-2025-04-20"
            }
        });
    } catch (e) {
        return { limits: [], fetchedAt, error: `Could not reach the usage endpoint: ${errorMessage(e)}` };
    }

    if (res.status === 429) {
        return { limits: [], fetchedAt, error: "Anthropic is rate-limiting usage requests; showing the last known values." };
    }
    if (res.status === 401 || res.status === 403) {
        return { limits: [], fetchedAt, error: "Claude Code authorization was rejected — try `claude /login` again." };
    }
    if (!res.ok) {
        return { limits: [], fetchedAt, error: `Usage request failed (HTTP ${res.status}).` };
    }

    let raw: unknown;
    try {
        raw = await res.json();
    } catch {
        return { limits: [], fetchedAt, error: "The usage endpoint returned an unreadable response." };
    }

    return { limits: mapLimits(raw), fetchedAt };
}

/**
 * Normalize the endpoint's payload into our flat `UsageLimit[]`. The modern
 * shape is a `limits` array with pre-computed `percent`/`severity`/`resets_at`;
 * we fall back to the older flat `five_hour` field if that array is absent.
 */
function mapLimits(raw: unknown): UsageLimit[] {
    const root = raw as Record<string, any> | null;
    const list = Array.isArray(root?.limits) ? root!.limits : [];

    const limits: UsageLimit[] = list
        .filter((l: any) => l && typeof l.percent === "number")
        .map((l: any): UsageLimit => ({
            group: typeof l.group === "string" ? l.group
                : typeof l.kind === "string" ? l.kind
                    : "usage",
            percent: clampPercent(l.percent),
            severity: typeof l.severity === "string" ? l.severity : "normal",
            resetsAt: typeof l.resets_at === "string" ? l.resets_at : undefined,
            scopeLabel: typeof l?.scope?.model?.display_name === "string" ? l.scope.model.display_name : undefined,
            isActive: l?.is_active === true
        }));

    if (limits.length > 0) {
        return limits;
    }

    // Older shape: a single flat 5-hour bucket.
    const fiveHour = root?.five_hour;
    if (fiveHour && typeof fiveHour.utilization === "number") {
        return [{
            group: "session",
            percent: clampPercent(fiveHour.utilization),
            severity: "normal",
            resetsAt: typeof fiveHour.resets_at === "string" ? fiveHour.resets_at : undefined,
            isActive: true
        }];
    }

    return [];
}

function clampPercent(n: number): number {
    return Math.max(0, Math.min(100, Math.round(n)));
}
