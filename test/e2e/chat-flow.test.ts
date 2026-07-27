/**
 * End-to-end: a real listening server, real chat files on disk, a real git
 * repository and a real worktree, driven over HTTP exactly as the browser
 * client drives it.
 *
 * The only fake is the agent itself — there is no Claude Code CLI (nor an
 * authenticated account) in CI, so `runTurn` is replaced by a scripted stream
 * that also *writes a file into the chat's worktree*, the way a real turn
 * would. Everything downstream of that — persistence, the diff panel, the
 * commit log, worktree teardown — is the real implementation.
 */

import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { ChatSummary, CommitLogResponse, DiffResponse, StoredChat, StreamChunk } from "../../shared/protocol.ts";
import { commitFile, git, initRepo } from "../helpers/git.ts";
import { TEST_DATA_DIR, TEST_WORKSPACE_DIR } from "../setup/server.ts";

/** The file the scripted "agent" writes during its turn. */
const AGENT_FILE = "NOTES.md";

vi.mock("../../server/agent.ts", () => ({
    runTurn: vi.fn(),
    hashTranscript: vi.fn(() => "hash")
}));

// The preview proxy binds a port per workspace; the chat flow never needs it.
vi.mock("../../server/preview.ts", () => ({
    ensurePreviewProxy: vi.fn(async () => 41999),
    closePreviewProxy: vi.fn(async () => {}),
    startPreviewProxy: vi.fn()
}));

vi.mock("../../server/models.ts", () => ({
    getModels: vi.fn(async () => [{ id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true }]),
    getDefaultModelId: vi.fn(async () => "claude-sonnet-5"),
    getModelName: vi.fn(async (id: string) => id)
}));

vi.mock("../../server/usage.ts", () => ({
    getSubscriptionUsage: vi.fn(async () => ({ limits: [], fetchedAt: "2026-01-01T00:00:00.000Z" }))
}));

const { startServer } = await import("../../server/bootstrap.ts");
const { runTurn } = await import("../../server/agent.ts");

let baseUrl: string;
let server: ReturnType<typeof startServer>;

/** Fetch JSON from the running server. */
async function api<T>(pathname: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${baseUrl}${pathname}`, {
        ...init,
        headers: { "Content-Type": "application/json", ...init?.headers }
    });
    if (!response.ok) {
        throw new Error(`${init?.method ?? "GET"} ${pathname} → ${response.status}: ${await response.text()}`);
    }
    return await response.json() as T;
}

/** Consume the SSE stream of one turn, returning the chunks it delivered. */
async function streamTurn(chatId: string, content: string): Promise<StreamChunk[]> {
    const response = await fetch(`${baseUrl}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content }], chatId })
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const body = await response.text();
    return body
        .split("\n")
        .filter(line => line.startsWith("data: "))
        .map(line => JSON.parse(line.slice(6)) as StreamChunk);
}

