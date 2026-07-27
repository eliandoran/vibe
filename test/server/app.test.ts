/**
 * The HTTP surface: routing, status codes, validation and the wiring between
 * routes and the modules behind them.
 *
 * The collaborators that own processes, ports or the network (dev servers,
 * preview proxies, the model/usage APIs, the agent SDK) are mocked here — each
 * has its own suite. Chat storage, the repo registry and git are real, so the
 * routes are checked against the actual persistence and worktree behaviour.
 */

import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevServerStatus, StreamChunk } from "../../shared/protocol.ts";
import { commitAll, commitFile, initRepo } from "../helpers/git.ts";
import { TEST_DATA_DIR, TEST_WORKSPACE_DIR, sandboxDir } from "../setup/server.ts";

vi.mock("../../server/models.ts", () => ({
    getModels: vi.fn(async () => [{ id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true }]),
    getDefaultModelId: vi.fn(async () => "claude-sonnet-5"),
    getModelName: vi.fn(async (id: string) => id)
}));

vi.mock("../../server/usage.ts", () => ({
    getSubscriptionUsage: vi.fn(async () => ({ limits: [], fetchedAt: "2026-01-01T00:00:00.000Z" }))
}));

vi.mock("../../server/preview.ts", () => ({
    ensurePreviewProxy: vi.fn(async () => 41234),
    closePreviewProxy: vi.fn(async () => {}),
    startPreviewProxy: vi.fn()
}));

vi.mock("../../server/devserver.ts", () => ({
    getDevServerStatus: vi.fn(),
    getDevServerLogs: vi.fn(() => ({ lines: [], logPath: undefined })),
    startDevServer: vi.fn(),
    stopDevServer: vi.fn(async () => ({}) as DevServerStatus),
    restartDevServer: vi.fn(async () => ({}) as DevServerStatus),
    autostartDevServer: vi.fn(),
    stopAllDevServers: vi.fn(async () => {})
}));

// The runner is real (so the SSE plumbing is exercised end to end); only the
// agent behind it is faked.
vi.mock("../../server/agent.ts", () => ({
    runTurn: vi.fn(),
    hashTranscript: vi.fn(() => "hash")
}));

// Wrapping git keeps the real implementations while letting individual tests
// force the failure paths the routes translate into 500s.
vi.mock("../../server/git.ts", async importOriginal => {
    const actual = await importOriginal<typeof import("../../server/git.ts")>();
    return {
        ...actual,
        getWorkspaceDiff: vi.fn(actual.getWorkspaceDiff),
        getCommitLog: vi.fn(actual.getCommitLog),
        getCommitDiff: vi.fn(actual.getCommitDiff),
        readImageBlob: vi.fn(actual.readImageBlob)
    };
});

const { createApp } = await import("../../server/app.ts");
const { ensureDataDirs } = await import("../../server/config.ts");
const devserver = await import("../../server/devserver.ts");
const git = await import("../../server/git.ts");
const preview = await import("../../server/preview.ts");
const { runTurn } = await import("../../server/agent.ts");
const { getChat, saveChat } = await import("../../server/store.ts");
const { getSession, rememberSession } = await import("../../server/sessions.ts");

const app = createApp();

/** A dev-server status object with only the fields a test cares about set. */
function status(overrides: Partial<DevServerStatus> = {}): DevServerStatus {
    return { workspace: TEST_WORKSPACE_DIR, configured: false, state: "stopped", ...overrides };
}

/** An async iterable of chunks, as `runTurn` produces. */
async function* chunks(...items: StreamChunk[]): AsyncIterable<StreamChunk> {
    for (const item of items) {
        yield item;
    }
}

/** Create a chat through the API and return it. */
async function createChat(body: Record<string, unknown> = {}) {
    const response = await request(app).post("/api/chats").send(body).expect(200);
    return response.body;
}

beforeAll(async () => {
    ensureDataDirs();
    await initRepo(TEST_WORKSPACE_DIR);
    await commitFile(TEST_WORKSPACE_DIR, "README.md", "# workspace\n", "initial commit");
});

