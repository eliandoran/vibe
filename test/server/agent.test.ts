/**
 * The agent driver: SDK message stream → protocol chunks.
 *
 * The SDK is mocked wholesale — `query` returns whatever fake message stream a
 * test hands it — as are the modules that would otherwise touch the network
 * (models), probe the machine (claude_binary) or spawn processes
 * (devserver, child_process). The session mapping is left real: resume is a
 * behaviour of this module and is best asserted end-to-end through it.
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatMessage, DevServerStatus, StreamChunk } from "../../shared/protocol.ts";
import { hashTranscript, runTurn, type TurnConfig } from "../../server/agent.ts";
import { resolveClaudeBinaryPath } from "../../server/claude_binary.ts";
import { expandCommand } from "../../server/commands.ts";
import { getDevServerStatus } from "../../server/devserver.ts";
import { getDefaultModelId, getModelName } from "../../server/models.ts";
import { getSession, rememberSession } from "../../server/sessions.ts";
import { TEST_WORKSPACE_DIR } from "../setup/server.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));
vi.mock("../../server/claude_binary.ts", () => ({ resolveClaudeBinaryPath: vi.fn() }));
vi.mock("../../server/devserver.ts", () => ({ getDevServerStatus: vi.fn() }));
vi.mock("../../server/models.ts", () => ({ getDefaultModelId: vi.fn(), getModelName: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const DEFAULT_SESSION = "sess-default";

// ---- fake SDK messages -----------------------------------------------------

/**
 * The SDK's message types carry dozens of transport fields the driver never
 * reads, so the builders below produce the fields it *does* read and cast. Each
 * builder mirrors one `SDKMessage` variant.
 */
type Fake = Record<string, unknown>;

interface MessageOptions {
    parentToolUseId?: string | null;
    sessionId?: string;
}

function raw(fields: Fake): SDKMessage {
    return fields as unknown as SDKMessage;
}

function streamEvent(event: Fake, options: MessageOptions = {}): SDKMessage {
    return raw({
        type: "stream_event",
        event,
        parent_tool_use_id: options.parentToolUseId ?? null,
        uuid: "uuid-stream",
        session_id: options.sessionId ?? DEFAULT_SESSION
    });
}

function textDelta(text: string, index = 0): SDKMessage {
    return streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
}

function thinkingDelta(thinking: string, index = 0): SDKMessage {
    return streamEvent({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } });
}

function inputJsonDelta(index: number, partialJson: string): SDKMessage {
    return streamEvent({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: partialJson }
    });
}

function toolBlockStart(index: number, id: string, name: string): SDKMessage {
    return streamEvent({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id, name, input: {} }
    });
}

function assistantMessage(content: Fake[], options: MessageOptions & { error?: string } = {}): SDKMessage {
    return raw({
        type: "assistant",
        message: { id: "msg-1", type: "message", role: "assistant", model: "m", content },
        parent_tool_use_id: options.parentToolUseId ?? null,
        ...(options.error ? { error: options.error } : {}),
        uuid: "uuid-assistant",
        session_id: options.sessionId ?? DEFAULT_SESSION
    });
}

function userMessage(content: unknown, options: MessageOptions = {}): SDKMessage {
    return raw({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: options.parentToolUseId ?? null,
        uuid: "uuid-user",
        session_id: options.sessionId ?? DEFAULT_SESSION
    });
}

function resultMessage(
    options: MessageOptions & { subtype?: string; errors?: string[]; inputTokens?: number; outputTokens?: number } = {}
): SDKMessage {
    return raw({
        type: "result",
        subtype: options.subtype ?? "success",
        ...(options.errors ? { errors: options.errors } : {}),
        usage: { input_tokens: options.inputTokens ?? 10, output_tokens: options.outputTokens ?? 3 },
        uuid: "uuid-result",
        session_id: options.sessionId ?? DEFAULT_SESSION
    });
}

// ---- harness ---------------------------------------------------------------

interface QueryCall {
    prompt: string;
    options: Options;
}

let queryCalls: QueryCall[] = [];
let chatCounter = 0;

/** A chat id unique to the calling test — the session map is process-wide. */
function nextChatId(): string {
    chatCounter += 1;
    return `chat-${chatCounter}`;
}

