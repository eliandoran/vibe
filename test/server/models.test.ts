import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_HOME_DIR } from "../setup/server.ts";

const CLAUDE_DIR = join(TEST_HOME_DIR, ".claude");
const CREDENTIALS_PATH = join(CLAUDE_DIR, ".credentials.json");
const OAUTH_TOKEN = "oauth-token-abc";

// The module resolves the credentials path from `homedir()` at import time, and
// the sandbox pins HOME for the whole file — so writing the real file here is
// what the module actually reads.
async function writeCredentials(content: string | object): Promise<void> {
    await mkdir(CLAUDE_DIR, { recursive: true });
    await writeFile(CREDENTIALS_PATH, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

const signIn = () => writeCredentials({ claudeAiOauth: { accessToken: OAUTH_TOKEN } });

interface ApiModel {
    id: string;
    display_name?: string;
    created_at?: string;
}

interface Page {
    data?: ApiModel[];
    has_more?: boolean;
    last_id?: string;
}

function page(body: Page, init: { ok?: boolean; status?: number } = {}): Response {
    return {
        ok: init.ok ?? true,
        status: init.status ?? 200,
        json: async () => body
    } as unknown as Response;
}

/** Module-level cache and TTL clock are per-import, so every test gets a fresh copy. */
async function loadModels(): Promise<typeof import("../../server/models.ts")> {
    vi.resetModules();
    return await import("../../server/models.ts");
}

let fetchMock: ReturnType<typeof vi.fn>;

/** Every request the module made, as plain URL strings. */
const requestedUrls = (): string[] => fetchMock.mock.calls.map(call => String(call[0]));

const headersOf = (call: number): Record<string, string> =>
    (fetchMock.mock.calls[call]![1] as RequestInit).headers as Record<string, string>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    delete process.env.ANTHROPIC_API_KEY;
    await rm(CLAUDE_DIR, { recursive: true, force: true });
});