beforeEach(() => {
    vi.mocked(devserver.getDevServerStatus).mockReturnValue(status());
    vi.mocked(runTurn).mockImplementation(() => chunks({ type: "text", content: "hi" }, { type: "done" }));
});

afterEach(() => {
    // `reset`, not `clear`: implementations set by a test (a throwing
    // `startDevServer`, a canned log tail) would otherwise survive it and every
    // later test would silently run against them. Reset restores each mock to
    // the implementation its `vi.mock` factory gave it.
    vi.resetAllMocks();
    // Chats are files; clear them so counts in one test don't leak into the next.
    for (const file of fs.readdirSync(path.join(TEST_DATA_DIR, "chats"))) {
        fs.rmSync(path.join(TEST_DATA_DIR, "chats", file));
    }
    // The repo registry is a file too, and tests register throwaway repos —
    // including one whose checkout they then delete.
    fs.rmSync(path.join(TEST_DATA_DIR, "repos.json"), { force: true });
});

describe("GET /api/workspace", () => {
    it("reports the server's default workspace", async () => {
        const response = await request(app).get("/api/workspace").expect(200);
        expect(response.body).toEqual({ path: TEST_WORKSPACE_DIR });
    });
});

describe("repository registry routes", () => {
    it("lists the default workspace as the first repo", async () => {
        const response = await request(app).get("/api/repos").expect(200);
        expect(response.body.repos[0]).toMatchObject({ path: TEST_WORKSPACE_DIR, isDefault: true });
    });

    it("registers a repository and then deregisters it", async () => {
        const repo = sandboxDir("extra-repo");
        await initRepo(repo);

        const added = await request(app).post("/api/repos").send({ path: repo }).expect(200);
        expect(added.body.repos.map((r: { path: string }) => r.path)).toContain(repo);

        const removed = await request(app).delete("/api/repos").send({ path: repo }).expect(200);
        expect(removed.body.repos.map((r: { path: string }) => r.path)).not.toContain(repo);
    });

    it("rejects an add with no path", async () => {
        const response = await request(app).post("/api/repos").send({}).expect(400);
        expect(response.body).toEqual({ error: "path is required" });
    });

    it("rejects an add whose path is not a string", async () => {
        await request(app).post("/api/repos").send({ path: 42 }).expect(400);
    });

    it("rejects an add with no body at all", async () => {
        await request(app).post("/api/repos").expect(400);
    });

    it("reports why a path could not be registered", async () => {
        const notARepo = sandboxDir("not-a-repo");
        const response = await request(app).post("/api/repos").send({ path: notARepo }).expect(400);
        expect(response.body.error).toContain("Not a git repository");
    });

    it("rejects a delete with no path", async () => {
        const response = await request(app).delete("/api/repos").send({}).expect(400);
        expect(response.body).toEqual({ error: "path is required" });
    });

    it("rejects a delete with no body at all", async () => {
        await request(app).delete("/api/repos").expect(400);
    });

    it("reports why a path could not be deregistered", async () => {
        const response = await request(app).delete("/api/repos").send({ path: "/nope" }).expect(400);
        expect(response.body.error).toContain("Not a registered repository");
    });
});

describe("GET /api/fs", () => {
    it("lists a directory's subdirectories", async () => {
        const root = sandboxDir("browse");
        fs.mkdirSync(path.join(root, "child"));
        fs.writeFileSync(path.join(root, "file.txt"), "x");

        const response = await request(app).get("/api/fs").query({ path: root }).expect(200);
        expect(response.body.path).toBe(root);
        expect(response.body.entries).toEqual([{ name: "child", path: path.join(root, "child"), isRepo: false }]);
    });

    it("defaults to the home directory when no path is given", async () => {
        const response = await request(app).get("/api/fs").expect(200);
        expect(response.body.path).toBe(process.env.HOME);
    });

    it("reports an unreadable directory as a bad request", async () => {
        const response = await request(app).get("/api/fs").query({ path: "/no/such/dir" }).expect(400);
        expect(response.body.error).toContain("ENOENT");
    });
});