function mockStream(messages: SDKMessage[]): void {
    vi.mocked(query).mockImplementation(((call: QueryCall) => {
        queryCalls.push(call);
        return (async function* () {
            for (const message of messages) {
                yield message;
            }
        })();
    }) as unknown as typeof query);
}

function lastCall(): QueryCall {
    const call = queryCalls[queryCalls.length - 1];
    expect(call).toBeDefined();
    return call;
}

async function collect(messages: ChatMessage[], config: TurnConfig): Promise<StreamChunk[]> {
    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn(messages, config)) {
        chunks.push(chunk);
    }
    return chunks;
}

function user(content: string): ChatMessage {
    return { role: "user", content };
}

function assistant(content: string): ChatMessage {
    return { role: "assistant", content };
}

function devStatus(overrides: Partial<DevServerStatus> = {}): DevServerStatus {
    return { workspace: TEST_WORKSPACE_DIR, configured: false, state: "stopped", ...overrides };
}

/** The system prompt appended to the Claude Code preset for this turn. */
function systemAppend(): string {
    const prompt = lastCall().options.systemPrompt;
    if (typeof prompt !== "object" || prompt === null || !("append" in prompt)) {
        throw new Error("expected a preset system prompt with an append");
    }
    return String(prompt.append);
}

const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { value, configurable: true });
}

beforeEach(() => {
    vi.clearAllMocks();
    queryCalls = [];
    setPlatform(originalPlatform);
    vi.mocked(resolveClaudeBinaryPath).mockResolvedValue(undefined);
    vi.mocked(getDevServerStatus).mockReturnValue(devStatus());
    vi.mocked(getDefaultModelId).mockResolvedValue("claude-sonnet-default");
    vi.mocked(getModelName).mockResolvedValue("Claude Sonnet Default");
    mockStream([]);
});

// ---- tests -----------------------------------------------------------------

describe("hashTranscript", () => {
    it("is stable across surrounding whitespace", () => {
        expect(hashTranscript([user("  hello\n")])).toBe(hashTranscript([user("hello")]));
    });

    it("distinguishes the same text in different roles", () => {
        expect(hashTranscript([user("hello")])).not.toBe(hashTranscript([assistant("hello")]));
    });

    it("distinguishes transcripts of different lengths", () => {
        expect(hashTranscript([])).not.toBe(hashTranscript([user("hello")]));
    });
});

describe("runTurn — guards", () => {
    it("yields nothing and spawns no agent when the signal is already aborted", async () => {
        const controller = new AbortController();
        controller.abort();

        expect(await collect([user("hi")], { chatId: nextChatId(), signal: controller.signal })).toEqual([]);
        expect(query).not.toHaveBeenCalled();
    });

    it("errors when there is no message at all", async () => {
        expect(await collect([], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "The last message must be a user message." }
        ]);
        expect(query).not.toHaveBeenCalled();
    });

    it("errors when the last message is not from the user", async () => {
        expect(await collect([user("hi"), assistant("done")], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "The last message must be a user message." }
        ]);
    });
});

describe("runTurn — prompt building and session resume", () => {
    it("sends the bare message when there is no history", async () => {
        await collect([user("hello there")], { chatId: nextChatId() });

        expect(lastCall().prompt).toBe("hello there");
        expect(lastCall().options.resume).toBeUndefined();
    });

    it("replays the transcript when no session is stored for the chat", async () => {
        await collect([user("first"), assistant("reply"), user("second")], { chatId: nextChatId() });

        const { prompt } = lastCall();
        expect(prompt).toContain("<conversation_history>");
        expect(prompt).toContain("User: first");
        expect(prompt).toContain("Assistant: reply");
        expect(prompt.endsWith("</conversation_history>\n\nsecond")).toBe(true);
    });

    it("replays the transcript when the stored session saw a different history", async () => {
        const chatId = nextChatId();
        rememberSession(chatId, { sessionId: "sess-stale", transcriptHash: hashTranscript([user("something else")]) });

        await collect([user("first"), assistant("reply"), user("second")], { chatId });

        expect(lastCall().options.resume).toBeUndefined();
        expect(lastCall().prompt).toContain("<conversation_history>");
    });

    it("resumes without a replay when the stored transcript hash still matches", async () => {
        const chatId = nextChatId();
        const history = [user("first"), assistant("reply")];
        rememberSession(chatId, { sessionId: "sess-live", transcriptHash: hashTranscript(history) });

        await collect([...history, user("second")], { chatId });

        expect(lastCall().options.resume).toBe("sess-live");
        expect(lastCall().prompt).toBe("second");
    });

    it("expands a slash command for the agent while the stored transcript stays terse", async () => {
        const chatId = nextChatId();
        const messages = [user("first"), assistant("reply"), user("/commit")];
        mockStream([textDelta("committed"), resultMessage()]);

        await collect(messages, { chatId });

        expect(lastCall().prompt).toContain(expandCommand("/commit"));
        expect(messages[2].content).toBe("/commit");
        expect(getSession(chatId)?.transcriptHash).toBe(
            hashTranscript([...messages, assistant("committed")])
        );
    });
});

