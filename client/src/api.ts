/**
 * REST + SSE client. The SSE consumer is adapted from Trilium's
 * `apps/client/src/services/llm_chat.ts` (streamChatCompletion).
 */

import { errorMessage } from "../../shared/errors.ts";
import type { ChatMessage, ChatSummary, CommitLogResponse, DevServerLogsResponse, DevServerStatus, DiffResponse, EffortLevel, FsListing, ModelOption, RepoInfo, StoredChat, StreamChunk, UsageResponse, WorkspaceRequest } from "../../shared/protocol.ts";

async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
        const text = await response.text();
        // API errors come as {"error": "..."} — surface the message itself.
        let message = `HTTP ${response.status}: ${text}`;
        try {
            const parsed = JSON.parse(text) as { error?: unknown };
            if (typeof parsed.error === "string" && parsed.error) {
                message = parsed.error;
            }
        } catch {
            // not JSON — keep the raw body
        }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
}

export const fetchWorkspace = () => json<{ path: string }>("/api/workspace");
export const fetchModels = () => json<{ models: ModelOption[] }>("/api/models");
export const fetchRepos = () => json<{ repos: RepoInfo[] }>("/api/repos");
/** One directory level of the server's filesystem (repo-picker browser). */
export const fetchFs = (path?: string) =>
    json<FsListing>(`/api/fs${path ? `?path=${encodeURIComponent(path)}` : ""}`);
export const addRepo = (path: string) =>
    json<{ repos: RepoInfo[] }>("/api/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
    });
export const removeRepo = (path: string) =>
    json<{ repos: RepoInfo[] }>("/api/repos", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
    });
export const fetchChats = () => json<{ chats: ChatSummary[] }>("/api/chats");
export const fetchUsage = () => json<UsageResponse>("/api/usage");

/** Diff of a chat's workspace (its worktree, if it has one), or the shared one. */
export const fetchDiff = (chatId?: string) =>
    json<DiffResponse>(`/api/diff${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ""}`);

/** URL for one side of an image file's preview in the diff panel. */
export const diffBlobUrl = (path: string, side: "old" | "new", chatId?: string) =>
    `/api/diff/blob?path=${encodeURIComponent(path)}&side=${side}${chatId ? `&chatId=${encodeURIComponent(chatId)}` : ""}`;

/** Recent commits on the current branch of a chat's workspace. */
export const fetchCommits = (chatId?: string) =>
    json<CommitLogResponse>(`/api/commits${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ""}`);

/** The diff a single commit introduced, against its first parent. */
export const fetchCommitDiff = (hash: string, chatId?: string) =>
    json<DiffResponse>(
        `/api/commits/${encodeURIComponent(hash)}/diff${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ""}`
    );
export const fetchChat = (id: string) => json<StoredChat>(`/api/chats/${id}`);
export const createChat = (model?: string, effort?: EffortLevel, workspace?: WorkspaceRequest) =>
    json<StoredChat>("/api/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(workspace ? { workspace } : {})
        })
    });

export const updateChat = (id: string, patch: Partial<StoredChat>) =>
    json<StoredChat>(`/api/chats/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
    });

export const removeChat = (id: string) => json<{ ok: boolean }>(`/api/chats/${id}`, { method: "DELETE" });

// ---- Managed dev server ----------------------------------------------------
// All calls are workspace-scoped: pass the viewed chat's id to act on that
// chat's workspace (its worktree/repo); omit it for the shared workspace.

const chatScope = (chatId?: string) => (chatId ? `?chatId=${encodeURIComponent(chatId)}` : "");

export const fetchDevServer = (chatId?: string) =>
    json<DevServerStatus>(`/api/devserver${chatScope(chatId)}`);
export const fetchDevServerLogs = (lines: number, chatId?: string) =>
    json<DevServerLogsResponse>(`/api/devserver/logs?lines=${lines}${chatId ? `&chatId=${encodeURIComponent(chatId)}` : ""}`);
export const startDevServer = (chatId?: string) =>
    json<DevServerStatus>(`/api/devserver/start${chatScope(chatId)}`, { method: "POST" });
export const stopDevServer = (chatId?: string) =>
    json<DevServerStatus>(`/api/devserver/stop${chatScope(chatId)}`, { method: "POST" });
export const restartDevServer = (chatId?: string) =>
    json<DevServerStatus>(`/api/devserver/restart${chatScope(chatId)}`, { method: "POST" });

/** Ask the server to stop a turn generating in the background. */
export const stopTurn = (id: string) =>
    json<{ stopped: boolean }>(`/api/chats/${id}/stop`, { method: "POST" });

/**
 * Stream one chat turn over Server-Sent Events, delivering each protocol chunk
 * to `onChunk`. Connection/transport failures are surfaced as synthetic `error`
 * chunks so the caller has a single code path. Resolves when the stream closes.
 */
export async function streamTurn(
    messages: ChatMessage[],
    chatId: string,
    model: string | undefined,
    effort: EffortLevel | undefined,
    onChunk: (chunk: StreamChunk) => void,
    abortSignal: AbortSignal
): Promise<void> {
    let response: Response;
    try {
        response = await fetch("/api/chat/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messages, chatId, model, effort }),
            signal: abortSignal
        });
    } catch (e) {
        // AbortError is the user stopping generation — let the caller handle it.
        if (e instanceof DOMException && e.name === "AbortError") {
            throw e;
        }
        onChunk({ type: "error", error: `Failed to connect: ${errorMessage(e)}` });
        return;
    }

    if (!response.ok) {
        onChunk({ type: "error", error: `HTTP ${response.status}: ${response.statusText}` });
        return;
    }

    const reader = response.body?.getReader();
    if (!reader) {
        onChunk({ type: "error", error: "No response body" });
        return;
    }

    const decoder = new TextDecoder();
    let buffer = "";

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
                if (!line.startsWith("data: ")) {
                    continue;
                }
                let chunk: StreamChunk;
                try {
                    chunk = JSON.parse(line.slice(6)) as StreamChunk;
                } catch (e) {
                    console.error("Failed to parse SSE line:", line, e);
                    continue;
                }
                onChunk(chunk);
            }
        }
    } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
            throw e;
        }
        onChunk({ type: "error", error: `Stream interrupted: ${errorMessage(e)}` });
    } finally {
        reader.releaseLock();
    }
}