describe("GET /api/models and /api/usage", () => {
    it("returns the curated model list", async () => {
        const response = await request(app).get("/api/models").expect(200);
        expect(response.body.models).toEqual([{ id: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true }]);
    });

    it("returns the subscription usage payload", async () => {
        const response = await request(app).get("/api/usage").expect(200);
        expect(response.body).toEqual({ limits: [], fetchedAt: "2026-01-01T00:00:00.000Z" });
    });
});

describe("git review routes", () => {
    it("diffs the default workspace", async () => {
        fs.writeFileSync(path.join(TEST_WORKSPACE_DIR, "scratch.txt"), "hello\n");
        try {
            const response = await request(app).get("/api/diff").expect(200);
            expect(response.body.isRepo).toBe(true);
            expect(response.body.files.map((f: { path: string }) => f.path)).toContain("scratch.txt");
        } finally {
            // The workspace is shared with every later diff/commit test, so the
            // scratch file has to go even when an assertion above fails.
            fs.rmSync(path.join(TEST_WORKSPACE_DIR, "scratch.txt"));
        }
    });

    it("diffs a chat's own workspace when one is given", async () => {
        const other = sandboxDir("diff-repo");
        await initRepo(other);
        await commitFile(other, "a.txt", "a\n");
        fs.writeFileSync(path.join(other, "b.txt"), "b\n");
        saveChat({ id: "wsdiff", title: "t", updatedAt: "2026-01-01T00:00:00.000Z", messages: [], workspace: { path: other, kind: "shared" } });

        const response = await request(app).get("/api/diff").query({ chatId: "wsdiff" }).expect(200);
        expect(response.body.files.map((f: { path: string }) => f.path)).toEqual(["b.txt"]);
    });

    it("falls back to the shared workspace for an unknown chat id", async () => {
        const response = await request(app).get("/api/diff").query({ chatId: "does-not-exist" }).expect(200);
        expect(response.body.isRepo).toBe(true);
    });

    it("surfaces a diff failure as a 500", async () => {
        vi.mocked(git.getWorkspaceDiff).mockRejectedValueOnce(new Error("git exploded"));
        const response = await request(app).get("/api/diff").expect(500);
        expect(response.body).toEqual({ error: "git exploded" });
    });

    it("reports a non-Error rejection as a 500 too", async () => {
        vi.mocked(git.getWorkspaceDiff).mockRejectedValueOnce("plain string");
        const response = await request(app).get("/api/diff").expect(500);
        expect(response.body).toEqual({ error: "plain string" });
    });

    it("lists the branch's recent commits", async () => {
        const response = await request(app).get("/api/commits").expect(200);
        expect(response.body.branch).toBe("main");
        expect(response.body.commits[0].subject).toBe("initial commit");
    });

    it("surfaces a commit-log failure as a 500", async () => {
        vi.mocked(git.getCommitLog).mockRejectedValueOnce(new Error("log failed"));
        await request(app).get("/api/commits").expect(500);
    });

    it("returns the diff a commit introduced", async () => {
        const log = await request(app).get("/api/commits").expect(200);
        const hash = log.body.commits[0].hash;
        const response = await request(app).get(`/api/commits/${hash}/diff`).expect(200);
        expect(response.body.files.map((f: { path: string }) => f.path)).toEqual(["README.md"]);
    });

    it("surfaces a commit-diff failure as a 500", async () => {
        vi.mocked(git.getCommitDiff).mockRejectedValueOnce(new Error("bad rev"));
        await request(app).get("/api/commits/abc123/diff").expect(500);
    });
});

