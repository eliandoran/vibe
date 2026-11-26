/**
 * The background turn runner. `runTurn` is mocked so each test controls exactly
 * which chunks arrive and when the turn ends, and `saveChat` is mocked so
 * persistence can be counted (and made to fail) without touching disk.
 *
 * Turns are fire-and-forget, so tests wait on a subscriber's `end` callback —
 * the runner's own completion signal — rather than on a timer.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatMessage, StoredChat, StoredMessage, StreamChunk } from "../../shared/protocol.ts";
import { newAssistantMessage } from "../../shared/assembly.ts";
import { runTurn } from "../../server/agent.ts";
import { isGenerating, startTurn, stopTurn } from "../../server/runner.ts";
import { saveChat } from "../../server/store.ts";

vi.mock("../../server/agent.ts", () => ({ runTurn: vi.fn() }));
vi.mock("../../server/store.ts", () => ({ saveChat: vi.fn() }));
// Only the factory is mocked, so one test can hand the runner a message whose
// content is not a block array; `applyChunk` stays real.
vi.mock("../../shared/assembly.ts", async importOriginal => {
    const actual = await importOriginal<typeof import("../../shared/assembly.ts")>();
    return { ...actual, newAssistantMessage: vi.fn(actual.newAssistantMessage) };
});

/** Mirrors SAVE_THROTTLE_MS in runner.ts, which is intentionally not exported. */
const SAVE_THROTTLE_MS = 750;

let chatCounter = 0;

function makeChat(overrides: Partial<StoredChat> = {}): StoredChat {
    chatCounter += 1;
    return {
        id: `chat-${chatCounter}`,
        title: "New chat",
        updatedAt: "2020-01-01T00:00:00.000Z",
        messages: [],
        ...overrides
    };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => {
        resolve = r;
    });
    return { promise, resolve };
}

/** Make the mocked agent yield `chunks` and finish. */
function yields(...chunks: StreamChunk[]): void {
    vi.mocked(runTurn).mockImplementation(async function* () {
        yield* chunks;
    });
}

interface Recorder {
    chunks: StreamChunk[];
    ended: Promise<void>;
    unsubscribe: () => void;
}

/** Attach a viewer that records what it sees and resolves when the turn ends. */
function record(turn: ReturnType<typeof startTurn>): Recorder {
    const chunks: StreamChunk[] = [];
    const done = deferred();
    const unsubscribe = turn.subscribe({
        write: chunk => void chunks.push(chunk),
        end: () => done.resolve()
    });
    return { chunks, ended: done.promise, unsubscribe };
}

/** The assistant message the runner appended to the chat. */
function reply(chat: StoredChat): StoredMessage {
    return chat.messages[chat.messages.length - 1];
}

function begin(chat: StoredChat, text = "do the thing"): { turn: ReturnType<typeof startTurn>; messages: ChatMessage[] } {
    const messages: ChatMessage[] = [{ role: "user", content: text }];
    return { turn: startTurn(chat, messages, "claude-sonnet-5", "high"), messages };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.mocked(saveChat).mockImplementation(() => undefined);
    yields();
});

describe("startTurn — the durable part", () => {
    it("appends the user message and a fresh assistant message, then saves", () => {
        const chat = makeChat();

        begin(chat, "hello");

        expect(chat.messages).toEqual([
            { role: "user", content: "hello" },
            { role: "assistant", content: [] }
        ]);
        expect(saveChat).toHaveBeenCalledTimes(1);
        expect(chat.updatedAt).not.toBe("2020-01-01T00:00:00.000Z");
    });

    it("titles a new chat from the first message, truncated to 60 characters", () => {
        const chat = makeChat();
        const long = "x".repeat(100);

        begin(chat, long);

        expect(chat.title).toBe("x".repeat(60));
    });

    it("leaves an existing title alone", () => {
        const chat = makeChat({ title: "Refactor the parser" });

        begin(chat, "carry on");

        expect(chat.title).toBe("Refactor the parser");
    });

    it("runs the agent in the chat's workspace when it has one", () => {
        const chat = makeChat({ workspace: { path: "/repos/vibe-worktree", kind: "worktree" } });

        const { messages } = begin(chat);

        expect(runTurn).toHaveBeenCalledWith(messages, {
            chatId: chat.id,
            cwd: "/repos/vibe-worktree",
            model: "claude-sonnet-5",
            effort: "high",
            signal: expect.any(AbortSignal)
        });
    });

    it("leaves the cwd unset for a chat without a workspace", () => {
        const chat = makeChat();

        begin(chat);

        expect(vi.mocked(runTurn).mock.calls[0][1].cwd).toBeUndefined();
    });
});