describe("getModels: credentials", () => {
    it("prefers the stored OAuth token over ANTHROPIC_API_KEY", async () => {
        await signIn();
        process.env.ANTHROPIC_API_KEY = "sk-ant-key";
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModels } = await loadModels();
        await getModels();

        expect(headersOf(0)).toEqual({
            "anthropic-version": "2023-06-01",
            authorization: `Bearer ${OAUTH_TOKEN}`,
            "anthropic-beta": "oauth-2025-04-20"
        });
        expect(requestedUrls()).toEqual(["https://api.anthropic.com/v1/models?limit=100"]);
    });

    it("uses ANTHROPIC_API_KEY when there is no credentials file", async () => {
        process.env.ANTHROPIC_API_KEY = "sk-ant-key";
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModels } = await loadModels();
        await getModels();

        expect(headersOf(0)).toEqual({ "anthropic-version": "2023-06-01", "x-api-key": "sk-ant-key" });
    });

    it("uses ANTHROPIC_API_KEY when the credentials file is corrupt", async () => {
        await writeCredentials("{ not json");
        process.env.ANTHROPIC_API_KEY = "sk-ant-key";
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModels } = await loadModels();
        await getModels();

        expect(headersOf(0)["x-api-key"]).toBe("sk-ant-key");
    });

    it("uses ANTHROPIC_API_KEY when the credentials hold no OAuth token", async () => {
        await writeCredentials({ claudeAiOauth: { accessToken: "" } });
        process.env.ANTHROPIC_API_KEY = "sk-ant-key";
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModels } = await loadModels();
        await getModels();

        expect(headersOf(0)["x-api-key"]).toBe("sk-ant-key");
    });

    it("serves the static fallback without contacting the API when no credentials exist", async () => {
        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([
            { id: "claude-fable-5", name: "Claude Fable 5" },
            { id: "claude-opus-5", name: "Claude Opus 5" },
            { id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true },
            { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" }
        ]);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("getModels: curation", () => {
    beforeEach(signIn);

    it("keeps the newest model of each family in picker order", async () => {
        fetchMock.mockResolvedValue(page({
            data: [
                { id: "claude-sonnet-4-20250101", display_name: "Claude Sonnet 4", created_at: "2025-01-01T00:00:00Z" },
                { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5", created_at: "2025-10-01T00:00:00Z" },
                { id: "claude-opus-5-20260201", display_name: "Claude Opus 5", created_at: "2026-02-01T00:00:00Z" },
                { id: "claude-sonnet-5-20260301", display_name: "Claude Sonnet 5", created_at: "2026-03-01T00:00:00Z" },
                { id: "claude-fable-5-20260401", display_name: "Claude Fable 5", created_at: "2026-04-01T00:00:00Z" },
                { id: "claude-opus-4-1-20250805", display_name: "Claude Opus 4.1", created_at: "2025-08-05T00:00:00Z" }
            ]
        }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([
            { id: "claude-fable-5-20260401", name: "Claude Fable 5" },
            { id: "claude-opus-5-20260201", name: "Claude Opus 5" },
            { id: "claude-sonnet-5-20260301", name: "Claude Sonnet 5", isDefault: true },
            { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" }
        ]);
    });

    it("sorts models without a created_at behind dated ones", async () => {
        fetchMock.mockResolvedValue(page({
            data: [
                { id: "claude-sonnet-undated", display_name: "Undated Sonnet" },
                { id: "claude-sonnet-5-20260301", display_name: "Claude Sonnet 5", created_at: "2026-03-01T00:00:00Z" }
            ]
        }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([{ id: "claude-sonnet-5-20260301", name: "Claude Sonnet 5", isDefault: true }]);
    });

    it("skips families the API did not return", async () => {
        fetchMock.mockResolvedValue(page({
            data: [
                { id: "claude-sonnet-5", display_name: "Claude Sonnet 5", created_at: "2026-03-01T00:00:00Z" },
                { id: "claude-haiku-5", display_name: "Claude Haiku 5", created_at: "2026-03-01T00:00:00Z" }
            ]
        }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([
            { id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true },
            { id: "claude-haiku-5", name: "Claude Haiku 5" }
        ]);
    });

    it("names a model after its id when the API omits display_name", async () => {
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", created_at: "2026-03-01T00:00:00Z" }] }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([{ id: "claude-sonnet-5", name: "claude-sonnet-5", isDefault: true }]);
    });

    it("promotes the first curated model when the default family is missing", async () => {
        fetchMock.mockResolvedValue(page({
            data: [
                { id: "claude-opus-5", display_name: "Claude Opus 5", created_at: "2026-02-01T00:00:00Z" },
                { id: "claude-haiku-5", display_name: "Claude Haiku 5", created_at: "2026-02-01T00:00:00Z" }
            ]
        }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([
            { id: "claude-opus-5", name: "Claude Opus 5", isDefault: true },
            { id: "claude-haiku-5", name: "Claude Haiku 5" }
        ]);
    });

    it("serves the static fallback when the response holds no known family", async () => {
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-2.1", display_name: "Claude 2.1" }] }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual(expect.arrayContaining([
            { id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true }
        ]));
    });
});

describe("getModels: pagination", () => {
    beforeEach(signIn);

    it("follows has_more/last_id and passes the cursor as after_id", async () => {
        fetchMock
            .mockResolvedValueOnce(page({
                data: [{ id: "claude-opus-5", display_name: "Claude Opus 5", created_at: "2026-02-01T00:00:00Z" }],
                has_more: true,
                last_id: "claude-opus-5"
            }))
            .mockResolvedValueOnce(page({
                data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5", created_at: "2026-03-01T00:00:00Z" }]
            }));

        const { getModels } = await loadModels();
        const models = await getModels();

        expect(requestedUrls()).toEqual([
            "https://api.anthropic.com/v1/models?limit=100",
            "https://api.anthropic.com/v1/models?limit=100&after_id=claude-opus-5"
        ]);
        expect(models.map(m => m.id)).toEqual(["claude-opus-5", "claude-sonnet-5"]);
    });

    it("stops paging when has_more is set but last_id is missing", async () => {
        fetchMock.mockResolvedValue(page({
            data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
            has_more: true
        }));

        const { getModels } = await loadModels();
        await getModels();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("ignores a page whose body has no data array", async () => {
        fetchMock
            .mockResolvedValueOnce(page({
                data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
                has_more: true,
                last_id: "claude-sonnet-5"
            }))
            .mockResolvedValueOnce(page({ has_more: false }));

        const { getModels } = await loadModels();

        expect(await getModels()).toEqual([{ id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true }]);
    });

    it("gives up after ten pages", async () => {
        fetchMock.mockResolvedValue(page({
            data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
            has_more: true,
            last_id: "cursor"
        }));

        const { getModels } = await loadModels();
        await getModels();

        expect(fetchMock).toHaveBeenCalledTimes(10);
    });
});

describe("getModels: caching and failure", () => {
    beforeEach(signIn);

    const live = (id: string, name: string): Response =>
        page({ data: [{ id, display_name: name, created_at: "2026-03-01T00:00:00Z" }] });

    it("serves the cached list for an hour", async () => {
        fetchMock.mockResolvedValue(live("claude-sonnet-5", "Claude Sonnet 5"));

        const { getModels } = await loadModels();
        const first = await getModels();
        const second = await getModels();

        expect(second).toEqual(first);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("refetches once the TTL has elapsed", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
        fetchMock
            .mockResolvedValueOnce(live("claude-sonnet-5", "Claude Sonnet 5"))
            .mockResolvedValueOnce(live("claude-sonnet-6", "Claude Sonnet 6"));

        const { getModels } = await loadModels();
        await getModels();
        vi.setSystemTime(new Date("2026-03-01T01:00:01Z"));
        const refreshed = await getModels();

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(refreshed).toEqual([{ id: "claude-sonnet-6", name: "Claude Sonnet 6", isDefault: true }]);
    });

    it("serves the static fallback when the API returns an error status", async () => {
        fetchMock.mockResolvedValue(page({}, { ok: false, status: 500 }));

        const { getModels } = await loadModels();

        expect((await getModels()).map(m => m.id)).toContain("claude-sonnet-5");
    });

    it("serves the static fallback when the request throws", async () => {
        fetchMock.mockRejectedValue(new Error("offline"));

        const { getModels } = await loadModels();

        expect((await getModels()).map(m => m.id)).toContain("claude-haiku-4-5-20251001");
    });

    it("keeps serving the last good list across a failed refresh", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
        fetchMock
            .mockResolvedValueOnce(live("claude-sonnet-5-20260301", "Claude Sonnet 5"))
            .mockRejectedValueOnce(new Error("offline"));

        const { getModels } = await loadModels();
        const good = await getModels();
        vi.setSystemTime(new Date("2026-03-01T01:00:01Z"));

        expect(await getModels()).toEqual(good);
        expect(good).toEqual([{ id: "claude-sonnet-5-20260301", name: "Claude Sonnet 5", isDefault: true }]);
    });
});

describe("getDefaultModelId", () => {
    beforeEach(signIn);

    it("returns the id of the model flagged as default", async () => {
        fetchMock.mockResolvedValue(page({
            data: [
                { id: "claude-opus-5", display_name: "Claude Opus 5", created_at: "2026-02-01T00:00:00Z" },
                { id: "claude-sonnet-5", display_name: "Claude Sonnet 5", created_at: "2026-03-01T00:00:00Z" }
            ]
        }));

        const { getDefaultModelId } = await loadModels();

        expect(await getDefaultModelId()).toBe("claude-sonnet-5");
    });

    it("uses the promoted default when the default family is absent", async () => {
        // No Sonnet in the catalog, so curation promotes the first entry — and
        // that is what a turn without an explicit model runs on.
        fetchMock.mockResolvedValue(page({
            data: [{ id: "claude-opus-5", display_name: "Claude Opus 5", created_at: "2026-02-01T00:00:00Z" }]
        }));

        const { getDefaultModelId } = await loadModels();

        expect(await getDefaultModelId()).toBe("claude-opus-5");
    });

    it("falls back to the static list's default when the API is unreachable", async () => {
        fetchMock.mockRejectedValue(new Error("offline"));

        const { getDefaultModelId } = await loadModels();

        expect(await getDefaultModelId()).toBe("claude-sonnet-5");
    });
});

describe("getModelName", () => {
    beforeEach(signIn);

    it("returns undefined when no id is given", async () => {
        const { getModelName } = await loadModels();

        expect(await getModelName(undefined)).toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns the display name of a known model", async () => {
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModelName } = await loadModels();

        expect(await getModelName("claude-sonnet-5")).toBe("Claude Sonnet 5");
    });

    it("returns the id itself for a model that is not in the list", async () => {
        fetchMock.mockResolvedValue(page({ data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] }));

        const { getModelName } = await loadModels();

        expect(await getModelName("claude-opus-3")).toBe("claude-opus-3");
    });
});
