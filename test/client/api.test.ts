import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    addRepo,
    createChat,
    diffBlobUrl,
    fetchChat,
    fetchChats,
    fetchCommitDiff,
    fetchCommits,
    fetchDevServer,
    fetchDevServerLogs,
    fetchDiff,
    fetchFs,
    fetchModels,
    fetchRepos,
    fetchUsage,
    fetchWorkspace,
    removeChat,
    removeRepo,
    restartDevServer,
    startDevServer,
    stopDevServer,
    stopTurn,
    streamTurn,
    updateChat
} from "../../client/src/api.ts";
import type { ChatMessage, StreamChunk } from "../../shared/protocol.ts";

/** A path exercising every character `encodeURIComponent` has to deal with. */
const AWKWARD = "/repos/my repo/a#b";
const AWKWARD_ENCODED = encodeURIComponent(AWKWARD);

const JSON_HEADERS = { "Content-Type": "application/json" };

function mockFetch(): ReturnType<typeof vi.fn> {
    const fn = vi.fn();
    vi.stubGlobal("fetch", fn);
    return fn;
}

function okJson(body: unknown): Response {
    return { ok: true, json: async () => body } as unknown as Response;
}

function errorResponse(status: number, text: string, statusText = ""): Response {
    return { ok: false, status, statusText, text: async () => text } as unknown as Response;
}

describe("REST helpers", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = mockFetch();
        fetchMock.mockResolvedValue(okJson({ ok: true }));
    });

    it("fetches the workspace, models, repos, chats and usage", async () => {
        await fetchWorkspace();
        await fetchModels();
        await fetchRepos();
        await fetchChats();
        await fetchUsage();
        expect(fetchMock.mock.calls.map(c => c[0])).toEqual([
            "/api/workspace", "/api/models", "/api/repos", "/api/chats", "/api/usage"
        ]);
        expect(fetchMock).toHaveBeenCalledWith("/api/workspace", undefined);
    });

    it("returns the parsed body", async () => {
        fetchMock.mockResolvedValue(okJson({ path: "/repo" }));
        await expect(fetchWorkspace()).resolves.toEqual({ path: "/repo" });
    });

    it("lists the filesystem root without a path parameter", async () => {
        await fetchFs();
        expect(fetchMock).toHaveBeenCalledWith("/api/fs", undefined);
    });

    it("encodes the directory in a filesystem listing", async () => {
        await fetchFs(AWKWARD);
        expect(fetchMock).toHaveBeenCalledWith(`/api/fs?path=${AWKWARD_ENCODED}`, undefined);
    });

    it("adds and removes repositories with a JSON body", async () => {
        await addRepo(AWKWARD);
        expect(fetchMock).toHaveBeenLastCalledWith("/api/repos", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ path: AWKWARD })
        });
        await removeRepo(AWKWARD);
        expect(fetchMock).toHaveBeenLastCalledWith("/api/repos", {
            method: "DELETE",
            headers: JSON_HEADERS,
            body: JSON.stringify({ path: AWKWARD })
        });
    });

    it("scopes the diff to a chat", async () => {
        await fetchDiff();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/diff", undefined);
        await fetchDiff("chat/1 #2");
        expect(fetchMock).toHaveBeenLastCalledWith(`/api/diff?chatId=${encodeURIComponent("chat/1 #2")}`, undefined);
    });

    it("builds an image blob url for each side, with and without a chat", () => {
        expect(diffBlobUrl(AWKWARD, "old")).toBe(`/api/diff/blob?path=${AWKWARD_ENCODED}&side=old`);
        expect(diffBlobUrl(AWKWARD, "new", "c 1")).toBe(
            `/api/diff/blob?path=${AWKWARD_ENCODED}&side=new&chatId=c%201`
        );
    });

    it("scopes the commit log to a chat", async () => {
        await fetchCommits();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/commits", undefined);
        await fetchCommits("c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/commits?chatId=c%201", undefined);
    });

    it("encodes the hash of a commit diff", async () => {
        await fetchCommitDiff("abc#123");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/commits/abc%23123/diff", undefined);
        await fetchCommitDiff("abc#123", "c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/commits/abc%23123/diff?chatId=c%201", undefined);
    });

    it("reads, updates and deletes a single chat", async () => {
        await fetchChat("c1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats/c1", undefined);
        await updateChat("c1", { title: "Renamed" });
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats/c1", {
            method: "PUT",
            headers: JSON_HEADERS,
            body: JSON.stringify({ title: "Renamed" })
        });
        await removeChat("c1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats/c1", { method: "DELETE" });
    });

    it("creates a chat with only the options that were set", async () => {
        await createChat();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats", {
            method: "POST",
            headers: JSON_HEADERS,
            body: "{}"
        });
        await createChat("sonnet", "max", { kind: "worktree", repo: "/repos/a" });
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({
                model: "sonnet",
                effort: "max",
                workspace: { kind: "worktree", repo: "/repos/a" }
            })
        });
    });

    it("drives the dev server for the shared workspace", async () => {
        await fetchDevServer();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver", undefined);
        await fetchDevServerLogs(200);
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/logs?lines=200", undefined);
        await startDevServer();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/start", { method: "POST" });
        await stopDevServer();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/stop", { method: "POST" });
        await restartDevServer();
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/restart", { method: "POST" });
    });

    it("scopes every dev-server call to a chat's workspace", async () => {
        await fetchDevServer("c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver?chatId=c%201", undefined);
        await fetchDevServerLogs(50, "c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/logs?lines=50&chatId=c%201", undefined);
        await startDevServer("c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/start?chatId=c%201", { method: "POST" });
        await stopDevServer("c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/stop?chatId=c%201", { method: "POST" });
        await restartDevServer("c 1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/devserver/restart?chatId=c%201", { method: "POST" });
    });

    it("stops a generating turn", async () => {
        await stopTurn("c1");
        expect(fetchMock).toHaveBeenLastCalledWith("/api/chats/c1/stop", { method: "POST" });
    });
});