describe("startTurn — streaming", () => {
    it("reports generating only while the turn is in flight", async () => {
        const gate = deferred();
        vi.mocked(runTurn).mockImplementation(async function* () {
            yield { type: "text", content: "working" };
            await gate.promise;
        });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        expect(isGenerating(chat.id)).toBe(true);

        gate.resolve();
        await viewer.ended;
        expect(isGenerating(chat.id)).toBe(false);
    });

    it("is not generating for a chat that never started a turn", () => {
        expect(isGenerating("chat-that-does-not-exist")).toBe(false);
    });

    it("streams chunks to a viewer and folds them into the stored reply", async () => {
        yields(
            { type: "text", content: "Hello " },
            { type: "text", content: "world" },
            { type: "usage", usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } },
            { type: "done" }
        );
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(viewer.chunks).toHaveLength(4);
        expect(reply(chat).content).toEqual([{ type: "text", content: "Hello world" }]);
        expect(reply(chat).usage).toEqual({ promptTokens: 5, completionTokens: 2, totalTokens: 7 });
    });

    it("keeps an error the agent reported on its own", async () => {
        yields({ type: "error", error: "the model is overloaded" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(reply(chat).error).toBe("the model is overloaded");
    });

    it("stops writing to a viewer that unsubscribed, without stopping the turn", async () => {
        const gate = deferred();
        vi.mocked(runTurn).mockImplementation(async function* () {
            yield { type: "text", content: "first" };
            await gate.promise;
            yield { type: "text", content: "second" };
        });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await vi.waitFor(() => expect(viewer.chunks).toHaveLength(1));

        viewer.unsubscribe();
        gate.resolve();
        await vi.waitFor(() => expect(isGenerating(chat.id)).toBe(false));

        expect(viewer.chunks).toEqual([{ type: "text", content: "first" }]);
        expect(reply(chat).content).toEqual([{ type: "text", content: "firstsecond" }]);
    });

    it("drops a viewer whose write throws and keeps serving the others", async () => {
        yields({ type: "text", content: "one" }, { type: "text", content: "two" });
        const chat = makeChat();
        const broken = {
            write: vi.fn(() => {
                throw new Error("socket closed");
            }),
            end: vi.fn()
        };

        const { turn } = begin(chat);
        turn.subscribe(broken);
        const viewer = record(turn);
        await viewer.ended;

        expect(broken.write).toHaveBeenCalledTimes(1);
        expect(broken.end).not.toHaveBeenCalled();
        expect(viewer.chunks).toHaveLength(2);
    });

    it("tolerates a viewer whose end throws", async () => {
        yields({ type: "text", content: "one" });
        const chat = makeChat();
        const broken = {
            write: vi.fn(),
            end: vi.fn(() => {
                throw new Error("socket closed");
            })
        };

        const { turn } = begin(chat);
        turn.subscribe(broken);
        const viewer = record(turn);
        await viewer.ended;

        expect(broken.end).toHaveBeenCalledTimes(1);
        expect(viewer.chunks).toHaveLength(1);
    });

    it("logs a crash escaping the agent instead of leaving the chat generating", () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.mocked(runTurn).mockImplementation(() => {
            throw new Error("iterator exploded");
        });
        const chat = makeChat();

        // Nothing is ever awaited on this path, so the turn is over by the time
        // `startTurn` returns — there is no viewer to attach.
        begin(chat);

        expect(logged).toHaveBeenCalledWith("[vibe] turn crashed:", expect.any(Error));
        expect(isGenerating(chat.id)).toBe(false);
    });
});