describe("runTurn — agent options", () => {
    it("defaults the model, effort and cwd", async () => {
        await collect([user("hi")], { chatId: nextChatId() });

        const { options } = lastCall();
        expect(options.model).toBe("claude-sonnet-default");
        expect(options.effort).toBe("high");
        expect(options.cwd).toBe(TEST_WORKSPACE_DIR);
        expect(options.maxTurns).toBe(250);
        expect(options.includePartialMessages).toBe(true);
        expect(options.pathToClaudeCodeExecutable).toBeUndefined();
    });

    it("runs with full autonomy and loads the workspace's own configuration", async () => {
        await collect([user("hi")], { chatId: nextChatId() });

        const { options } = lastCall();
        // Both are required: bypassPermissions alone is rejected by the CLI, and
        // without them a permission prompt would stall the turn forever.
        expect(options.permissionMode).toBe("bypassPermissions");
        expect(options.allowDangerouslySkipPermissions).toBe(true);
        expect(options.settingSources).toEqual(["user", "project", "local"]);
    });

    it("asks for summarized thinking so the thought text reaches the stream", async () => {
        await collect([user("hi")], { chatId: nextChatId() });

        expect(lastCall().options.thinking).toEqual({ type: "adaptive", display: "summarized" });
    });

    it("appends the no-commit guardrail to the Claude Code preset prompt", async () => {
        await collect([user("hi")], { chatId: nextChatId() });

        expect(lastCall().options.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
        expect(systemAppend()).toContain("do NOT create git commits or run `git commit`");
        expect(systemAppend()).toContain("Only commit when the user's message explicitly asks you to.");
    });

    it("passes an explicit model, effort and cwd straight through", async () => {
        await collect([user("hi")], { chatId: nextChatId(), model: "claude-opus-9", effort: "low", cwd: "/tmp/repo" });

        const { options } = lastCall();
        expect(options.model).toBe("claude-opus-9");
        expect(options.effort).toBe("low");
        expect(options.cwd).toBe("/tmp/repo");
        expect(getDefaultModelId).not.toHaveBeenCalled();
    });

    it("points the SDK at a resolved local Claude Code binary", async () => {
        vi.mocked(resolveClaudeBinaryPath).mockResolvedValue("/usr/local/bin/claude");

        await collect([user("hi")], { chatId: nextChatId() });

        expect(lastCall().options.pathToClaudeCodeExecutable).toBe("/usr/local/bin/claude");
        expect(lastCall().options.spawnClaudeCodeProcess).toBeUndefined();
    });

    it("does not override the spawn for a .cmd binary off Windows", async () => {
        setPlatform("linux");
        vi.mocked(resolveClaudeBinaryPath).mockResolvedValue("C:\\npm\\claude.cmd");

        await collect([user("hi")], { chatId: nextChatId() });

        expect(lastCall().options.spawnClaudeCodeProcess).toBeUndefined();
    });

    it("does not override the spawn for a non-.cmd binary on Windows", async () => {
        setPlatform("win32");
        vi.mocked(resolveClaudeBinaryPath).mockResolvedValue("C:\\npm\\claude.exe");

        await collect([user("hi")], { chatId: nextChatId() });

        expect(lastCall().options.spawnClaudeCodeProcess).toBeUndefined();
    });

    it("spawns a Windows .cmd shim through a shell", async () => {
        setPlatform("win32");
        vi.mocked(resolveClaudeBinaryPath).mockResolvedValue("C:\\npm\\claude.cmd");
        const child = { pid: 1 };
        vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);

        await collect([user("hi")], { chatId: nextChatId() });

        const spawnClaudeCodeProcess = lastCall().options.spawnClaudeCodeProcess;
        expect(spawnClaudeCodeProcess).toBeTypeOf("function");
        const signal = new AbortController().signal;
        const spawned = spawnClaudeCodeProcess!({
            command: "C:\\npm\\claude.cmd",
            args: ["--print"],
            cwd: "C:\\repo",
            env: { FOO: "bar" },
            signal
        });

        expect(spawned).toBe(child);
        expect(spawn).toHaveBeenCalledWith("C:\\npm\\claude.cmd", ["--print"], {
            cwd: "C:\\repo",
            env: { FOO: "bar" },
            signal,
            shell: true,
            stdio: "pipe"
        });
    });
});