describe("GET /api/diff/blob", () => {
    const committedPng = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    // Deliberately different bytes, so a response can only match one of the two
    // sides — reading the wrong one cannot pass.
    const editedPng = Buffer.from("89504e470d0a1a0a0000000d4948445200", "hex");

    it("serves an image from the working tree with caching disabled", async () => {
        fs.writeFileSync(path.join(TEST_WORKSPACE_DIR, "logo.png"), committedPng);
        try {
            const response = await request(app).get("/api/diff/blob").query({ path: "logo.png", side: "new" }).expect(200);
            expect(response.headers["content-type"]).toBe("image/png");
            expect(response.headers["cache-control"]).toBe("no-store");
            expect(Buffer.from(response.body)).toEqual(committedPng);
        } finally {
            // Shared workspace: a leftover image would show up in every later
            // diff test, so remove it even when an assertion above fails.
            fs.rmSync(path.join(TEST_WORKSPACE_DIR, "logo.png"));
        }
    });

    it("404s when there is nothing to serve", async () => {
        await request(app).get("/api/diff/blob").query({ path: "missing.png" }).expect(404);
    });

    it("404s when no path is given at all", async () => {
        await request(app).get("/api/diff/blob").expect(404);
    });

    describe("when the working tree has changed a committed image", () => {
        // A repo of its own: committing an image into the shared workspace
        // would rewrite the commit log the history tests above assert on.
        let repo: string;

        beforeAll(async () => {
            repo = sandboxDir("image-repo");
            await initRepo(repo);
            fs.writeFileSync(path.join(repo, "logo.png"), committedPng);
            await commitAll(repo, "add logo");
        });

        beforeEach(() => {
            // Restate the working-tree edit and the chat that points the route
            // at this repo — the outer afterEach deletes chats.
            fs.writeFileSync(path.join(repo, "logo.png"), editedPng);
            saveChat({ id: "images", title: "images", updatedAt: "2026-01-01T00:00:00.000Z", messages: [], workspace: { path: repo, kind: "shared" } });
        });

        it("serves the working-tree bytes when side=new", async () => {
            const response = await request(app).get("/api/diff/blob").query({ chatId: "images", path: "logo.png", side: "new" }).expect(200);
            expect(Buffer.from(response.body)).toEqual(editedPng);
        });

        it("serves the diff-base bytes when side=old", async () => {
            const response = await request(app).get("/api/diff/blob").query({ chatId: "images", path: "logo.png", side: "old" }).expect(200);
            expect(Buffer.from(response.body)).toEqual(committedPng);
        });

        it("treats any other side value as the working tree", async () => {
            const response = await request(app).get("/api/diff/blob").query({ chatId: "images", path: "logo.png", side: "sideways" }).expect(200);
            expect(Buffer.from(response.body)).toEqual(editedPng);
        });
    });

    it("surfaces a read failure as a 500", async () => {
        vi.mocked(git.readImageBlob).mockRejectedValueOnce(new Error("unreadable"));
        await request(app).get("/api/diff/blob").query({ path: "logo.png" }).expect(500);
    });
});

