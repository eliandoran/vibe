/**
 * The vibe HTTP API: chat CRUD over JSON files, an SSE streaming endpoint that
 * drives the Claude Code agent, and static serving of the built client.
 *
 * The SSE route is adapted from Trilium's `apps/server/src/routes/api/llm_chat.ts`.
 * There is deliberately NO auth — this is designed to run inside a trusted,
 * sandboxed environment (VM/container); see the README.
 *
 * `createApp()` only builds the express app; binding a port and starting the
 * background services lives in `bootstrap.ts`, so tests can exercise every
 * route without a listening socket.
 */

import express, { type Express } from "express";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

import { errorMessage } from "../shared/errors.ts";
import { EFFORT_LEVELS, type ChatWorkspace, type DevServerStatus, type EffortLevel, type StoredChat, type StreamChunk, type StreamRequest, type WorkspaceRequest } from "../shared/protocol.ts";
import { CLIENT_DIST_DIR, WORKSPACE_DIR } from "./config.ts";
import { getDevServerLogs, getDevServerStatus, restartDevServer, startDevServer, stopDevServer } from "./devserver.ts";
import { getCommitDiff, getCommitLog, getWorkspaceDiff, readImageBlob } from "./git.ts";
import { getModels } from "./models.ts";
import { closePreviewProxy, ensurePreviewProxy } from "./preview.ts";
import { addRepo, browseDirectory, isKnownRepo, listRepos, removeRepo } from "./repos.ts";
import { isGenerating, startTurn, stopTurn } from "./runner.ts";
import { forgetSession } from "./sessions.ts";
import { deleteChat, getChat, listChats, saveChat } from "./store.ts";
import { getSubscriptionUsage } from "./usage.ts";
import { assertGitRepo, createWorktree, removeWorktree } from "./worktrees.ts";