describe("runTurn — dev server note in the system prompt", () => {
    it("documents .vibe.json when the workspace has no dev server configured", async () => {
        vi.mocked(getDevServerStatus).mockReturnValue(devStatus({ configured: false }));
        const chatId = nextChatId();

        await collect([user("hi")], { chatId });

        const append = systemAppend();
        expect(append).toContain("this workspace has none configured");
        expect(append).toContain('{ "devCommand": "npm run dev", "devPort": 5173, "devAutostart": true }');
        expect(append).toContain(`http://localhost:39000/api/devserver/start?chatId=${chatId}`);
    });

    it("points at the running instance's log and restart endpoint", async () => {
        vi.mocked(getDevServerStatus).mockReturnValue(devStatus({
            configured: true,
            command: "npm run dev",
            state: "running",
            url: "http://localhost:5173",
            logPath: "/data/devservers/ws.log"
        }));
        const chatId = nextChatId();

        await collect([user("hi")], { chatId });

        const append = systemAppend();
        expect(append).toContain("it is running now at http://localhost:5173");
        expect(append).toContain("captured to /data/devservers/ws.log");
        expect(append).toContain(`http://localhost:39000/api/devserver/restart?chatId=${chatId}`);
    });

    it("omits the url while the dev server is still starting", async () => {
        vi.mocked(getDevServerStatus).mockReturnValue(devStatus({
            configured: true,
            command: "npm run dev",
            state: "starting",
            logPath: "/data/devservers/ws.log"
        }));

        await collect([user("hi")], { chatId: nextChatId() });

        expect(systemAppend()).toContain("it is starting now. Do NOT start your own");
    });

    it("tells the agent how to start a configured but crashed dev server", async () => {
        vi.mocked(getDevServerStatus).mockReturnValue(devStatus({
            configured: true,
            command: "make dev",
            state: "crashed",
            logPath: "/data/devservers/ws.log"
        }));
        const chatId = nextChatId();

        await collect([user("hi")], { chatId });

        const append = systemAppend();
        expect(append).toContain("currently not running (state: crashed)");
        expect(append).toContain(`http://localhost:39000/api/devserver/start?chatId=${chatId}`);
    });
});

describe("runTurn — stream events", () => {
    it("streams text, thinking and tool-input deltas", async () => {
        mockStream([
            textDelta("Hel"),
            textDelta("lo"),
            thinkingDelta("pondering"),
            toolBlockStart(1, "tool-1", "Read"),
            inputJsonDelta(1, '{"file"'),
            inputJsonDelta(1, ':"a.ts"}')
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "text", content: "Hel" },
            { type: "text", content: "lo" },
            { type: "thinking", content: "pondering" },
            { type: "tool_input_start", toolCallId: "tool-1", toolName: "Read" },
            { type: "tool_input_delta", toolCallId: "tool-1", delta: '{"file"' },
            { type: "tool_input_delta", toolCallId: "tool-1", delta: ':"a.ts"}' },
            { type: "done" }
        ]);
    });

    it("drops an input-json delta for a block index it never saw start", async () => {
        mockStream([inputJsonDelta(7, '{"a":1}')]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });

    it("ignores stream events from a subagent", async () => {
        mockStream([
            streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "inner" } },
                { parentToolUseId: "tool-parent" })
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });

    it("ignores block starts that are not tool calls, other delta types and other events", async () => {
        mockStream([
            streamEvent({ type: "message_start", message: { id: "m" } }),
            streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
            streamEvent({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "s" } }),
            streamEvent({ type: "content_block_stop", index: 0 })
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });
});