describe("dev-server routes", () => {
    it("attaches the workspace's preview port when a dev server is configured", async () => {
        vi.mocked(devserver.getDevServerStatus).mockReturnValue(status({ configured: true, command: "npm run dev" }));
        const response = await request(app).get("/api/devserver").expect(200);
        expect(response.body).toMatchObject({ configured: true, previewPort: 41234 });
    });

    it("omits the preview port when the proxy could not be created", async () => {
        vi.mocked(devserver.getDevServerStatus).mockReturnValue(status({ configured: true }));
        vi.mocked(preview.ensurePreviewProxy).mockRejectedValueOnce(new Error("no free port"));
        const response = await request(app).get("/api/devserver").expect(200);
        expect(response.body.previewPort).toBeUndefined();
    });

    it("does not create a proxy for a workspace with no dev server", async () => {
        const response = await request(app).get("/api/devserver").expect(200);
        expect(response.body).toMatchObject({ configured: false });
        expect(preview.ensurePreviewProxy).not.toHaveBeenCalled();
    });

    it("returns the captured log tail", async () => {
        vi.mocked(devserver.getDevServerLogs).mockReturnValue({ lines: ["ready"], logPath: "/tmp/dev.log" });
        const response = await request(app).get("/api/devserver/logs").query({ lines: "50" }).expect(200);
        expect(response.body).toEqual({ lines: ["ready"], logPath: "/tmp/dev.log" });
        expect(devserver.getDevServerLogs).toHaveBeenCalledWith(TEST_WORKSPACE_DIR, 50);
    });

    it("lets the module choose the tail length when the count is not a number", async () => {
        const response = await request(app).get("/api/devserver/logs").query({ lines: "many" }).expect(200);
        expect(devserver.getDevServerLogs).toHaveBeenCalledWith(TEST_WORKSPACE_DIR, undefined);
        expect(response.body).toEqual({ lines: [] });
    });

    it("starts a dev server", async () => {
        vi.mocked(devserver.getDevServerStatus).mockReturnValue(status({ configured: true, state: "starting" }));
        const response = await request(app).post("/api/devserver/start").expect(200);
        expect(devserver.startDevServer).toHaveBeenCalledWith(TEST_WORKSPACE_DIR);
        expect(response.body.state).toBe("starting");
    });

    it("reports why a start was refused", async () => {
        vi.mocked(devserver.startDevServer).mockImplementation(() => {
            throw new Error("No dev command configured for this workspace.");
        });
        const response = await request(app).post("/api/devserver/start").expect(400);
        expect(response.body.error).toContain("No dev command configured");
    });

    it("stops a dev server", async () => {
        await request(app).post("/api/devserver/stop").expect(200);
        expect(devserver.stopDevServer).toHaveBeenCalledWith(TEST_WORKSPACE_DIR);
    });

    it("restarts a dev server", async () => {
        await request(app).post("/api/devserver/restart").expect(200);
        expect(devserver.restartDevServer).toHaveBeenCalledWith(TEST_WORKSPACE_DIR);
    });

    it("reports why a restart was refused", async () => {
        vi.mocked(devserver.restartDevServer).mockRejectedValueOnce(new Error("still stopping"));
        const response = await request(app).post("/api/devserver/restart").expect(400);
        expect(response.body).toEqual({ error: "still stopping" });
    });
});

