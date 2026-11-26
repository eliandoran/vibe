import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleteChat, getChat, listChats, saveChat } from "../../server/store.ts";
import type { StoredChat } from "../../shared/protocol.ts";
import { TEST_DATA_DIR } from "../setup/server.ts";

const chatsDir = path.join(TEST_DATA_DIR, "chats");

function chat(id: string, overrides: Partial<StoredChat> = {}): StoredChat {
    return {
        id,
        title: `Chat ${id}`,
        updatedAt: "2026-01-01T00:00:00.000Z",
        messages: [{ role: "user", content: "hi" }],
        ...overrides
    };
}

beforeEach(() => {
    fs.rmSync(chatsDir, { recursive: true, force: true });
    fs.mkdirSync(chatsDir, { recursive: true });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("saveChat and getChat", () => {
    it("round-trips a stored chat", () => {
        const stored = chat("abc123", { model: "sonnet", effort: "high" });
        saveChat(stored);
        expect(getChat("abc123")).toEqual(stored);
    });

    it("writes one file named after the chat id, leaving no temp file behind", () => {
        saveChat(chat("abc123"));
        expect(fs.readdirSync(chatsDir)).toEqual(["abc123.json"]);
    });

    it("overwrites an existing chat in place", () => {
        saveChat(chat("abc123", { title: "First" }));
        saveChat(chat("abc123", { title: "Second" }));
        expect(getChat("abc123")?.title).toBe("Second");
        expect(fs.readdirSync(chatsDir)).toEqual(["abc123.json"]);
    });

    it("stores readable, indented JSON", () => {
        saveChat(chat("abc123"));
        const raw = fs.readFileSync(path.join(chatsDir, "abc123.json"), "utf8");
        expect(raw).toContain('\n  "id": "abc123"');
    });

    it("returns undefined for a chat that was never saved", () => {
        expect(getChat("missing")).toBeUndefined();
    });

    it("returns undefined for a corrupt chat file", () => {
        fs.writeFileSync(path.join(chatsDir, "broken.json"), "{ not json");
        expect(getChat("broken")).toBeUndefined();
    });
});

describe("chat id validation", () => {
    const invalid = ["", "../escape", "a/b", "with space", "dots.json", "x".repeat(65)];

    it.each(invalid)("rejects %j when saving", id => {
        expect(() => saveChat(chat(id))).toThrow(/Invalid chat id/);
    });

    it("accepts the full generated-id alphabet", () => {
        const id = "Abc_-019";
        saveChat(chat(id));
        expect(getChat(id)?.id).toBe(id);
    });

    it("reports an invalid id as a missing chat rather than throwing", () => {
        // getChat/deleteChat swallow the guard's error along with I/O failures.
        expect(getChat("../escape")).toBeUndefined();
        expect(deleteChat("../escape")).toBe(false);
    });
});

describe("deleteChat", () => {
    it("removes the chat file and reports success", () => {
        saveChat(chat("abc123"));
        expect(deleteChat("abc123")).toBe(true);
        expect(getChat("abc123")).toBeUndefined();
    });

    it("reports failure when the chat does not exist", () => {
        expect(deleteChat("abc123")).toBe(false);
    });
});

describe("listChats", () => {
    it("returns an empty list when no chats are stored", () => {
        expect(listChats()).toEqual([]);
    });

    it("summarizes each chat without its messages", () => {
        saveChat(chat("abc123", { title: "Only one" }));
        expect(listChats()).toEqual([{ id: "abc123", title: "Only one", updatedAt: "2026-01-01T00:00:00.000Z" }]);
    });

    it("includes the workspace only when the chat has one", () => {
        const workspace = { path: "/repo/wt", kind: "worktree" as const, repo: "/repo", branch: "vibe/withws" };
        saveChat(chat("withws", { workspace }));
        saveChat(chat("nows"));
        const byId = Object.fromEntries(listChats().map(summary => [summary.id, summary]));
        expect(byId.withws.workspace).toEqual(workspace);
        expect(byId.nows).not.toHaveProperty("workspace");
    });

    it("sorts chats by updatedAt, newest first", () => {
        saveChat(chat("older", { updatedAt: "2026-01-01T00:00:00.000Z" }));
        saveChat(chat("newest", { updatedAt: "2026-03-01T00:00:00.000Z" }));
        saveChat(chat("middle", { updatedAt: "2026-02-01T00:00:00.000Z" }));
        expect(listChats().map(summary => summary.id)).toEqual(["newest", "middle", "older"]);
    });

    it("ignores files that are not JSON chats", () => {
        saveChat(chat("abc123"));
        fs.writeFileSync(path.join(chatsDir, "notes.txt"), "scratch");
        fs.writeFileSync(path.join(chatsDir, "abc123.json.4242.tmp"), "half-written");
        expect(listChats().map(summary => summary.id)).toEqual(["abc123"]);
    });

    it("skips an unreadable chat file and logs it", () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        saveChat(chat("good"));
        fs.writeFileSync(path.join(chatsDir, "broken.json"), "{ not json");
        expect(listChats().map(summary => summary.id)).toEqual(["good"]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("broken.json"));
    });
});