describe("runTurn — assistant messages", () => {
    it("emits completed tool calls and skips other block types", async () => {
        mockStream([
            assistantMessage([
                { type: "text", text: "already streamed" },
                { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } },
                { type: "tool_use", id: "tool-2", name: "Glob" }
            ])
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "tool_use", toolCallId: "tool-1", toolName: "Bash", toolInput: { command: "ls" } },
            { type: "tool_use", toolCallId: "tool-2", toolName: "Glob", toolInput: {} },
            { type: "done" }
        ]);
    });

    it("ignores assistant messages produced inside a subagent", async () => {
        mockStream([
            assistantMessage([{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }],
                { parentToolUseId: "tool-parent" })
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });

    it.each(["authentication_failed", "oauth_org_not_allowed"])(
        "reports %s as a sign-in problem",
        async error => {
            mockStream([assistantMessage([{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }], { error })]);

            expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
                {
                    type: "error",
                    error: "Claude Code is not authenticated. Run `claude /login` on the machine running the vibe " +
                        "server to sign in with your Claude subscription (or set an API key)."
                },
                { type: "done" }
            ]);
        }
    );

    it("surfaces any other assistant error verbatim", async () => {
        mockStream([assistantMessage([], { error: "rate_limit" })]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "Claude Agent error: rate_limit" },
            { type: "done" }
        ]);
    });
});

describe("runTurn — tool results", () => {
    it("labels results with the tool that produced them", async () => {
        mockStream([
            assistantMessage([{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }]),
            userMessage([{ type: "tool_result", tool_use_id: "tool-1", content: "ok", is_error: true }])
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "tool_use", toolCallId: "tool-1", toolName: "Bash", toolInput: {} },
            { type: "tool_result", toolCallId: "tool-1", toolName: "Bash", result: "ok", isError: true },
            { type: "done" }
        ]);
    });

    it("flattens every shape of tool_result content", async () => {
        mockStream([
            assistantMessage([1, 2, 3, 4, 5].map(n => ({ type: "tool_use", id: `tool-${n}`, name: "Read", input: {} }))),
            userMessage([
                { type: "tool_result", tool_use_id: "tool-1", content: "plain string" },
                { type: "tool_result", tool_use_id: "tool-2", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
                { type: "tool_result", tool_use_id: "tool-3", content: [null, 42, { type: "image" }, { type: "text", text: "kept" }] },
                { type: "tool_result", tool_use_id: "tool-4", content: null },
                { type: "tool_result", tool_use_id: "tool-5", content: { rows: 2 } }
            ])
        ]);

        const results = (await collect([user("hi")], { chatId: nextChatId() }))
            .filter(chunk => chunk.type === "tool_result")
            .map(chunk => chunk.result);

        expect(results).toEqual(["plain string", "a\nb", "kept", "", '{"rows":2}']);
    });

    it("drops results for tool calls that did not happen this turn, and non-result blocks", async () => {
        mockStream([
            userMessage([
                { type: "tool_result", tool_use_id: "tool-from-history", content: "replayed" },
                { type: "tool_result", tool_use_id: "", content: "no id" },
                { type: "text", text: "just text" }
            ])
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });

    it("ignores user messages whose content is not a block array", async () => {
        mockStream([userMessage("plain text turn")]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });

    it("ignores tool results from a subagent", async () => {
        mockStream([
            assistantMessage([{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }]),
            userMessage([{ type: "tool_result", tool_use_id: "tool-1", content: "inner" }], { parentToolUseId: "tool-parent" })
        ]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "tool_use", toolCallId: "tool-1", toolName: "Bash", toolInput: {} },
            { type: "done" }
        ]);
    });
});

describe("runTurn — result message", () => {
    it("maps usage and the model's display name on success", async () => {
        mockStream([resultMessage({ inputTokens: 120, outputTokens: 34 })]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            {
                type: "usage",
                usage: { promptTokens: 120, completionTokens: 34, totalTokens: 154, model: "Claude Sonnet Default" }
            },
            { type: "done" }
        ]);
    });

    it("falls back to the model id when the catalog has no display name", async () => {
        vi.mocked(getModelName).mockResolvedValue(undefined);
        mockStream([resultMessage()]);

        const [usage] = await collect([user("hi")], { chatId: nextChatId(), model: "claude-unknown-1" });

        expect(usage).toEqual({
            type: "usage",
            usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13, model: "claude-unknown-1" }
        });
    });

    it("joins the errors of a failed run", async () => {
        mockStream([resultMessage({ subtype: "error_during_execution", errors: ["tool crashed", "gave up"] })]);

        const [error] = await collect([user("hi")], { chatId: nextChatId() });

        expect(error).toEqual({ type: "error", error: "tool crashed; gave up" });
    });

    it("names the subtype when a failed run carries an empty error list", async () => {
        mockStream([resultMessage({ subtype: "error_max_turns", errors: [] })]);

        const [error] = await collect([user("hi")], { chatId: nextChatId() });

        expect(error).toEqual({ type: "error", error: "Agent stopped: error_max_turns" });
    });

    it("names the subtype when a failed run carries no error list at all", async () => {
        mockStream([resultMessage({ subtype: "error_max_budget_usd" })]);

        const [error] = await collect([user("hi")], { chatId: nextChatId() });

        expect(error).toEqual({ type: "error", error: "Agent stopped: error_max_budget_usd" });
    });

    it("ignores message types it has no mapping for", async () => {
        mockStream([raw({ type: "system", subtype: "init", session_id: DEFAULT_SESSION, uuid: "u" })]);

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([{ type: "done" }]);
    });
});