describe("chat CRUD", () => {
    it("creates a chat with defaults", async () => {
        const chat = await createChat();
        expect(chat).toMatchObject({ title: "New chat", messages: [] });
        expect(chat.id).toMatch(/^[0-9a-f]{16}$/);
        expect(chat.workspace).toBeUndefined();
        expect(getChat(chat.id)).toEqual(chat);
    });

    it("accepts a title, model and effort", async () => {
        const chat = await createChat({ title: "Fix the parser", model: "claude-opus-5", effort: "max" });
        expect(chat).toMatchObject({ title: "Fix the parser", model: "claude-opus-5", effort: "max" });
    });

    it("ignores an effort level it does not recognise", async () => {
        const chat = await createChat({ effort: "turbo" });
        expect(chat.effort).toBeUndefined();
    });

    it("ignores an empty title and a non-string model", async () => {
        const chat = await createChat({ title: "", model: 7 });
        expect(chat.title).toBe("New chat");
        expect(chat.model).toBeUndefined();
    });

    it("creates a chat with no body at all", async () => {
        const response = await request(app).post("/api/chats").expect(200);
        expect(response.body.title).toBe("New chat");
    });

    it("stores no workspace for a shared chat in the default repo", async () => {
        const chat = await createChat({ workspace: { kind: "shared" } });
        expect(chat.workspace).toBeUndefined();
    });

    it("stores the repo for a shared chat in another registered repo", async () => {
        const repo = sandboxDir("shared-repo");
        await initRepo(repo);
        await request(app).post("/api/repos").send({ path: repo }).expect(200);

        const chat = await createChat({ workspace: { kind: "shared", repo } });
        expect(chat.workspace).toEqual({ path: repo, kind: "shared" });
    });

    it("provisions a worktree when one is requested", async () => {
        const chat = await createChat({ workspace: { kind: "worktree", repo: TEST_WORKSPACE_DIR } });
        expect(chat.workspace).toMatchObject({
            kind: "worktree",
            repo: TEST_WORKSPACE_DIR,
            branch: `vibe/${chat.id}`,
            path: path.join(TEST_DATA_DIR, "worktrees", chat.id)
        });
        expect(fs.existsSync(chat.workspace.path)).toBe(true);
    });

    it("refuses a workspace in an unregistered repository", async () => {
        const response = await request(app)
            .post("/api/chats")
            .send({ workspace: { kind: "shared", repo: "/tmp/not-registered" } })
            .expect(400);
        expect(response.body.error).toContain("Unknown repository");
    });

    it("refuses a shared workspace whose repository has vanished", async () => {
        const repo = sandboxDir("vanishing-repo");
        await initRepo(repo);
        await request(app).post("/api/repos").send({ path: repo }).expect(200);
        fs.rmSync(path.join(repo, ".git"), { recursive: true, force: true });

        const response = await request(app).post("/api/chats").send({ workspace: { kind: "shared", repo } }).expect(400);
        expect(response.body.error).toContain("Not a git repository");
    });

    it("ignores a workspace request that is not an object", async () => {
        const chat = await createChat({ workspace: "worktree" });
        expect(chat.workspace).toBeUndefined();
    });

    it("lists chats newest first with their generating flag", async () => {
        saveChat({ id: "old", title: "Older", updatedAt: "2026-01-01T00:00:00.000Z", messages: [] });
        saveChat({ id: "new", title: "Newer", updatedAt: "2026-02-01T00:00:00.000Z", messages: [] });

        const response = await request(app).get("/api/chats").expect(200);
        expect(response.body.chats.map((c: { id: string }) => c.id)).toEqual(["new", "old"]);
        expect(response.body.chats.every((c: { generating: boolean }) => c.generating === false)).toBe(true);
    });

    it("returns a single chat", async () => {
        const chat = await createChat({ title: "One" });
        const response = await request(app).get(`/api/chats/${chat.id}`).expect(200);
        expect(response.body).toMatchObject({ id: chat.id, title: "One", generating: false });
    });

    it("404s for an unknown chat", async () => {
        const response = await request(app).get("/api/chats/missing").expect(404);
        expect(response.body).toEqual({ error: "Chat not found" });
    });

    it("patches the fields a PUT provides and refreshes updatedAt", async () => {
        // Only `Date` is faked: supertest and express still need real I/O.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
            const chat = await createChat({ title: "Before" });
            expect(chat.updatedAt).toBe("2026-03-01T12:00:00.000Z");
            const messages = [{ role: "user", content: "hello" }];

            vi.advanceTimersByTime(1_000);
            const response = await request(app)
                .put(`/api/chats/${chat.id}`)
                .send({ title: "After", messages, model: "claude-opus-5", effort: "low" })
                .expect(200);

            expect(response.body).toMatchObject({ title: "After", messages, model: "claude-opus-5", effort: "low" });
            expect(response.body.updatedAt).toBe("2026-03-01T12:00:01.000Z");
        } finally {
            vi.useRealTimers();
        }
    });

    it("leaves fields alone when a PUT omits them or sends junk", async () => {
        const chat = await createChat({ title: "Keep me", model: "claude-opus-5" });
        const response = await request(app)
            .put(`/api/chats/${chat.id}`)
            .send({ title: "", messages: "not an array", model: 3, effort: "turbo" })
            .expect(200);
        expect(response.body).toMatchObject({ title: "Keep me", messages: [], model: "claude-opus-5" });
    });

    it("accepts a PUT with no body", async () => {
        const chat = await createChat({ title: "Untouched" });
        const response = await request(app).put(`/api/chats/${chat.id}`).expect(200);
        expect(response.body.title).toBe("Untouched");
    });

    it("404s a PUT to an unknown chat", async () => {
        await request(app).put("/api/chats/missing").send({ title: "x" }).expect(404);
    });

    it("deletes a chat and forgets its agent session", async () => {
        const chat = await createChat();
        rememberSession(chat.id, { sessionId: "s1", transcriptHash: "h1" });

        await request(app).delete(`/api/chats/${chat.id}`).expect(200);

        expect(getChat(chat.id)).toBeUndefined();
        expect(getSession(chat.id)).toBeUndefined();
    });

    it("deleting an unknown chat is a no-op that still succeeds", async () => {
        const response = await request(app).delete("/api/chats/never-existed").expect(200);
        expect(response.body).toEqual({ ok: true });
    });

    it("tears down a worktree chat's checkout, dev server and preview proxy", async () => {
        const chat = await createChat({ workspace: { kind: "worktree", repo: TEST_WORKSPACE_DIR } });

        await request(app).delete(`/api/chats/${chat.id}`).expect(200);

        expect(devserver.stopDevServer).toHaveBeenCalledWith(chat.workspace.path);
        expect(preview.closePreviewProxy).toHaveBeenCalledWith(chat.workspace.path);
        expect(fs.existsSync(chat.workspace.path)).toBe(false);
    });

    it("deletes the chat even when tearing its dev server down fails", async () => {
        const chat = await createChat({ workspace: { kind: "worktree", repo: TEST_WORKSPACE_DIR } });
        vi.mocked(devserver.stopDevServer).mockRejectedValueOnce(new Error("stuck"));
        vi.mocked(preview.closePreviewProxy).mockRejectedValueOnce(new Error("stuck too"));

        await request(app).delete(`/api/chats/${chat.id}`).expect(200);
        expect(getChat(chat.id)).toBeUndefined();
    });
});

