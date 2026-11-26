import { describe, expect, it } from "vitest";

import { applyChunk, newAssistantMessage } from "../../shared/assembly.ts";
import type { ContentBlock, StoredMessage, StreamChunk, ToolCallBlock } from "../../shared/protocol.ts";

/** Fold a whole chunk sequence into a fresh message, as a turn would. */
function fold(chunks: StreamChunk[]): StoredMessage {
    const message = newAssistantMessage();
    for (const chunk of chunks) {
        applyChunk(message, chunk);
    }
    return message;
}

const blocks = (message: StoredMessage): ContentBlock[] => message.content as ContentBlock[];

describe("newAssistantMessage", () => {
    it("starts as an assistant message with no blocks", () => {
        expect(newAssistantMessage()).toEqual({ role: "assistant", content: [] });
    });

    it("returns a fresh object each time", () => {
        const a = newAssistantMessage();
        const b = newAssistantMessage();
        (a.content as ContentBlock[]).push({ type: "text", content: "x" });
        expect(b.content).toEqual([]);
    });
});

describe("applyChunk: text and thinking", () => {
    it("coalesces consecutive text deltas into one block", () => {
        const message = fold([
            { type: "text", content: "Hel" },
            { type: "text", content: "lo" }
        ]);
        expect(blocks(message)).toEqual([{ type: "text", content: "Hello" }]);
    });

    it("coalesces consecutive thinking deltas into one block", () => {
        const message = fold([
            { type: "thinking", content: "step 1 " },
            { type: "thinking", content: "step 2" }
        ]);
        expect(blocks(message)).toEqual([{ type: "thinking", content: "step 1 step 2" }]);
    });

    it("starts a new block when the type alternates", () => {
        const message = fold([
            { type: "thinking", content: "hmm" },
            { type: "text", content: "answer" },
            { type: "thinking", content: "more" }
        ]);
        expect(blocks(message)).toEqual([
            { type: "thinking", content: "hmm" },
            { type: "text", content: "answer" },
            { type: "thinking", content: "more" }
        ]);
    });

    it("starts a new text block when a tool call interrupts the stream", () => {
        const message = fold([
            { type: "text", content: "before" },
            { type: "tool_input_start", toolCallId: "t1", toolName: "Read" },
            { type: "text", content: "after" }
        ]);
        expect(blocks(message).map(b => b.type)).toEqual(["text", "tool_call", "text"]);
    });
});

describe("applyChunk: tool calls", () => {
    it("accumulates streamed input deltas onto the open call", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "t1", toolName: "Bash" },
            { type: "tool_input_delta", toolCallId: "t1", delta: '{"comm' },
            { type: "tool_input_delta", toolCallId: "t1", delta: 'and":"ls"}' }
        ]);
        expect(blocks(message)).toEqual([
            { type: "tool_call", toolCallId: "t1", toolName: "Bash", inputJson: '{"command":"ls"}' }
        ]);
    });

    it("ignores an input delta for a call it never saw start", () => {
        const message = fold([{ type: "tool_input_delta", toolCallId: "ghost", delta: "{}" }]);
        expect(blocks(message)).toEqual([]);
    });

    it("replaces streamed input with the pretty-printed final input", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "t1", toolName: "Bash" },
            { type: "tool_input_delta", toolCallId: "t1", delta: '{"command":"ls"}' },
            { type: "tool_use", toolCallId: "t1", toolName: "Bash", toolInput: { command: "ls" } }
        ]);
        expect(blocks(message)).toEqual([
            { type: "tool_call", toolCallId: "t1", toolName: "Bash", inputJson: JSON.stringify({ command: "ls" }, null, 2) }
        ]);
    });

    it("creates the block when tool_use arrives without a preceding start", () => {
        const message = fold([
            { type: "tool_use", toolCallId: "t1", toolName: "Grep", toolInput: { pattern: "x" } }
        ]);
        expect(blocks(message)).toEqual([
            { type: "tool_call", toolCallId: "t1", toolName: "Grep", inputJson: JSON.stringify({ pattern: "x" }, null, 2) }
        ]);
    });

    it("attaches a result to its call", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "t1", toolName: "Read" },
            { type: "tool_result", toolCallId: "t1", toolName: "Read", result: "file contents" }
        ]);
        expect(blocks(message)[0]).toMatchObject({ result: "file contents", isError: undefined });
    });

    it("marks a failed result as an error", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "t1", toolName: "Read" },
            { type: "tool_result", toolCallId: "t1", toolName: "Read", result: "ENOENT", isError: true }
        ]);
        expect(blocks(message)[0]).toMatchObject({ result: "ENOENT", isError: true });
    });

    it("creates a result-only block when the call was never seen", () => {
        const message = fold([
            { type: "tool_result", toolCallId: "t1", toolName: "Read", result: "orphan", isError: true }
        ]);
        expect(blocks(message)).toEqual([
            { type: "tool_call", toolCallId: "t1", toolName: "Read", inputJson: "", result: "orphan", isError: true }
        ]);
    });

    it("routes deltas and results to the right call when several interleave", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "a", toolName: "Read" },
            { type: "tool_input_start", toolCallId: "b", toolName: "Write" },
            { type: "tool_input_delta", toolCallId: "a", delta: "AAA" },
            { type: "tool_input_delta", toolCallId: "b", delta: "BBB" },
            { type: "tool_result", toolCallId: "b", toolName: "Write", result: "wrote" },
            { type: "tool_result", toolCallId: "a", toolName: "Read", result: "read" }
        ]);
        expect(blocks(message)).toEqual([
            { type: "tool_call", toolCallId: "a", toolName: "Read", inputJson: "AAA", result: "read", isError: undefined },
            { type: "tool_call", toolCallId: "b", toolName: "Write", inputJson: "BBB", result: "wrote", isError: undefined }
        ]);
    });

    it("targets the most recent block when an id repeats", () => {
        const message = fold([
            { type: "tool_input_start", toolCallId: "dup", toolName: "Read" },
            { type: "tool_input_start", toolCallId: "dup", toolName: "Read" },
            { type: "tool_input_delta", toolCallId: "dup", delta: "second" }
        ]);
        const calls = blocks(message) as ToolCallBlock[];
        expect(calls[0].inputJson).toBe("");
        expect(calls[1].inputJson).toBe("second");
    });
});

describe("applyChunk: terminal chunks", () => {
    it("records usage on the message rather than as a block", () => {
        const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15, model: "Claude Sonnet 5" };
        const message = fold([{ type: "usage", usage }]);
        expect(message.usage).toEqual(usage);
        expect(blocks(message)).toEqual([]);
    });

    it("records an error on the message", () => {
        const message = fold([{ type: "error", error: "boom" }]);
        expect(message.error).toBe("boom");
        expect(blocks(message)).toEqual([]);
    });

    it("ignores done", () => {
        const message = fold([{ type: "text", content: "hi" }, { type: "done" }]);
        expect(message).toEqual({ role: "assistant", content: [{ type: "text", content: "hi" }] });
    });
});