describe("runTurn — session bookkeeping", () => {
    it("remembers the session with a hash covering the streamed reply", async () => {
        const chatId = nextChatId();
        mockStream([textDelta("Hello "), textDelta("world"), resultMessage({ sessionId: "sess-new" })]);

        await collect([user("hi")], { chatId });

        expect(getSession(chatId)).toEqual({
            sessionId: "sess-new",
            transcriptHash: hashTranscript([user("hi"), assistant("Hello world")])
        });
    });

    it("remembers nothing when the SDK never reported a session id", async () => {
        const chatId = nextChatId();
        mockStream([
            raw({ type: "assistant", message: { role: "assistant", content: [] }, parent_tool_use_id: null }),
            raw({ type: "result", subtype: "success", session_id: 42, usage: { input_tokens: 1, output_tokens: 1 } })
        ]);

        await collect([user("hi")], { chatId });

        expect(getSession(chatId)).toBeUndefined();
    });
});

describe("runTurn — failures and aborts", () => {
    it("explains a failure to spawn the CLI", async () => {
        vi.mocked(query).mockImplementation(() => {
            throw new Error("spawn claude ENOENT");
        });

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "Failed to start Claude Code: spawn claude ENOENT" }
        ]);
    });

    it("passes any other error through unchanged", async () => {
        vi.mocked(query).mockImplementation(() => {
            throw new Error("the model is overloaded");
        });

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "the model is overloaded" }
        ]);
    });

    it("stringifies a thrown non-Error", async () => {
        vi.mocked(query).mockImplementation(() => {
            throw "kaput";
        });

        expect(await collect([user("hi")], { chatId: nextChatId() })).toEqual([
            { type: "error", error: "kaput" }
        ]);
    });

    it("aborts the agent when the caller's signal fires mid-stream", async () => {
        const controller = new AbortController();
        const addListener = vi.spyOn(controller.signal, "addEventListener");
        const removeListener = vi.spyOn(controller.signal, "removeEventListener");
        mockStream([textDelta("partial"), textDelta("never read")]);

        const turn = runTurn([user("hi")], { chatId: nextChatId(), signal: controller.signal })[Symbol.asyncIterator]();
        const first = await turn.next();
        expect(first.value).toEqual({ type: "text", content: "partial" });

        controller.abort();
        expect(lastCall().options.abortController?.signal.aborted).toBe(true);

        // Closing the consumer runs the cleanup that detaches the listener — it
        // must be the very listener that was attached, or the caller's signal
        // keeps a reference to a dead turn.
        await turn.return?.(undefined);
        expect(removeListener).toHaveBeenCalledWith("abort", addListener.mock.calls[0][1]);
    });

    it("tears the agent down and detaches its listener when the stream ends normally", async () => {
        const controller = new AbortController();
        const removeListener = vi.spyOn(controller.signal, "removeEventListener");
        mockStream([textDelta("all done"), resultMessage()]);

        await collect([user("hi")], { chatId: nextChatId(), signal: controller.signal });

        // Nobody aborted, so only the driver's own controller fires — that is
        // what kills the agent subprocess once the consumer stops reading.
        expect(controller.signal.aborted).toBe(false);
        expect(lastCall().options.abortController?.signal.aborted).toBe(true);
        expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    });
});
