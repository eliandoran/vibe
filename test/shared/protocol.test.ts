import { describe, expect, it } from "vitest";

import { messageText } from "../../shared/protocol.ts";
import type { ContentBlock } from "../../shared/protocol.ts";

describe("messageText", () => {
    it("returns a plain string message unchanged", () => {
        expect(messageText("hello world")).toBe("hello world");
    });

    it("returns an empty string for an empty block list", () => {
        expect(messageText([])).toBe("");
    });

    it("concatenates the text blocks of an assistant message", () => {
        const content: ContentBlock[] = [
            { type: "text", content: "Hel" },
            { type: "text", content: "lo" }
        ];
        expect(messageText(content)).toBe("Hello");
    });

    it("drops thinking and tool-call blocks", () => {
        const content: ContentBlock[] = [
            { type: "thinking", content: "pondering" },
            { type: "text", content: "answer" },
            { type: "tool_call", toolCallId: "t1", toolName: "Read", inputJson: "{}", result: "ok" }
        ];
        expect(messageText(content)).toBe("answer");
    });

    it("returns an empty string when no block carries text", () => {
        const content: ContentBlock[] = [{ type: "thinking", content: "silent" }];
        expect(messageText(content)).toBe("");
    });
});