describe("POST /api/chat/stream", () => {
    const userMessage = { role: "user", content: "hello" };

    it("streams the turn's chunks as server-sent events", async () => {
        const chat = await createChat();
        const response = await request(app)
            .post("/api/chat/stream")
            .send({ messages: [userMessage], chatId: chat.id })
            .expect(200);

        expect(response.headers["content-type"]).toContain("text/event-stream");
        expect(response.headers["cache-control"]).toBe("no-cache, no-transform");
        expect(response.text).toBe(
            'data: {"type":"text","content":"hi"}\n\ndata: {"type":"done"}\n\n'
        );
    });

    it("persists the turn as it streams", async () => {
        const chat = await createChat();
        await request(app).post("/api/chat/stream").send({ messages: [userMessage], chatId: chat.id }).expect(200);

        const stored = getChat(chat.id)!;
        expect(stored.title).toBe("hello");
        expect(stored.messages[0]).toEqual({ role: "user", content: "hello" });
        expect(stored.messages[1].content).toEqual([{ type: "text", content: "hi" }]);
    });

    it("passes the requested model and effort through to the agent", async () => {
        const chat = await createChat();
        await request(app)
            .post("/api/chat/stream")
            .send({ messages: [userMessage], chatId: chat.id, model: "claude-opus-5", effort: "max" })
            .expect(200);

        expect(runTurn).toHaveBeenCalledWith(
            [userMessage],
            expect.objectContaining({ chatId: chat.id, model: "claude-opus-5", effort: "max" })
        );
    });

    it("drops an effort level it does not recognise", async () => {
        const chat = await createChat();
        await request(app)
            .post("/api/chat/stream")
            .send({ messages: [userMessage], chatId: chat.id, effort: "turbo" })
            .expect(200);

        expect(runTurn).toHaveBeenCalledWith([userMessage], expect.objectContaining({ effort: undefined }));
    });

    it("runs the agent in a worktree chat's own directory", async () => {
        const chat = await createChat({ workspace: { kind: "worktree", repo: TEST_WORKSPACE_DIR } });
        await request(app).post("/api/chat/stream").send({ messages: [userMessage], chatId: chat.id }).expect(200);

        expect(runTurn).toHaveBeenCalledWith([userMessage], expect.objectContaining({ cwd: chat.workspace.path }));
    });

    it.each([
        ["a missing messages array", { chatId: "x" }],
        ["a messages value that is not an array", { messages: "hello", chatId: "x" }],
        ["an empty messages array", { messages: [], chatId: "x" }],
        ["a missing chatId", { messages: [userMessage] }],
        ["an empty chatId", { messages: [userMessage], chatId: "" }]
    ])("rejects %s", async (_label, body) => {
        const response = await request(app).post("/api/chat/stream").send(body).expect(400);
        expect(response.body).toEqual({ error: "messages array and chatId are required" });
    });

    it("rejects a transcript whose last message is not from the user", async () => {
        const response = await request(app)
            .post("/api/chat/stream")
            .send({ messages: [{ role: "assistant", content: "hi" }], chatId: "x" })
            .expect(400);
        expect(response.body).toEqual({ error: "The last message must be a user message." });
    });

    it("404s for an unknown chat", async () => {
        await request(app).post("/api/chat/stream").send({ messages: [userMessage], chatId: "missing" }).expect(404);
    });

    it("409s when a turn is already running for the chat", async () => {
        const chat = await createChat();
        // Hold the first turn open so the second request finds it generating.
        let release: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        vi.mocked(runTurn).mockImplementation(async function* () {
            await held;
            yield { type: "done" } as StreamChunk;
        });

        // `.then()` is what actually dispatches a supertest request.
        const first = request(app).post("/api/chat/stream").send({ messages: [userMessage], chatId: chat.id }).then(r => r);
        await vi.waitFor(() => expect(runTurn).toHaveBeenCalled());

        const response = await request(app)
            .post("/api/chat/stream")
            .send({ messages: [userMessage], chatId: chat.id })
            .expect(409);
        expect(response.body.error).toContain("already in progress");

        release!();
        await first;
    });
});

