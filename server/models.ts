/**
 * The selectable model list for the picker.
 *
 * Sourced live from Anthropic's Models API (`GET /v1/models`) using the same
 * Claude subscription OAuth token `claude /login` stored on this machine (the
 * credential usage.ts also reads); an `ANTHROPIC_API_KEY` is used instead when
 * present. The raw list contains every model the account can reach — including
 * older snapshots — so we curate it to the newest model per family (Fable,
 * Opus, Sonnet, Haiku), mirroring Claude Code's own `/model` picker. A new
 * version (e.g. Opus 4.8 → Opus 5) is picked up automatically; only a brand-new
 * *family* needs a code change.
 *
 * Everything is best-effort: the result is cached for TTL_MS, the last good
 * list is served across a failed refresh, and a static fallback covers the
 * cold-start-with-no-credentials case so the picker is never empty.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelOption } from "../shared/protocol.ts";

const MODELS_URL = "https://api.anthropic.com/v1/models";
const CREDENTIALS_PATH = join(homedir(), ".claude", ".credentials.json");
/** The model catalog changes rarely; this both freshens and rate-limits. */
const TTL_MS = 60 * 60_000; // 1 hour

/**
 * Families to surface, in picker order. The newest model whose id starts with
 * the prefix wins. `default: true` marks the family whose newest model is the
 * picker default (Sonnet — the speed/cost balance, matching the prior list).
 * Add a row here only when a genuinely new family appears; version bumps within
 * a family are picked up automatically.
 */
const FAMILIES: { prefix: string; default?: boolean }[] = [
    { prefix: "claude-fable-" },
    { prefix: "claude-opus-" },
    { prefix: "claude-sonnet-", default: true },
    { prefix: "claude-haiku-" }
];

/**
 * Last-resort list if the API has never been reached (offline cold start, or
 * no usable credentials). A hand-kept safety net — the live list supersedes it
 * whenever the fetch succeeds.
 */
const FALLBACK_MODELS: ModelOption[] = [
    { id: "claude-fable-5", name: "Claude Fable 5" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true },
    { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" }
];

interface ApiModel {
    id: string;
    display_name?: string;
    created_at?: string;
}

let cached: ModelOption[] | null = null;
let lastGood: ModelOption[] | null = null;
let fetchedAt = 0;

/** The curated model list — cached, best-effort, never empty. */
export async function getModels(): Promise<ModelOption[]> {
    const now = Date.now();
    if (cached && now - fetchedAt < TTL_MS) {
        return cached;
    }
    // Stamp the attempt up front so a persistent failure doesn't hit the API on
    // every call; a success below refreshes `cached` to the live list.
    fetchedAt = now;

    const live = await fetchCuratedModels();
    if (live && live.length > 0) {
        lastGood = live;
        cached = live;
    } else {
        // Refresh failed: prefer the last good list over the static fallback.
        cached = lastGood ?? FALLBACK_MODELS;
    }
    return cached;
}

/**
 * The id of the default model, for turns that don't specify one. Every list
 * `getModels` can return carries exactly one default — curation promotes an
 * entry when no family claimed it, and both fallback lists are flagged — so
 * there is always one to pick.
 */
export async function getDefaultModelId(): Promise<string> {
    return (await getModels()).find(m => m.isDefault)!.id;
}

/** Human-readable name for a model id, falling back to the id itself. */
export async function getModelName(id: string | undefined): Promise<string | undefined> {
    if (!id) {
        return undefined;
    }
    const models = await getModels();
    return models.find(m => m.id === id)?.name ?? id;
}

async function fetchCuratedModels(): Promise<ModelOption[] | null> {
    const auth = await resolveAuth();
    if (!auth) {
        return null;
    }

    let all: ApiModel[];
    try {
        all = await fetchAllModels(auth);
    } catch {
        return null;
    }

    // Newest first, so the first match per family is the current version.
    all.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));

    const curated: ModelOption[] = [];
    for (const family of FAMILIES) {
        const newest = all.find(m => m.id.startsWith(family.prefix));
        if (!newest) {
            continue;
        }
        curated.push({
            id: newest.id,
            name: newest.display_name ?? newest.id,
            ...(family.default ? { isDefault: true } : {})
        });
    }
    // If the default family was absent, promote the first entry so the client
    // always has a default to select.
    if (curated.length > 0 && !curated.some(m => m.isDefault)) {
        curated[0] = { ...curated[0], isDefault: true };
    }
    return curated.length > 0 ? curated : null;
}

/** Page through `/v1/models` (subscription lists are small, but be correct). */
async function fetchAllModels(auth: Auth): Promise<ApiModel[]> {
    const out: ApiModel[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
        const url = new URL(MODELS_URL);
        url.searchParams.set("limit", "100");
        if (after) {
            url.searchParams.set("after_id", after);
        }
        const res = await fetch(url, { headers: authHeaders(auth) });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const body = await res.json() as { data?: ApiModel[]; has_more?: boolean; last_id?: string };
        if (Array.isArray(body.data)) {
            out.push(...body.data);
        }
        if (!body.has_more || !body.last_id) {
            break;
        }
        after = body.last_id;
    }
    return out;
}

type Auth =
    | { kind: "oauth"; token: string }
    | { kind: "apiKey"; key: string };

function authHeaders(auth: Auth): Record<string, string> {
    const base = { "anthropic-version": "2023-06-01" };
    return auth.kind === "oauth"
        ? { ...base, authorization: `Bearer ${auth.token}`, "anthropic-beta": "oauth-2025-04-20" }
        : { ...base, "x-api-key": auth.key };
}

/**
 * Credentials for the Models API: the Claude subscription OAuth token that
 * `claude /login` stored (preferred — the same source usage.ts reads), else an
 * `ANTHROPIC_API_KEY` from the environment. Returns null when neither exists,
 * in which case the caller falls back to the static list.
 */
async function resolveAuth(): Promise<Auth | null> {
    try {
        const creds = JSON.parse(await readFile(CREDENTIALS_PATH, "utf8"));
        const token = creds?.claudeAiOauth?.accessToken;
        if (typeof token === "string" && token) {
            return { kind: "oauth", token };
        }
    } catch {
        // No credentials file (API-key auth, or not signed in) — try the env key.
    }
    const key = process.env.ANTHROPIC_API_KEY;
    return typeof key === "string" && key ? { kind: "apiKey", key } : null;
}
