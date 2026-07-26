/**
 * Wire protocol shared by the vibe server and client — adapted from Trilium's
 * `packages/commons/src/lib/llm_api.ts` (LlmMessage / LlmStreamChunk), with the
 * Trilium-specific attachment parts removed: messages here are plain text.
 */

/** A chat message in the conversation transcript. */
export interface ChatMessage {
    role: "user" | "assistant";
    content: string;
}

/** Token usage reported at the end of a turn. */
export interface ChatUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Human-readable model name the turn ran on. */
    model?: string;
}

/**
 * Stream chunk types for the SSE channel between server and client.
 * One JSON chunk per `data:` line.
 */
export type StreamChunk =
    | { type: "text"; content: string }
    | { type: "thinking"; content: string }
    | { type: "tool_input_start"; toolCallId: string; toolName: string }
    | { type: "tool_input_delta"; toolCallId: string; delta: string }
    | { type: "tool_use"; toolCallId: string; toolName: string; toolInput: Record<string, unknown> }
    | { type: "tool_result"; toolCallId: string; toolName: string; result: string; isError?: boolean }
    | { type: "usage"; usage: ChatUsage }
    | { type: "error"; error: string }
    | { type: "done" };

/** Body of `POST /api/chat/stream`. */
export interface StreamRequest {
    /** Full transcript including the new user message (the last entry). */
    messages: ChatMessage[];
    /** Chat id — keys the server-side agent-session mapping. */
    chatId: string;
    /** Model id override; the server default applies when absent. */
    model?: string;
}

/** A selectable model, as returned by `GET /api/models`. */
export interface ModelOption {
    id: string;
    name: string;
    isDefault?: boolean;
}

/** Chat list entry, as returned by `GET /api/chats`. */
export interface ChatSummary {
    id: string;
    title: string;
    updatedAt: string;
    /**
     * True while a turn is generating for this chat on the server. This is a
     * live, in-memory annotation the API adds to responses — it is never stored
     * on disk. The client uses it to show activity and to poll for updates.
     */
    generating?: boolean;
}

/** Full stored chat, as returned by `GET /api/chats/:id`. */
export interface StoredChat extends ChatSummary {
    messages: StoredMessage[];
    model?: string;
}

/**
 * A stored message. User messages are plain text; assistant messages keep the
 * ordered block structure the stream produced so tool calls and thinking render
 * on reload exactly as they streamed.
 */
export interface StoredMessage {
    role: "user" | "assistant";
    content: string | ContentBlock[];
    usage?: ChatUsage;
    /** Error that ended this turn, shown as a banner under the message. */
    error?: string;
}

/** An ordered content block inside a stored assistant message. */
export type ContentBlock =
    | { type: "text"; content: string }
    | { type: "thinking"; content: string }
    | ToolCallBlock;

export interface ToolCallBlock {
    type: "tool_call";
    toolCallId: string;
    toolName: string;
    /** Raw JSON string of the tool input (streamed as deltas). */
    inputJson: string;
    result?: string;
    isError?: boolean;
}

/** Extract the plain text of a stored message (for transcripts sent to the server). */
export function messageText(content: string | ContentBlock[]): string {
    if (typeof content === "string") {
        return content;
    }
    return content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map(b => b.content)
        .join("");
}
