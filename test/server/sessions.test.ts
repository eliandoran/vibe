import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionEntry } from "../../server/sessions.ts";
import { TEST_DATA_DIR } from "../setup/server.ts";

type Sessions = typeof import("../../server/sessions.ts");

const sessionsFile = path.join(TEST_DATA_DIR, "sessions.json");

const entry = (sessionId: string): SessionEntry => ({ sessionId, transcriptHash: `hash-${sessionId}` });

/** The module caches the map in module scope, so each case needs a fresh copy. */
async function freshSessions(): Promise<Sessions> {
    vi.resetModules();
    return await import("../../server/sessions.ts");
}

const readFile = (): Record<string, SessionEntry> => JSON.parse(fs.readFileSync(sessionsFile, "utf8"));

beforeEach(() => {
    fs.rmSync(sessionsFile, { recursive: true, force: true });
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("getSession", () => {
    it("returns undefined for a chat that has no mapping", async () => {
        const sessions = await freshSessions();
        expect(sessions.getSession("chat-1")).toBeUndefined();
    });

    it("returns the entry remembered for a chat", async () => {
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        expect(sessions.getSession("chat-1")).toEqual(entry("s1"));
    });

    it("reads mappings written by a previous server run", async () => {
        fs.writeFileSync(sessionsFile, JSON.stringify({ "chat-1": entry("s1") }));
        const sessions = await freshSessions();
        expect(sessions.getSession("chat-1")).toEqual(entry("s1"));
    });

    it("starts fresh when the mapping file is corrupt", async () => {
        fs.writeFileSync(sessionsFile, "}{ not json");
        const sessions = await freshSessions();
        expect(sessions.getSession("chat-1")).toBeUndefined();
        // The corrupt file must not block later writes.
        sessions.rememberSession("chat-1", entry("s1"));
        expect(readFile()).toEqual({ "chat-1": entry("s1") });
    });
});

describe("rememberSession", () => {
    it("persists the mapping to disk", async () => {
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        sessions.rememberSession("chat-2", entry("s2"));
        expect(readFile()).toEqual({ "chat-1": entry("s1"), "chat-2": entry("s2") });
    });

    it("replaces the entry when a chat gets a new session", async () => {
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        sessions.rememberSession("chat-1", entry("s2"));
        expect(sessions.getSession("chat-1")).toEqual(entry("s2"));
        expect(Object.keys(readFile())).toEqual(["chat-1"]);
    });

    it("evicts the oldest mapping once the cap of 500 is exceeded", async () => {
        const sessions = await freshSessions();
        for (let i = 0; i <= 500; i++) {
            sessions.rememberSession(`chat-${i}`, entry(`s${i}`));
        }
        expect(sessions.getSession("chat-0")).toBeUndefined();
        expect(sessions.getSession("chat-1")).toEqual(entry("s1"));
        expect(sessions.getSession("chat-500")).toEqual(entry("s500"));
        expect(Object.keys(readFile())).toHaveLength(500);
    });

    it("moves a re-remembered chat to the back of the eviction queue", async () => {
        const sessions = await freshSessions();
        for (let i = 0; i < 500; i++) {
            sessions.rememberSession(`chat-${i}`, entry(`s${i}`));
        }
        sessions.rememberSession("chat-0", entry("s0-refreshed"));
        sessions.rememberSession("chat-500", entry("s500"));
        expect(sessions.getSession("chat-0")).toEqual(entry("s0-refreshed"));
        expect(sessions.getSession("chat-1")).toBeUndefined();
    });

    it("logs and carries on when the mapping cannot be written", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        // A directory where the file belongs makes every write fail (EISDIR).
        fs.mkdirSync(sessionsFile);
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        expect(error).toHaveBeenCalledWith("[vibe] failed to persist session mappings:", expect.anything());
        // The in-memory mapping still serves the running process.
        expect(sessions.getSession("chat-1")).toEqual(entry("s1"));
    });
});

describe("forgetSession", () => {
    it("drops the mapping and rewrites the file", async () => {
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        sessions.rememberSession("chat-2", entry("s2"));
        sessions.forgetSession("chat-1");
        expect(sessions.getSession("chat-1")).toBeUndefined();
        expect(readFile()).toEqual({ "chat-2": entry("s2") });
    });

    it("does not rewrite the file when there was nothing to forget", async () => {
        const sessions = await freshSessions();
        sessions.rememberSession("chat-1", entry("s1"));
        // Removing the file makes any further persist observable.
        fs.rmSync(sessionsFile);
        sessions.forgetSession("chat-unknown");
        expect(fs.existsSync(sessionsFile)).toBe(false);
        expect(sessions.getSession("chat-1")).toEqual(entry("s1"));
    });
});
