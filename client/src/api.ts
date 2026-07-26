/**
 * REST + SSE client. The SSE consumer is adapted from Trilium's
 * `apps/client/src/services/llm_chat.ts` (streamChatCompletion).
 */

import type { ChatMessage, ChatSummary, ChatUsage, ModelOption, StoredChat, StreamChunk } from "../../shared/protocol.ts";

async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }
    return response.json() as Promise<T>;
}

export const fetchWorkspace = () => json<{ path: string }>("/api/workspace");
export const fetchModels = () => json<{ models: ModelOption[] }>("/api/models");
export const fetchChats = () => json<{ chats: ChatSummary[] }>("/api/chats");
export const fetchChat = (id: string) => json<StoredChat>(`/api/chats/${id}`);
export const createChat = (model?: string) =>
    json<StoredChat>("/api/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(model ? { model } : {})
    });

export const updateChat = (id: string, patch: Partial<StoredChat>) =>
    json<StoredChat>(`/api/chats/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
    });

export const removeChat = (id: string) => json<{ ok: boolean }>(`/api/chats/${id}`, { method: "DELETE" });

export interface StreamCallbacks {
    onText: (text: string) => void;
    onThinking: (text: string) => void;
    onToolInputStart: (toolCallId: string, toolName: string) => void;
    onToolInputDelta: (toolCallId: string, delta: string) => void;
    onToolUse: (toolCallId: string, toolName: string, input: Record<string, unknown>) => void;
    onToolResult: (toolCallId: string, toolName: string, result: string, isError?: boolean) => void;
    onUsage: (usage: ChatUsage) => void;
    onError: (error: string) => void;
    onDone: () => void;
}

/** Stream one chat turn over Server-Sent Events. Resolves when the stream closes. */
export async function streamTurn(
    messages: ChatMessage[],
    chatId: string,
    model: string | undefined,
    callbacks: StreamCallbacks,
    abortSignal: AbortSignal
): Promise<void> {
    let response: Response;
    try {
        response = await fetch("/api/chat/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messages, chatId, model }),
            signal: abortSignal
        });
    } catch (e) {
        // AbortError is the user stopping generation — let the caller handle it.
        if (e instanceof DOMException && e.name === "AbortError") {
            throw e;
        }
        callbacks.onError(`Failed to connect: ${e instanceof Error ? e.message : String(e)}`);
        return;
    }

    if (!response.ok) {
        callbacks.onError(`HTTP ${response.status}: ${response.statusText}`);
        return;
    }

    const reader = response.body?.getReader();
    if (!reader) {
        callbacks.onError("No response body");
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
                dispatch(chunk, callbacks);
            }
        }
    } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
            throw e;
        }
        callbacks.onError(`Stream interrupted: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
        reader.releaseLock();
    }
}

function dispatch(chunk: StreamChunk, callbacks: StreamCallbacks): void {
    switch (chunk.type) {
        case "text":
            callbacks.onText(chunk.content);
            break;
        case "thinking":
            callbacks.onThinking(chunk.content);
            break;
        case "tool_input_start":
            callbacks.onToolInputStart(chunk.toolCallId, chunk.toolName);
            break;
        case "tool_input_delta":
            callbacks.onToolInputDelta(chunk.toolCallId, chunk.delta);
            break;
        case "tool_use":
            callbacks.onToolUse(chunk.toolCallId, chunk.toolName, chunk.toolInput);
            break;
        case "tool_result":
            callbacks.onToolResult(chunk.toolCallId, chunk.toolName, chunk.result, chunk.isError);
            break;
        case "usage":
            callbacks.onUsage(chunk.usage);
            break;
        case "error":
            callbacks.onError(chunk.error);
            break;
        case "done":
            callbacks.onDone();
            break;
    }
}
