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

import type { ContentBlock, StoredChat, StoredMessage, StreamRequest } from "../shared/protocol.ts";
import { applyChunk, newAssistantMessage } from "../shared/assembly.ts";
import { MODELS, runTurn } from "./agent.ts";
import { CLIENT_DIST_DIR, DATA_DIR, ensureDataDirs, PORT, WORKSPACE_DIR } from "./config.ts";
import { forgetSession } from "./sessions.ts";
import { deleteChat, getChat, listChats, saveChat } from "./store.ts";

ensureDataDirs();

const app = express();
app.use(express.json({ limit: "10mb" }));

// ---- Workspace / models --------------------------------------------------

app.get("/api/workspace", (_req, res) => {
    res.json({ path: WORKSPACE_DIR });
});

app.get("/api/models", (_req, res) => {
    res.json({ models: MODELS });
});

// ---- Chat CRUD -------------------------------------------------------------

app.get("/api/chats", (_req, res) => {
    res.json({ chats: listChats() });
});

app.post("/api/chats", (req, res) => {
    const { title, model } = req.body ?? {};
    const chat: StoredChat = {
        id: crypto.randomBytes(8).toString("hex"),
        title: typeof title === "string" && title ? title : "New chat",
        updatedAt: new Date().toISOString(),
        messages: [],
        ...(typeof model === "string" ? { model } : {})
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
    res.json(chat);
});

app.put("/api/chats/:id", (req, res) => {
    const existing = getChat(req.params.id);
    if (!existing) {
        res.status(404).json({ error: "Chat not found" });
        return;
    }
    const { title, messages, model } = req.body ?? {};
    const chat: StoredChat = {
        ...existing,
        ...(typeof title === "string" && title ? { title } : {}),
        ...(Array.isArray(messages) ? { messages } : {}),
        ...(typeof model === "string" ? { model } : {}),
        updatedAt: new Date().toISOString()
    };
    saveChat(chat);
    res.json(chat);
});

app.delete("/api/chats/:id", (req, res) => {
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
/** Persist the accumulating turn at most this often while streaming (ms). */
const SAVE_THROTTLE_MS = 750;

app.post("/api/chat/stream", async (req, res) => {
    const { messages, chatId, model } = req.body as StreamRequest;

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

    // The server owns persistence for this turn: append the user message now
    // (so a mid-stream refresh keeps it), then fold the streamed reply into an
    // assistant message that is saved as it grows. `finalize()` in the client
    // no longer writes anything back.
    chat.messages.push({ role: "user", content: lastMessage.content });
    if (chat.title === "New chat") {
        chat.title = lastMessage.content.slice(0, 60);
    }
    const assistant: StoredMessage = newAssistantMessage();
    chat.messages.push(assistant);

    let lastSave = 0;
    const persist = (force: boolean): void => {
        const now = Date.now();
        if (!force && now - lastSave < SAVE_THROTTLE_MS) {
            return;
        }
        lastSave = now;
        chat.updatedAt = new Date().toISOString();
        try {
            saveChat(chat);
        } catch (error) {
            console.error("[vibe] failed to persist chat:", error);
        }
    };
    persist(true); // durable user message before the agent even starts

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    // Abort the underlying agent turn when the client disconnects mid-stream.
    const abortController = new AbortController();
    res.on("close", () => abortController.abort());

    try {
        for await (const chunk of runTurn(messages, { chatId, model, signal: abortController.signal })) {
            if (chunk.type === "error") {
                console.error(`[vibe] stream error: ${chunk.error}`);
            }
            applyChunk(assistant, chunk);
            persist(false);
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[vibe] stream failed:", error);
        assistant.error = message;
        res.write(`data: ${JSON.stringify({ type: "error", error: message })}\n\n`);
    } finally {
        // Match the client's placeholder so a reloaded chat renders identically.
        if ((assistant.content as ContentBlock[]).length === 0 && !assistant.error) {
            (assistant.content as ContentBlock[]).push({ type: "text", content: "*(stopped before any output)*" });
        }
        persist(true);
        res.end();
    }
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
});