describe("error handling", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = mockFetch();
    });

    it("surfaces the API's own error message", async () => {
        fetchMock.mockResolvedValue(errorResponse(404, JSON.stringify({ error: "Chat not found" })));
        await expect(fetchChat("c1")).rejects.toThrow("Chat not found");
    });

    it("keeps the raw body when it is not JSON", async () => {
        fetchMock.mockResolvedValue(errorResponse(500, "<html>boom</html>"));
        await expect(fetchChat("c1")).rejects.toThrow("HTTP 500: <html>boom</html>");
    });

    it("keeps the raw body when the JSON has no usable error field", async () => {
        fetchMock.mockResolvedValue(errorResponse(400, JSON.stringify({ error: 42 })));
        await expect(fetchChat("c1")).rejects.toThrow('HTTP 400: {"error":42}');
        fetchMock.mockResolvedValue(errorResponse(400, JSON.stringify({ error: "" })));
        await expect(fetchChat("c1")).rejects.toThrow('HTTP 400: {"error":""}');
    });
});

// ---- SSE stream ------------------------------------------------------------

interface FakeStream {
    response: Response;
    releaseLock: ReturnType<typeof vi.fn>;
}

/** A `Response` whose reader yields exactly the given chunks, then closes. */
function sseResponse(chunks: string[], failAfter?: unknown): FakeStream {
    const encoder = new TextEncoder();
    let index = 0;
    const releaseLock = vi.fn();
    const reader = {
        read: async () => {
            if (index < chunks.length) {
                return { done: false, value: encoder.encode(chunks[index++]) };
            }
            if (failAfter !== undefined) {
                throw failAfter;
            }
            return { done: true, value: undefined };
        },
        releaseLock
    };
    return { response: { ok: true, body: { getReader: () => reader } } as unknown as Response, releaseLock };
}

const data = (chunk: StreamChunk) => `data: ${JSON.stringify(chunk)}\n`;

