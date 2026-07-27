import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_HOME_DIR } from "../setup/server.ts";

const CLAUDE_DIR = join(TEST_HOME_DIR, ".claude");
const CREDENTIALS_PATH = join(CLAUDE_DIR, ".credentials.json");
const OAUTH_TOKEN = "oauth-token-xyz";

// The module resolves the credentials path from `homedir()` at import time, and
// the sandbox pins HOME for the whole file — so writing the real file here is
// what the module actually reads.
async function writeCredentials(content: string | object): Promise<void> {
    await mkdir(CLAUDE_DIR, { recursive: true });
    await writeFile(CREDENTIALS_PATH, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

const signIn = () => writeCredentials({ claudeAiOauth: { accessToken: OAUTH_TOKEN } });

function response(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
    return {
        ok: init.ok ?? true,
        status: init.status ?? 200,
        json: async () => body
    } as unknown as Response;
}

const failingBody = (): Response => ({
    ok: true,
    status: 200,
    json: async () => {
        throw new SyntaxError("Unexpected token <");
    }
} as unknown as Response);

/** Throttle state and last-good payload are per-import, so every test gets a fresh copy. */
async function loadUsage(): Promise<typeof import("../../server/usage.ts")> {
    vi.resetModules();
    return await import("../../server/usage.ts");
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await rm(CLAUDE_DIR, { recursive: true, force: true });
});

describe("getSubscriptionUsage: credentials", () => {
    it("reports that Claude Code is not signed in when there is no credentials file", async () => {
        const { getSubscriptionUsage } = await loadUsage();

        expect(await getSubscriptionUsage()).toMatchObject({
            limits: [],
            error: "Claude Code is not signed in on this machine — run `claude /login`."
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("reports that Claude Code is not signed in when the credentials file is corrupt", async () => {
        await writeCredentials("{ not json");

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toContain("not signed in");
    });

    it("reports a subscription-only feature when the credentials hold no token", async () => {
        await writeCredentials({ claudeAiOauth: {} });

        const { getSubscriptionUsage } = await loadUsage();

        expect(await getSubscriptionUsage()).toMatchObject({
            limits: [],
            error: "Usage is only available with a Claude subscription login (`claude /login`)."
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("reports a subscription-only feature when the stored token is empty", async () => {
        await writeCredentials({ claudeAiOauth: { accessToken: "" } });

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toContain("Claude subscription login");
    });

    it("sends the stored token as an OAuth bearer to the usage endpoint", async () => {
        await signIn();
        fetchMock.mockResolvedValue(response({ limits: [] }));

        const { getSubscriptionUsage } = await loadUsage();
        await getSubscriptionUsage();

        expect(fetchMock).toHaveBeenCalledWith("https://api.anthropic.com/api/oauth/usage", {
            headers: {
                authorization: `Bearer ${OAUTH_TOKEN}`,
                "anthropic-beta": "oauth-2025-04-20"
            }
        });
    });
});

describe("getSubscriptionUsage: request failures", () => {
    beforeEach(signIn);

    it("reports the error message when the request throws", async () => {
        fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

        const { getSubscriptionUsage } = await loadUsage();

        expect(await getSubscriptionUsage()).toMatchObject({
            limits: [],
            error: "Could not reach the usage endpoint: ECONNREFUSED"
        });
    });

    it("stringifies a thrown non-Error", async () => {
        fetchMock.mockRejectedValue("socket hang up");

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toBe("Could not reach the usage endpoint: socket hang up");
    });

    it("explains a 429 as rate limiting", async () => {
        fetchMock.mockResolvedValue(response({}, { ok: false, status: 429 }));

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toBe(
            "Anthropic is rate-limiting usage requests; showing the last known values."
        );
    });

    it("asks the user to sign in again on a 401", async () => {
        fetchMock.mockResolvedValue(response({}, { ok: false, status: 401 }));

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toBe(
            "Claude Code authorization was rejected — try `claude /login` again."
        );
    });

    it("asks the user to sign in again on a 403", async () => {
        fetchMock.mockResolvedValue(response({}, { ok: false, status: 403 }));

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toContain("authorization was rejected");
    });

    it("reports the status code for any other failure", async () => {
        fetchMock.mockResolvedValue(response({}, { ok: false, status: 503 }));

        const { getSubscriptionUsage } = await loadUsage();

        expect((await getSubscriptionUsage()).error).toBe("Usage request failed (HTTP 503).");
    });

    it("reports an unreadable response when the body is not JSON", async () => {
        fetchMock.mockResolvedValue(failingBody());

        const { getSubscriptionUsage } = await loadUsage();

        expect(await getSubscriptionUsage()).toMatchObject({
            limits: [],
            error: "The usage endpoint returned an unreadable response."
        });
    });
});

describe("getSubscriptionUsage: limit mapping", () => {
    beforeEach(signIn);

    async function usageFor(body: unknown) {
        fetchMock.mockResolvedValue(response(body));
        const { getSubscriptionUsage } = await loadUsage();
        return await getSubscriptionUsage();
    }

    it("maps a fully populated limit", async () => {
        const usage = await usageFor({
            limits: [{
                group: "weekly",
                percent: 42,
                severity: "warning",
                resets_at: "2026-08-01T00:00:00Z",
                scope: { model: { display_name: "Fable" } },
                is_active: true
            }]
        });

        expect(usage.error).toBeUndefined();
        expect(usage.limits).toEqual([{
            group: "weekly",
            percent: 42,
            severity: "warning",
            resetsAt: "2026-08-01T00:00:00Z",
            scopeLabel: "Fable",
            isActive: true
        }]);
        expect(Date.parse(usage.fetchedAt)).not.toBeNaN();
    });

    it("falls back to kind, then to a generic group name", async () => {
        const usage = await usageFor({
            limits: [
                { kind: "session", percent: 10 },
                { percent: 20 }
            ]
        });

        expect(usage.limits.map(l => l.group)).toEqual(["session", "usage"]);
    });

    it("defaults severity, resetsAt, scopeLabel and isActive when absent", async () => {
        const usage = await usageFor({ limits: [{ group: "session", percent: 5, scope: {}, is_active: "yes" }] });

        expect(usage.limits).toEqual([{
            group: "session",
            percent: 5,
            severity: "normal",
            resetsAt: undefined,
            scopeLabel: undefined,
            isActive: false
        }]);
    });

    it("drops entries that are not objects with a numeric percent", async () => {
        const usage = await usageFor({
            limits: [null, { percent: "80" }, { group: "session", percent: 80 }]
        });

        expect(usage.limits).toEqual([
            { group: "session", percent: 80, severity: "normal", resetsAt: undefined, scopeLabel: undefined, isActive: false }
        ]);
    });

    it("rounds and clamps the percent into 0–100", async () => {
        const usage = await usageFor({
            limits: [{ percent: -5 }, { percent: 150 }, { percent: 42.6 }]
        });

        expect(usage.limits.map(l => l.percent)).toEqual([0, 100, 43]);
    });

    it("maps the legacy flat five_hour bucket", async () => {
        const usage = await usageFor({ five_hour: { utilization: 55.5, resets_at: "2026-08-01T00:00:00Z" } });

        expect(usage.limits).toEqual([{
            group: "session",
            percent: 56,
            severity: "normal",
            resetsAt: "2026-08-01T00:00:00Z",
            isActive: true
        }]);
    });

    it("maps a legacy five_hour bucket without a reset time", async () => {
        const usage = await usageFor({ limits: [{ percent: null }], five_hour: { utilization: 12 } });

        expect(usage.limits).toEqual([{
            group: "session",
            percent: 12,
            severity: "normal",
            resetsAt: undefined,
            isActive: true
        }]);
    });

    it("returns no limits when five_hour carries no utilization", async () => {
        const usage = await usageFor({ five_hour: { resets_at: "2026-08-01T00:00:00Z" } });

        expect(usage.limits).toEqual([]);
    });

    it("returns no limits for a payload matching neither shape", async () => {
        expect((await usageFor({ something_else: true })).limits).toEqual([]);
    });

    it("returns no limits for a null payload", async () => {
        expect((await usageFor(null)).limits).toEqual([]);
    });
});

describe("getSubscriptionUsage: throttling", () => {
    beforeEach(signIn);

    it("serves the cached result inside the TTL", async () => {
        fetchMock.mockResolvedValue(response({ limits: [{ group: "session", percent: 10 }] }));

        const { getSubscriptionUsage } = await loadUsage();
        const first = await getSubscriptionUsage();
        const second = await getSubscriptionUsage();

        expect(second).toBe(first);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("throttles failures too, so a 429 is not hammered", async () => {
        fetchMock.mockResolvedValue(response({}, { ok: false, status: 429 }));

        const { getSubscriptionUsage } = await loadUsage();
        await getSubscriptionUsage();
        await getSubscriptionUsage();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("serves the last good limits flagged stale when a refresh fails", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-07-26T10:00:00Z"));
        fetchMock
            .mockResolvedValueOnce(response({ limits: [{ group: "session", percent: 10, is_active: true }] }))
            .mockResolvedValueOnce(response({}, { ok: false, status: 429 }));

        const { getSubscriptionUsage } = await loadUsage();
        const good = await getSubscriptionUsage();
        vi.setSystemTime(new Date("2026-07-26T10:01:01Z"));
        const stale = await getSubscriptionUsage();

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(stale).toEqual({
            limits: good.limits,
            fetchedAt: good.fetchedAt,
            stale: true,
            error: "Anthropic is rate-limiting usage requests; showing the last known values."
        });
    });
});
