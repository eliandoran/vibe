/**
 * The vibe server: chat CRUD over JSON files, an SSE streaming endpoint that
 * drives the Claude Code agent, and static serving of the built client.
 *
 * The SSE route is adapted from Trilium's `apps/server/src/routes/api/llm_chat.ts`.
 * There is deliberately NO auth — this is designed to run inside a trusted,
 * sandboxed environment (VM/container); see the README.
 */

import express from "express";
import fs from "node:fs";
import crypto from "node:crypto";

import { EFFORT_LEVELS, type EffortLevel, type StoredChat, type StreamChunk, type StreamRequest } from "../shared/protocol.ts";
import { CLIENT_DIST_DIR, DATA_DIR, ensureDataDirs, PORT, WORKSPACE_DIR } from "./config.ts";
import { autostartDevServer, getDevServerLogs, getDevServerStatus, restartDevServer, startDevServer, stopAllDevServers, stopDevServer } from "./devserver.ts";
import { getWorkspaceDiff, readImageBlob } from "./git.ts";
import { getModels } from "./models.ts";
import { startPreviewProxy } from "./preview.ts";
import { isGenerating, startTurn, stopTurn } from "./runner.ts";
import { forgetSession } from "./sessions.ts";
import { deleteChat, getChat, listChats, saveChat } from "./store.ts";
import { getSubscriptionUsage } from "./usage.ts";

ensureDataDirs();

const app = express();
app.use(express.json({ limit: "10mb" }));

/** Validate an untrusted request value as a reasoning-effort level. */
function isEffortLevel(value: unknown): value is EffortLevel {
    return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

// ---- Workspace / models --------------------------------------------------

app.get("/api/workspace", (_req, res) => {
    res.json({ path: WORKSPACE_DIR });
});

app.get("/api/models", async (_req, res) => {
    res.json({ models: await getModels() });
});

// Claude subscription usage (the `/usage` view) for the sidebar meter. The
// module throttles and caches, so hitting this per client poll is cheap.
app.get("/api/usage", async (_req, res) => {
    res.json(await getSubscriptionUsage());
});

// The working-tree diff of the workspace repo vs HEAD, for the review panel.
app.get("/api/diff", async (_req, res) => {
    try {
        res.json(await getWorkspaceDiff());
    } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
});

// One side of an image file, for the diff panel's before/after preview.
// `side=new` is the working tree; `side=old` is the file at the diff base.
app.get("/api/diff/blob", async (req, res) => {
    const rel = typeof req.query.path === "string" ? req.query.path : "";
    const side = req.query.side === "old" ? "old" : "new";
    try {
        const blob = await readImageBlob(rel, side);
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
        res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
});

// ---- Managed dev server ----------------------------------------------------
// All routes act on the server's single workspace today; the devserver module
// itself is keyed by workspace path, ready for multiple workspaces.

app.get("/api/devserver", (_req, res) => {
    res.json(getDevServerStatus(WORKSPACE_DIR));
});

app.get("/api/devserver/logs", (req, res) => {
    const lines = Number(req.query.lines);
    res.json(getDevServerLogs(WORKSPACE_DIR, Number.isFinite(lines) ? lines : undefined));
});

app.post("/api/devserver/start", (_req, res) => {
    try {
        res.json(startDevServer(WORKSPACE_DIR));
    } catch (e) {
        res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
    }
});

app.post("/api/devserver/stop", async (_req, res) => {
    res.json(await stopDevServer(WORKSPACE_DIR));
});

app.post("/api/devserver/restart", async (_req, res) => {
    try {
        res.json(await restartDevServer(WORKSPACE_DIR));
    } catch (e) {
        res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
    }
});

// ---- Chat CRUD -------------------------------------------------------------

app.get("/api/chats", (_req, res) => {
    // `generating` is a live, in-memory annotation — never persisted — so the
    // client can show activity dots and decide whether to poll for updates.
    res.json({ chats: listChats().map(c => ({ ...c, generating: isGenerating(c.id) })) });
});

app.post("/api/chats", (req, res) => {
    const { title, model, effort } = req.body ?? {};
    const chat: StoredChat = {
        id: crypto.randomBytes(8).toString("hex"),
        title: typeof title === "string" && title ? title : "New chat",
        updatedAt: new Date().toISOString(),
        messages: [],
        ...(typeof model === "string" ? { model } : {}),
        ...(isEffortLevel(effort) ? { effort } : {})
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

app.delete("/api/chats/:id", (req, res) => {
    // Stop-and-discard first so a turn in flight can't re-save the file we're
    // about to remove.
    stopTurn(req.params.id, true);
    deleteChat(req.params.id);
    forgetSession(req.params.id);
    res.json({ ok: true });
});

// ---- Streaming -------------------------------------------------------------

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

// ---- Static client ---------------------------------------------------------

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

app.listen(PORT, () => {
    console.log(`[vibe] server on http://localhost:${PORT}`);
    console.log(`[vibe] workspace: ${WORKSPACE_DIR}`);
    console.log(`[vibe] data dir:  ${DATA_DIR}`);
    autostartDevServer(WORKSPACE_DIR);
    startPreviewProxy();
});

// Dev-server children run detached (own process group) and would outlive us —
// take them down on shutdown, then exit.
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        if (shuttingDown) {
            process.exit(1); // second signal: force quit
        }
        shuttingDown = true;
        void stopAllDevServers().finally(() => process.exit(0));
    });
}