describe("streamTurn", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
    let fetchMock: ReturnType<typeof vi.fn>;
    let chunks: StreamChunk[];
    let onChunk: (chunk: StreamChunk) => void;
    let signal: AbortSignal;

    beforeEach(() => {
        fetchMock = mockFetch();
        chunks = [];
        onChunk = c => chunks.push(c);
        signal = new AbortController().signal;
    });

    it("posts the turn and delivers every parsed chunk", async () => {
        const stream = sseResponse([
            data({ type: "text", content: "he" }),
            data({ type: "text", content: "llo" }),
            data({ type: "done" })
        ]);
        fetchMock.mockResolvedValue(stream.response);

        await streamTurn(messages, "c1", "sonnet", "high", onChunk, signal);

        expect(fetchMock).toHaveBeenCalledWith("/api/chat/stream", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ messages, chatId: "c1", model: "sonnet", effort: "high" }),
            signal
        });
        expect(chunks).toEqual([
            { type: "text", content: "he" },
            { type: "text", content: "llo" },
            { type: "done" }
        ]);
        expect(stream.releaseLock).toHaveBeenCalled();
    });

    it("reassembles a chunk split across reads", async () => {
        const line = data({ type: "text", content: "split" });
        const stream = sseResponse([line.slice(0, 12), line.slice(12), "data: "]);
        fetchMock.mockResolvedValue(stream.response);

        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);

        expect(chunks).toEqual([{ type: "text", content: "split" }]);
    });

    it("skips heartbeat and comment lines that carry no data", async () => {
        const stream = sseResponse([`: keep-alive\n\nevent: ping\n${data({ type: "done" })}`]);
        fetchMock.mockResolvedValue(stream.response);

        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);

        expect(chunks).toEqual([{ type: "done" }]);
    });

    it("logs and skips a malformed payload without killing the stream", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const stream = sseResponse([`data: {not json\n${data({ type: "done" })}`]);
        fetchMock.mockResolvedValue(stream.response);

        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);

        expect(consoleError).toHaveBeenCalledWith("Failed to parse SSE line:", "data: {not json", expect.any(Error));
        expect(chunks).toEqual([{ type: "done" }]);
    });

    it("reports a failed connection as an error chunk", async () => {
        fetchMock.mockRejectedValue(new Error("network down"));
        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);
        expect(chunks).toEqual([{ type: "error", error: "Failed to connect: network down" }]);
    });

    it("stringifies a non-Error connection failure", async () => {
        fetchMock.mockRejectedValue("kaput");
        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);
        expect(chunks).toEqual([{ type: "error", error: "Failed to connect: kaput" }]);
    });

    it("rethrows an abort so the caller can treat it as a user stop", async () => {
        fetchMock.mockRejectedValue(new DOMException("aborted", "AbortError"));
        await expect(streamTurn(messages, "c1", undefined, undefined, onChunk, signal))
            .rejects.toThrow("aborted");
        expect(chunks).toEqual([]);
    });

    it("reports a non-ok response", async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 503, statusText: "Service Unavailable" } as Response);
        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);
        expect(chunks).toEqual([{ type: "error", error: "HTTP 503: Service Unavailable" }]);
    });

    it("reports a response with no body", async () => {
        fetchMock.mockResolvedValue({ ok: true, body: null } as unknown as Response);
        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);
        expect(chunks).toEqual([{ type: "error", error: "No response body" }]);
    });

    it("reports a mid-stream read failure and releases the reader", async () => {
        const stream = sseResponse([data({ type: "text", content: "partial" })], new Error("connection reset"));
        fetchMock.mockResolvedValue(stream.response);

        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);

        expect(chunks).toEqual([
            { type: "text", content: "partial" },
            { type: "error", error: "Stream interrupted: connection reset" }
        ]);
        expect(stream.releaseLock).toHaveBeenCalled();
    });

    it("stringifies a non-Error mid-stream failure", async () => {
        const stream = sseResponse([], "socket gone");
        fetchMock.mockResolvedValue(stream.response);
        await streamTurn(messages, "c1", undefined, undefined, onChunk, signal);
        expect(chunks).toEqual([{ type: "error", error: "Stream interrupted: socket gone" }]);
    });

    it("rethrows a mid-stream abort and still releases the reader", async () => {
        const stream = sseResponse([], new DOMException("aborted", "AbortError"));
        fetchMock.mockResolvedValue(stream.response);

        await expect(streamTurn(messages, "c1", undefined, undefined, onChunk, signal))
            .rejects.toThrow("aborted");
        expect(chunks).toEqual([]);
        expect(stream.releaseLock).toHaveBeenCalled();
    });
});