describe("startTurn — persistence", () => {
    it("throttles saves while streaming and forces one at the end", async () => {
        // Hold the clock: whether three chunks fit in a real 750 ms window is a
        // property of the machine, not of the runner.
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        yields({ type: "text", content: "a" }, { type: "text", content: "b" }, { type: "text", content: "c" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        // The synchronous save from startTurn plus the forced final one; the
        // three chunks all land inside the throttle window.
        expect(saveChat).toHaveBeenCalledTimes(2);
    });

    it("saves again once the throttle window has elapsed", async () => {
        const clock = { now: 1_700_000_000_000 };
        vi.spyOn(Date, "now").mockImplementation(() => clock.now);
        vi.mocked(runTurn).mockImplementation(async function* () {
            yield { type: "text", content: "a" };
            // Resumption happens after the consumer handled "a", so this is a
            // deterministic point at which to age the clock.
            clock.now += SAVE_THROTTLE_MS + 1;
            yield { type: "text", content: "b" };
        });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(saveChat).toHaveBeenCalledTimes(3);
    });

    it("logs a failing save rather than crashing the turn", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.mocked(saveChat).mockImplementation(() => {
            throw new Error("disk full");
        });
        yields({ type: "text", content: "a" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(logged).toHaveBeenCalledWith("[vibe] failed to persist chat:", expect.any(Error));
        expect(isGenerating(chat.id)).toBe(false);
    });
});

describe("stopTurn", () => {
    it("returns false when nothing is running for the chat", () => {
        expect(stopTurn("chat-that-does-not-exist")).toBe(false);
    });

    it("aborts a live turn and swallows the abort error it produces", async () => {
        vi.mocked(runTurn).mockImplementation(async function* (_messages, config) {
            yield { type: "text", content: "partial answer" };
            await new Promise<void>(resolve =>
                config.signal?.addEventListener("abort", () => resolve(), { once: true })
            );
            yield { type: "error", error: "AbortError: the operation was aborted" };
        });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await vi.waitFor(() => expect(viewer.chunks).toHaveLength(1));

        expect(stopTurn(chat.id)).toBe(true);
        await viewer.ended;

        expect(viewer.chunks).toEqual([{ type: "text", content: "partial answer" }]);
        expect(reply(chat).error).toBeUndefined();
        expect(reply(chat).content).toEqual([{ type: "text", content: "partial answer" }]);
    });

    it("stops persisting once the turn is discarded with the chat", async () => {
        vi.mocked(runTurn).mockImplementation(async function* (_messages, config) {
            await new Promise<void>(resolve =>
                config.signal?.addEventListener("abort", () => resolve(), { once: true })
            );
        });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        expect(stopTurn(chat.id, true)).toBe(true);
        await viewer.ended;

        // Only the save startTurn made before the discard; the final one is
        // suppressed so it cannot resurrect a deleted chat file.
        expect(saveChat).toHaveBeenCalledTimes(1);
    });
});

describe("startTurn — the empty-reply placeholder", () => {
    it("marks a turn that produced no output at all", async () => {
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(reply(chat).content).toEqual([{ type: "text", content: "*(stopped before any output)*" }]);
    });

    it("leaves a reply that produced content alone", async () => {
        yields({ type: "text", content: "an answer" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(reply(chat).content).toEqual([{ type: "text", content: "an answer" }]);
    });

    it("leaves an empty reply that failed alone — the error is the outcome", async () => {
        yields({ type: "error", error: "the model is overloaded" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(reply(chat).content).toEqual([]);
    });

    it("leaves a reply whose content is not a block array untouched", async () => {
        vi.mocked(newAssistantMessage).mockReturnValueOnce({ role: "assistant", content: "" });
        yields({ type: "done" });
        const chat = makeChat();

        const { turn } = begin(chat);
        const viewer = record(turn);
        await viewer.ended;

        expect(reply(chat).content).toBe("");
    });
});
