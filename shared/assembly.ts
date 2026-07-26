/**
 * Folding a turn's `StreamChunk`s into a `StoredMessage`. Shared by the client
 * (to render the in-flight reply) and the server (to persist it as it streams),
 * so both build the exact same ordered block structure and can't drift.
 */

import type { ContentBlock, StoredMessage, StreamChunk, ToolCallBlock } from "./protocol.ts";

/** A fresh, empty assistant message ready to be folded into. */
export function newAssistantMessage(): StoredMessage {
    return { role: "assistant", content: [] };
}

/** Append streamed text to the last block when it has the same type, else start a new block. */
function appendStreamText(blocks: ContentBlock[], type: "text" | "thinking", content: string): void {
    const last = blocks[blocks.length - 1];
    if (last && last.type === type) {
        last.content += content;
    } else {
        blocks.push({ type, content });
    }
}

function findToolCall(blocks: ContentBlock[], toolCallId: string): ToolCallBlock | undefined {
    for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (block.type === "tool_call" && block.toolCallId === toolCallId) {
            return block;
        }
    }
    return undefined;
}

/**
 * Fold one stream chunk into the assistant message, mutating it in place.
 * `content` is always the `ContentBlock[]` form for an assistant message being
 * assembled — callers start from `newAssistantMessage()`.
 */
export function applyChunk(message: StoredMessage, chunk: StreamChunk): void {
    const blocks = message.content as ContentBlock[];
    switch (chunk.type) {
        case "text":
            appendStreamText(blocks, "text", chunk.content);
            break;
        case "thinking":
            appendStreamText(blocks, "thinking", chunk.content);
            break;
        case "tool_input_start":
            blocks.push({ type: "tool_call", toolCallId: chunk.toolCallId, toolName: chunk.toolName, inputJson: "" });
            break;
        case "tool_input_delta": {
            const call = findToolCall(blocks, chunk.toolCallId);
            if (call) {
                call.inputJson += chunk.delta;
            }
            break;
        }
        case "tool_use": {
            const pretty = JSON.stringify(chunk.toolInput, null, 2);
            const call = findToolCall(blocks, chunk.toolCallId);
            if (call) {
                call.inputJson = pretty;
            } else {
                blocks.push({ type: "tool_call", toolCallId: chunk.toolCallId, toolName: chunk.toolName, inputJson: pretty });
            }
            break;
        }
        case "tool_result": {
            const call = findToolCall(blocks, chunk.toolCallId);
            if (call) {
                call.result = chunk.result;
                call.isError = chunk.isError;
            } else {
                blocks.push({
                    type: "tool_call",
                    toolCallId: chunk.toolCallId,
                    toolName: chunk.toolName,
                    inputJson: "",
                    result: chunk.result,
                    isError: chunk.isError
                });
            }
            break;
        }
        case "usage":
            message.usage = chunk.usage;
            break;
        case "error":
            message.error = chunk.error;
            break;
        case "done":
            break;
    }
}