describe("POST /api/chats/:id/stop", () => {
    it("reports that nothing was running", async () => {
        const response = await request(app).post("/api/chats/idle/stop").expect(200);
        expect(response.body).toEqual({ stopped: false });
    });

    it("stops a turn that is generating", async () => {
        const chat = await createChat();
        let release: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        vi.mocked(runTurn).mockImplementation(async function* (_messages, config) {
            config.signal?.addEventListener("abort", () => release());
            await held;
            yield { type: "done" } as StreamChunk;
        });

        const streaming = request(app)
            .post("/api/chat/stream")
            .send({ messages: [{ role: "user", content: "hello" }], chatId: chat.id })
            .then(r => r);
        await vi.waitFor(() => expect(runTurn).toHaveBeenCalled());

        const response = await request(app).post(`/api/chats/${chat.id}/stop`).expect(200);
        expect(response.body).toEqual({ stopped: true });
        await streaming;
    });
});

describe("static client", () => {
    it("serves the SPA shell for a non-API path when the client is built", async () => {
        const dist = sandboxDir("dist");
        fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>vibe</title>");
        vi.resetModules();
        vi.doMock("../../server/config.ts", async importOriginal => ({
            ...await importOriginal<typeof import("../../server/config.ts")>(),
            CLIENT_DIST_DIR: dist
        }));

        const { createApp: create } = await import("../../server/app.ts");
        const response = await request(create()).get("/some/deep/route").expect(200);
        expect(response.text).toContain("<title>vibe</title>");

        vi.doUnmock("../../server/config.ts");
        vi.resetModules();
    });

    it("explains how to build the client when dist is missing", async () => {
        vi.resetModules();
        vi.doMock("../../server/config.ts", async importOriginal => ({
            ...await importOriginal<typeof import("../../server/config.ts")>(),
            CLIENT_DIST_DIR: path.join(TEST_DATA_DIR, "no-such-dist")
        }));

        const { createApp: create } = await import("../../server/app.ts");
        const response = await request(create()).get("/").expect(200);
        expect(response.text).toContain("client is not built");

        vi.doUnmock("../../server/config.ts");
        vi.resetModules();
    });
});