/** Validate an untrusted request value as a reasoning-effort level. */
function isEffortLevel(value: unknown): value is EffortLevel {
    return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * Resolve the directory a request's `chatId` query points at: the chat's own
 * workspace when it has one, the shared workspace otherwise. Used by every
 * workspace-scoped route (diff, dev server, preview).
 */
function workspaceDirFor(chatId: unknown): string {
    const workspace = typeof chatId === "string" ? getChat(chatId)?.workspace : undefined;
    return workspace?.path ?? WORKSPACE_DIR;
}

/** Status of a workspace's dev server, with its preview-proxy port attached. */
async function devServerResponse(dir: string): Promise<DevServerStatus> {
    const status = getDevServerStatus(dir);
    if (!status.configured) {
        return status;
    }
    const previewPort = await ensurePreviewProxy(dir).catch(() => undefined);
    return previewPort !== undefined ? { ...status, previewPort } : status;
}

/**
 * Turn a creation request's workspace choice into a stored ChatWorkspace.
 * Returns undefined for the default (shared workspace in WORKSPACE_DIR), which
 * is stored as no workspace at all — the pre-worktree shape.
 */
async function provisionWorkspace(request: WorkspaceRequest | undefined, chatId: string): Promise<ChatWorkspace | undefined> {
    if (!request || typeof request !== "object") {
        return undefined;
    }
    const repo = path.resolve(typeof request.repo === "string" && request.repo ? request.repo : WORKSPACE_DIR);
    if (!isKnownRepo(repo)) {
        throw new Error(`Unknown repository: ${repo}. Register it via POST /api/repos first.`);
    }
    if (request.kind === "worktree") {
        return await createWorktree(repo, chatId);
    }
    if (repo === WORKSPACE_DIR) {
        return undefined;
    }
    // Fail chat creation up front when the repo has vanished — a chat pointing
    // at a dead path would only error later, confusingly, mid-turn.
    await assertGitRepo(repo);
    return { path: repo, kind: "shared" };
}

/**
 * Build the express app with every route mounted. The data directories are
 * expected to exist already — `startServer` calls `ensureDataDirs` first.
 */
export function createApp(): Express {
    const app = express();
    app.use(express.json({ limit: "10mb" }));

    // ---- Workspace / models ------------------------------------------------

    app.get("/api/workspace", (_req, res) => {
        res.json({ path: WORKSPACE_DIR });
    });

    // The repository registry: the default workspace plus any added repos. Chats
    // (shared or worktree) may be placed in any of these.
    app.get("/api/repos", (_req, res) => {
        res.json({ repos: listRepos() });
    });

    app.post("/api/repos", async (req, res) => {
        const { path: repoPath } = req.body ?? {};
        if (typeof repoPath !== "string" || !repoPath) {
            res.status(400).json({ error: "path is required" });
            return;
        }
        try {
            res.json({ repos: await addRepo(repoPath) });
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
        }
    });

    // Directory browser for the repo-picker dialog. Defaults to the home dir.
    app.get("/api/fs", (req, res) => {
        try {
            res.json(browseDirectory(typeof req.query.path === "string" ? req.query.path : undefined));
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
        }
    });

    // Deregister a repo. Registry entry only — the repository and any existing
    // chats working in it are untouched.
    app.delete("/api/repos", (req, res) => {
        const { path: repoPath } = req.body ?? {};
        if (typeof repoPath !== "string" || !repoPath) {
            res.status(400).json({ error: "path is required" });
            return;
        }
        try {
            res.json({ repos: removeRepo(repoPath) });
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
        }
    });

    app.get("/api/models", async (_req, res) => {
        res.json({ models: await getModels() });
    });

    // Claude subscription usage (the `/usage` view) for the sidebar meter. The
    // module throttles and caches, so hitting this per client poll is cheap.
    app.get("/api/usage", async (_req, res) => {
        res.json(await getSubscriptionUsage());
    });

    // ---- Git review --------------------------------------------------------

    // The uncommitted working-tree diff vs HEAD for the review panel — of the
    // shared workspace, or (with ?chatId=) of that chat's workspace.
    app.get("/api/diff", async (req, res) => {
        try {
            res.json(await getWorkspaceDiff(workspaceDirFor(req.query.chatId)));
        } catch (e) {
            res.status(500).json({ error: errorMessage(e) });
        }
    });

    // One side of an image file, for the diff panel's before/after preview.
    // `side=new` is the working tree; `side=old` is the file at the diff base.
    app.get("/api/diff/blob", async (req, res) => {
        const rel = typeof req.query.path === "string" ? req.query.path : "";
        const side = req.query.side === "old" ? "old" : "new";
        try {
            const blob = await readImageBlob(workspaceDirFor(req.query.chatId), rel, side);
            if (!blob) {
                res.status(404).end();
                return;
            }
            res.setHeader("Content-Type", blob.contentType);
            // The working tree changes between turns, so never cache — a refresh
            // after a commit or edit must show the current bytes.
            res.setHeader("Cache-Control", "no-store");
            res.end(blob.data);
        } catch (e) {
            res.status(500).json({ error: errorMessage(e) });
        }
    });

    // The history section of the review panel: the branch HEAD is on and the
    // commits at its tip, then the diff of one of those commits on demand.
    app.get("/api/commits", async (req, res) => {
        try {
            res.json(await getCommitLog(workspaceDirFor(req.query.chatId)));
        } catch (e) {
            res.status(500).json({ error: errorMessage(e) });
        }
    });

    app.get("/api/commits/:hash/diff", async (req, res) => {
        try {
            res.json(await getCommitDiff(workspaceDirFor(req.query.chatId), req.params.hash));
        } catch (e) {
            res.status(500).json({ error: errorMessage(e) });
        }
    });

    // ---- Managed dev server ------------------------------------------------
    // All routes are workspace-scoped via ?chatId= (the shared workspace without
    // it). A workspace has a dev server only if it is configured for one
    // (.vibe.json devCommand, or the env fallback); its preview proxy is created
    // lazily on the first status request and its port travels in the response.

    app.get("/api/devserver", async (req, res) => {
        res.json(await devServerResponse(workspaceDirFor(req.query.chatId)));
    });

    app.get("/api/devserver/logs", (req, res) => {
        const lines = Number(req.query.lines);
        res.json(getDevServerLogs(workspaceDirFor(req.query.chatId), Number.isFinite(lines) ? lines : undefined));
    });

    app.post("/api/devserver/start", async (req, res) => {
        const dir = workspaceDirFor(req.query.chatId);
        try {
            startDevServer(dir);
            res.json(await devServerResponse(dir));
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
        }
    });

    app.post("/api/devserver/stop", async (req, res) => {
        const dir = workspaceDirFor(req.query.chatId);
        await stopDevServer(dir);
        res.json(await devServerResponse(dir));
    });

    app.post("/api/devserver/restart", async (req, res) => {
        const dir = workspaceDirFor(req.query.chatId);
        try {
            await restartDevServer(dir);
            res.json(await devServerResponse(dir));
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
        }
    });

    // ---- Chat CRUD ---------------------------------------------------------

    app.get("/api/chats", (_req, res) => {
        // `generating` is a live, in-memory annotation — never persisted — so the
        // client can show activity dots and decide whether to poll for updates.
        res.json({ chats: listChats().map(c => ({ ...c, generating: isGenerating(c.id) })) });
    });

    app.post("/api/chats", async (req, res) => {
        const { title, model, effort, workspace } = req.body ?? {};
        const id = crypto.randomBytes(8).toString("hex");

        // Provision the requested workspace before the chat exists — a failed
        // worktree creation must not leave a chat pointing at nothing.
        let chatWorkspace: ChatWorkspace | undefined;
        try {
            chatWorkspace = await provisionWorkspace(workspace as WorkspaceRequest | undefined, id);
        } catch (e) {
            res.status(400).json({ error: errorMessage(e) });
            return;
        }

        const chat: StoredChat = {
            id,
            title: typeof title === "string" && title ? title : "New chat",
            updatedAt: new Date().toISOString(),
            messages: [],
            ...(typeof model === "string" ? { model } : {}),
            ...(isEffortLevel(effort) ? { effort } : {}),
            ...(chatWorkspace ? { workspace: chatWorkspace } : {})
        };
        saveChat(chat);
        res.json(chat);
    });

    app.get("/api/chats/:id", (req, res) => {
        const chat = getChat(req.params.id);
        if (!chat) {
            res.status(404).json({ error: "Chat not found" });
            return;
        }
        res.json({ ...chat, generating: isGenerating(chat.id) });
    });

    app.put("/api/chats/:id", (req, res) => {
        const existing = getChat(req.params.id);
        if (!existing) {
            res.status(404).json({ error: "Chat not found" });
            return;
        }
        const { title, messages, model, effort } = req.body ?? {};
        const chat: StoredChat = {
            ...existing,
            ...(typeof title === "string" && title ? { title } : {}),
            ...(Array.isArray(messages) ? { messages } : {}),
            ...(typeof model === "string" ? { model } : {}),
            ...(isEffortLevel(effort) ? { effort } : {}),
            updatedAt: new Date().toISOString()
        };
        saveChat(chat);
        res.json(chat);
    });

    app.delete("/api/chats/:id", async (req, res) => {
        // Stop-and-discard first so a turn in flight can't re-save the file we're
        // about to remove.
        const chat = getChat(req.params.id);
        stopTurn(req.params.id, true);
        // A worktree chat takes its checkout with it (uncommitted changes are
        // discarded); the vibe/<chatId> branch stays, so committed work survives.
        // Its dev server and preview proxy must die first — the process is running
        // inside the checkout being removed.
        if (chat?.workspace?.kind === "worktree") {
            await stopDevServer(chat.workspace.path).catch(() => {});
            await closePreviewProxy(chat.workspace.path).catch(() => {});
            await removeWorktree(chat.workspace);
        }
        deleteChat(req.params.id);
        forgetSession(req.params.id);
        res.json({ ok: true });
    });

    // ---- Streaming ---------------------------------------------------------

    /**
     * SSE endpoint for streaming a chat turn.
     *
     * Response format (Server-Sent Events), one protocol chunk per line:
     * data: {"type":"text","content":"Hello"}
     * data: {"type":"done"}
     */
    app.post("/api/chat/stream", (req, res) => {
        const { messages, chatId, model, effort } = req.body as StreamRequest;

        if (!Array.isArray(messages) || messages.length === 0 || typeof chatId !== "string" || !chatId) {
            res.status(400).json({ error: "messages array and chatId are required" });
            return;
        }
        const lastMessage = messages[messages.length - 1];
        if (!lastMessage || lastMessage.role !== "user") {
            res.status(400).json({ error: "The last message must be a user message." });
            return;
        }
        const chat = getChat(chatId);
        if (!chat) {
            res.status(404).json({ error: "Chat not found" });
            return;
        }
        if (isGenerating(chatId)) {
            res.status(409).json({ error: "A turn is already in progress for this chat." });
            return;
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();

        // The turn runs in the background and persists itself; this request is only
        // a live viewer of it. Closing the socket (refresh, or switching to another
        // chat) detaches the viewer but does NOT stop generation — that requires an
        // explicit POST /api/chats/:id/stop. A reopened page catches up by polling.
        const turn = startTurn(chat, messages, model, isEffortLevel(effort) ? effort : undefined);
        const unsubscribe = turn.subscribe({
            write: (chunk: StreamChunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`),
            end: () => res.end()
        });
        res.on("close", unsubscribe);
    });

    /** Stop a turn that is generating in the background (the client's Stop button). */
    app.post("/api/chats/:id/stop", (req, res) => {
        res.json({ stopped: stopTurn(req.params.id) });
    });

    // ---- Static client -----------------------------------------------------

    if (fs.existsSync(CLIENT_DIST_DIR)) {
        app.use(express.static(CLIENT_DIST_DIR));
        // SPA fallback: any non-API GET serves the app shell.
        app.get(/^\/(?!api\/).*/, (_req, res) => {
            res.sendFile("index.html", { root: CLIENT_DIST_DIR });
        });
    } else {
        app.get("/", (_req, res) => {
            res.type("text/plain").send("vibe server is running, but the client is not built. Run `npm run build` first (or use `npm run dev`).");
        });
    }

    return app;
}