beforeAll(async () => {
    await initRepo(TEST_WORKSPACE_DIR);
    await commitFile(TEST_WORKSPACE_DIR, "README.md", "# demo\n", "initial commit");

    vi.mocked(runTurn).mockImplementation(async function* (messages, config) {
        // A real turn edits the workspace; do the same so the diff and commit
        // routes have something true to report.
        fs.writeFileSync(path.join(config.cwd!, AGENT_FILE), `answering: ${messages[0].content}\n`);
        yield { type: "thinking", content: "considering the request" };
        yield { type: "text", content: "Wrote " };
        yield { type: "text", content: AGENT_FILE };
        yield { type: "tool_use", toolCallId: "t1", toolName: "Write", toolInput: { file_path: AGENT_FILE } };
        yield { type: "tool_result", toolCallId: "t1", toolName: "Write", result: "ok" };
        yield { type: "usage", usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20, model: "Claude Sonnet 5" } };
        yield { type: "done" };
    });

    server = startServer(0);
    await vi.waitFor(() => expect(server.listening).toBe(true));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

describe("a worktree chat, start to finish", () => {
    let chat: StoredChat;

    it("creates the chat with its own worktree checked out", async () => {
        chat = await api<StoredChat>("/api/chats", {
            method: "POST",
            body: JSON.stringify({ workspace: { kind: "worktree" }, model: "claude-sonnet-5", effort: "high" })
        });

        expect(chat.workspace).toMatchObject({ kind: "worktree", repo: TEST_WORKSPACE_DIR, branch: `vibe/${chat.id}` });
        expect(fs.existsSync(path.join(chat.workspace!.path, "README.md"))).toBe(true);
        // The worktree is a checkout of the repo, on its own branch.
        expect((await git(chat.workspace!.path, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(`vibe/${chat.id}`);
    });

    it("streams a turn and persists it as it goes", async () => {
        const chunks = await streamTurn(chat.id, "Please write some notes");

        expect(chunks.at(-1)).toEqual({ type: "done" });
        expect(chunks.map(c => c.type)).toEqual([
            "thinking", "text", "text", "tool_use", "tool_result", "usage", "done"
        ]);

        const stored = await api<StoredChat>(`/api/chats/${chat.id}`);
        expect(stored.title).toBe("Please write some notes");
        expect(stored.messages[0]).toEqual({ role: "user", content: "Please write some notes" });
        // Text arriving as two deltas must land as one coalesced block.
        expect(stored.messages[1].content).toEqual([
            { type: "thinking", content: "considering the request" },
            { type: "text", content: `Wrote ${AGENT_FILE}` },
            { type: "tool_call", toolCallId: "t1", toolName: "Write", inputJson: JSON.stringify({ file_path: AGENT_FILE }, null, 2), result: "ok" }
        ]);
        expect(stored.messages[1].usage).toMatchObject({ totalTokens: 20 });
        expect(stored.generating).toBe(false);
    });

    it("shows the turn's edit in the chat's own diff, not the shared workspace's", async () => {
        const scoped = await api<DiffResponse>(`/api/diff?chatId=${chat.id}`);
        expect(scoped.files.map(f => f.path)).toEqual([AGENT_FILE]);
        expect(scoped.files[0]).toMatchObject({ status: "untracked", additions: 1 });

        const shared = await api<DiffResponse>("/api/diff");
        expect(shared.files).toEqual([]);
    });

    it("reports the worktree's branch and history", async () => {
        const log = await api<CommitLogResponse>(`/api/commits?chatId=${chat.id}`);
        expect(log).toMatchObject({ isRepo: true, branch: `vibe/${chat.id}` });
        expect(log.commits.map(c => c.subject)).toEqual(["initial commit"]);
    });

    it("lists the chat alongside the shared-workspace ones", async () => {
        const shared = await api<StoredChat>("/api/chats", { method: "POST", body: JSON.stringify({ title: "Shared work" }) });
        const { chats } = await api<{ chats: ChatSummary[] }>("/api/chats");

        expect(chats.map(c => c.id)).toEqual(expect.arrayContaining([chat.id, shared.id]));
        expect(chats.find(c => c.id === chat.id)?.workspace?.kind).toBe("worktree");
        expect(chats.find(c => c.id === shared.id)?.workspace).toBeUndefined();
    });

    it("removes the checkout on delete but keeps the branch's commits", async () => {
        await api(`/api/chats/${chat.id}`, { method: "DELETE" });

        expect(fs.existsSync(chat.workspace!.path)).toBe(false);
        expect(fs.existsSync(path.join(TEST_DATA_DIR, "chats", `${chat.id}.json`))).toBe(false);
        // The branch survives, so committed work is not lost with the chat.
        expect(await git(TEST_WORKSPACE_DIR, "rev-parse", "--verify", `vibe/${chat.id}`)).toBeTruthy();
    });
});

describe("a second turn in the same chat", () => {
    it("resumes the transcript the client sends back", async () => {
        const chat = await api<StoredChat>("/api/chats", { method: "POST", body: JSON.stringify({}) });

        await streamTurn(chat.id, "first question");
        await streamTurn(chat.id, "second question");

        const stored = await api<StoredChat>(`/api/chats/${chat.id}`);
        expect(stored.messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
        // The title is taken from the first message only.
        expect(stored.title).toBe("first question");
    });
});
