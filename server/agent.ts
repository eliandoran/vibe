/**
 * The agent driver — runs one chat turn by driving Claude Code through the
 * Claude Agent SDK. Adapted from Trilium's
 * `apps/server/src/services/llm/providers/claude_agent.ts`, with the isolation
 * inverted for a coding machine:
 *
 *   - the agent runs IN the workspace repo (cwd), with every built-in tool
 *     (Read/Edit/Write/Bash/Glob/Grep/…) enabled and permissions bypassed —
 *     the deployment is expected to be sandboxed (VM/container);
 *   - the repo's own CLAUDE.md, skills and settings load (`settingSources`),
 *     and the standard Claude Code system prompt is used;
 *   - Trilium's note tools, note hints and attachment handling are gone.
 *
 * What carries over unchanged: session-per-chat with transcript-hash resume,
 * reseeding a fresh session from the replayed transcript when history diverged
 * or the session was lost, SDK stream-event → chunk mapping, and abort
 * propagation when the client disconnects.
 */

import { type Options as AgentOptions, query, type SDKAssistantMessage, type SDKMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";

import { errorMessage } from "../shared/errors.ts";
import { DEFAULT_EFFORT, type ChatMessage, type EffortLevel, type StreamChunk } from "../shared/protocol.ts";
import { resolveClaudeBinaryPath } from "./claude_binary.ts";
import { expandCommand } from "./commands.ts";
import { PORT, WORKSPACE_DIR } from "./config.ts";
import { getDevServerStatus } from "./devserver.ts";
import { getDefaultModelId, getModelName } from "./models.ts";
import { getSession, rememberSession } from "./sessions.ts";

/** Upper bound on assistant↔tool round-trips within one chat turn. */
const MAX_TURNS = 250;

export interface TurnConfig {
    chatId: string;
    /** Directory the agent runs in; the shared workspace when absent. */
    cwd?: string;
    model?: string;
    effort?: EffortLevel;
    signal?: AbortSignal;
}

/** Run one chat turn, yielding protocol chunks as the agent streams. */
export async function* runTurn(messages: ChatMessage[], config: TurnConfig): AsyncIterable<StreamChunk> {
    if (config.signal?.aborted) {
        // The abort listener below would never fire for an already-aborted
        // signal — and the client is gone anyway, so don't spawn an agent
        // subprocess nobody will read from.
        return;
    }

    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== "user") {
        yield { type: "error", error: "The last message must be a user message." };
        return;
    }

    const history = messages.slice(0, -1);
    const historyHash = hashTranscript(history);

    // Resume the existing agent session only when the transcript the client
    // sent still matches what that session last saw; any divergence (edited
    // history, lost mapping, wiped ~/.claude) reseeds a fresh session.
    const stored = getSession(config.chatId);
    const resume = stored && stored.transcriptHash === historyHash ? stored.sessionId : undefined;

    // Expand a vibe slash command (e.g. `/commit`) to its full instruction for
    // the agent only — the stored/replayed message stays terse.
    const liveText = expandCommand(lastMessage.content);
    const prompt = !resume && history.length > 0
        ? `${buildHistoryReplay(history)}\n\n${liveText}`
        : liveText;

    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    config.signal?.addEventListener("abort", onAbort, { once: true });

    const model = config.model || await getDefaultModelId();
    const modelDisplayName = await getModelName(model) ?? model;
    let sessionId: string | undefined;
    let assistantText = "";
    // tool_use id → name, for labelling results; also serves as the guard
    // that only results belonging to *this* turn's tool calls are emitted.
    const toolNamesById = new Map<string, string>();
    // streaming block index → tool_use id, for input-delta attribution
    const toolIdsByBlockIndex = new Map<number, string>();

    try {
        const response = query({
            prompt,
            options: {
                ...await buildBaseOptions(config.cwd ?? WORKSPACE_DIR, config.chatId),
                model,
                effort: config.effort ?? DEFAULT_EFFORT,
                resume,
                includePartialMessages: true,
                maxTurns: MAX_TURNS,
                abortController
            }
        });

        for await (const message of response) {
            sessionId = takeSessionId(message) ?? sessionId;

            switch (message.type) {
                case "stream_event": {
                    if (message.parent_tool_use_id !== null) {
                        break; // subagent traffic — not part of the visible reply
                    }
                    const event = message.event;
                    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
                        toolIdsByBlockIndex.set(event.index, event.content_block.id);
                        toolNamesById.set(event.content_block.id, event.content_block.name);
                        yield {
                            type: "tool_input_start",
                            toolCallId: event.content_block.id,
                            toolName: event.content_block.name
                        };
                    } else if (event.type === "content_block_delta") {
                        if (event.delta.type === "text_delta") {
                            assistantText += event.delta.text;
                            yield { type: "text", content: event.delta.text };
                        } else if (event.delta.type === "thinking_delta") {
                            yield { type: "thinking", content: event.delta.thinking };
                        } else if (event.delta.type === "input_json_delta") {
                            const toolCallId = toolIdsByBlockIndex.get(event.index);
                            if (toolCallId) {
                                yield { type: "tool_input_delta", toolCallId, delta: event.delta.partial_json };
                            }
                        }
                    }
                    break;
                }

                case "assistant": {
                    if (message.parent_tool_use_id !== null) {
                        break;
                    }
                    const authError = describeAssistantError(message);
                    if (authError) {
                        yield { type: "error", error: authError };
                        break;
                    }
                    // Text/thinking already streamed via stream_events; only
                    // the completed tool calls are emitted from the full message.
                    for (const block of message.message.content) {
                        if (block.type === "tool_use") {
                            toolNamesById.set(block.id, block.name);
                            yield {
                                type: "tool_use",
                                toolCallId: block.id,
                                toolName: block.name,
                                toolInput: (block.input ?? {}) as Record<string, unknown>
                            };
                        }
                    }
                    break;
                }

                case "user": {
                    if (message.parent_tool_use_id !== null) {
                        break;
                    }
                    const content = message.message.content;
                    if (!Array.isArray(content)) {
                        break;
                    }
                    for (const block of content) {
                        if (block.type !== "tool_result" || !block.tool_use_id) {
                            continue;
                        }
                        // Only surface results for tool calls made this turn —
                        // this also filters any replayed history on resume.
                        const toolName = toolNamesById.get(block.tool_use_id);
                        if (toolName === undefined) {
                            continue;
                        }
                        yield {
                            type: "tool_result",
                            toolCallId: block.tool_use_id,
                            toolName,
                            result: flattenToolResult(block.content),
                            isError: block.is_error === true
                        };
                    }
                    break;
                }

                case "result": {
                    if (message.subtype !== "success") {
                        const errors = "errors" in message && message.errors.length > 0
                            ? message.errors.join("; ")
                            : `Agent stopped: ${message.subtype}`;
                        yield { type: "error", error: errors };
                    }
                    yield {
                        type: "usage",
                        usage: {
                            promptTokens: message.usage.input_tokens,
                            completionTokens: message.usage.output_tokens,
                            totalTokens: message.usage.input_tokens + message.usage.output_tokens,
                            model: modelDisplayName
                        }
                    };
                    break;
                }

                default:
                    break;
            }
        }

        if (sessionId) {
            rememberSession(config.chatId, {
                sessionId,
                transcriptHash: hashTranscript([
                    ...messages,
                    { role: "assistant", content: assistantText }
                ])
            });
        }

        yield { type: "done" };
    } catch (error) {
        yield { type: "error", error: describeAgentError(error) };
    } finally {
        config.signal?.removeEventListener("abort", onAbort);
        abortController.abort();
    }
}

/** Options shared by every agent invocation, anchored to the turn's cwd. */
async function buildBaseOptions(cwd: string, chatId: string): Promise<AgentOptions> {
    const binaryPath = await resolveClaudeBinaryPath();
    const options: AgentOptions = {
        // Prefer the machine's own Claude Code install; fall back to the SDK's
        // bundled executable when none is found.
        ...(binaryPath ? { pathToClaudeCodeExecutable: binaryPath } : {}),
        cwd,
        // The standard Claude Code system prompt — this is a coding agent —
        // plus a guardrail: leave committing to the user (the Commit button /
        // `/commit`), so review happens before anything lands in git history.
        // On a `/commit` turn the agent sees an explicit request to commit, so
        // this same rule permits it there without any special-casing.
        systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append:
                "Version control: do NOT create git commits or run `git commit` " +
                "/ `git push` on your own initiative. Edit and create files " +
                "freely, but leave committing to the user so they can review the " +
                "diff first. Only commit when the user's message explicitly asks " +
                "you to." +
                buildDevServerNote(cwd, chatId)
        },
        // Load the workspace repo's CLAUDE.md, skills, and settings, plus the
        // machine user's own configuration.
        settingSources: ["user", "project", "local"],
        // Full autonomy: every built-in tool, no permission prompts. The
        // deployment is expected to be sandboxed (VM/container) — see README.
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        // Stream readable (summarized) thinking — without an explicit display
        // mode the thought text never reaches the stream, only token counts.
        // The CLI downgrades gracefully for models without adaptive thinking.
        thinking: { type: "adaptive", display: "summarized" }
    };

    // On Windows the resolved binary is typically a .cmd batch file (npm
    // shim). Node's spawn() cannot execute .cmd files directly — it must
    // delegate to cmd.exe via `shell: true`. The SDK spawns without a
    // shell, so we override the spawn to add it.
    if (binaryPath && process.platform === "win32" && binaryPath.endsWith(".cmd")) {
        options.spawnClaudeCodeProcess = ({ command, args, cwd, env, signal }) => {
            return nodeSpawn(command, args, {
                cwd, env, signal, shell: true, stdio: "pipe"
            }) as unknown as SpawnedProcess;
        };
    }

    return options;
}

/**
 * System-prompt addendum about the workspace's managed dev server (see
 * devserver.ts). Two goals: stop the agent from spawning its own dev server
 * (which would hang the turn or double-start on a bumped port), and hand it
 * the captured output so it can read compile errors and stack traces from the
 * running instance while debugging. The vibe API is unauthenticated on
 * localhost, so restart/start are exposed to the agent as plain curl calls.
 *
 * When the workspace has no dev server configured, the note instead documents
 * the `.vibe.json` format so the agent can write one itself — a repo vibe has
 * never seen before is otherwise stuck without a preview, and the agent is the
 * one that can read package.json/Makefile and tell what the dev command is.
 *
 * Dev servers are workspace-scoped: each chat's workspace (shared repo or
 * worktree) may have its own, so the curl endpoints carry the chatId that the
 * API resolves back to this turn's workspace directory.
 */
function buildDevServerNote(cwd: string, chatId: string): string {
    const dev = getDevServerStatus(cwd);
    const api = `http://localhost:${PORT}/api/devserver`;
    const scope = `?chatId=${chatId}`;
    if (!dev.configured) {
        return (
            "\n\nDev server: this workspace has none configured, so there is no " +
            "preview and no captured output. If the user asks to run, preview or " +
            "visually verify the app — or you need the app running to check your " +
            "own change — work out how this repo is normally started (package.json " +
            "scripts, Makefile, README) and write `.vibe.json` in the workspace " +
            'root: `{ "devCommand": "npm run dev", "devPort": 5173, "devAutostart": true }`. ' +
            "`devCommand` (required) is a shell command line run from the workspace " +
            "root; it must stay in the foreground — no `&`, no daemon flag — since " +
            "vibe supervises the process and captures its stdout/stderr. `devPort` " +
            "(optional) is the port the app is previewed on; vibe also exports it as " +
            "`PORT` to the command, and without it the port is guessed from the " +
            "command's output — set it explicitly when the command starts several " +
            "processes, naming the one serving the UI. `devAutostart` (optional, " +
            "default true) starts the server when vibe boots. Ask the user before " +
            "guessing at a command that has side effects (migrations, deploys). " +
            `Once the file exists, start it with: curl -s -X POST "${api}/start${scope}" ` +
            "— never spawn a dev server with your own Bash tool; the response " +
            "reports the log path to read for compile errors and stack traces."
        );
    }
    if (dev.state === "running" || dev.state === "starting") {
        return (
            `\n\nDev server: vibe manages this workspace's dev server (\`${dev.command}\`); ` +
            `it is ${dev.state} now${dev.url ? ` at ${dev.url}` : ""}. Do NOT start your own ` +
            "dev server — assume edits hot-reload against the running instance. Its " +
            `stdout/stderr is captured to ${dev.logPath}; read that file to see compile ` +
            "errors, stack traces, and hot-reload output when verifying your changes. " +
            "If a change requires a full process restart (dev-server config, .env, " +
            `dependency installs), run: curl -s -X POST "${api}/restart${scope}"`
        );
    }
    return (
        `\n\nDev server: vibe manages this workspace's dev server (\`${dev.command}\`), ` +
        `currently not running (state: ${dev.state}). Do NOT spawn a dev server with ` +
        `your own Bash tool. To start the managed one, run: curl -s -X POST "${api}/start${scope}" ` +
        `— its output is then captured to ${dev.logPath} for you to read.`
    );
}

/**
 * Stable hash of a transcript (roles + text only). Used to detect whether the
 * history the client sent still matches what the mapped agent session saw.
 */
export function hashTranscript(messages: ChatMessage[]): string {
    const normalized = messages.map(m => [m.role, m.content.trim()]);
    return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/**
 * First prompt of a reseeded session: replays the retained transcript as
 * context so the agent can continue a conversation whose session was lost or
 * diverged (edited history, wiped agent state).
 */
function buildHistoryReplay(history: ChatMessage[]): string {
    const transcript = history
        .map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
        .join("\n\n");
    return `<conversation_history>\nThis is the prior conversation between the user and you. Continue it naturally; do not mention this replay.\n\n${transcript}\n</conversation_history>`;
}

function flattenToolResult(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map(block => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
            .filter(Boolean)
            .join("\n");
    }
    return content == null ? "" : JSON.stringify(content);
}

function takeSessionId(message: SDKMessage): string | undefined {
    return "session_id" in message && typeof message.session_id === "string" ? message.session_id : undefined;
}

/** Map SDK-level assistant errors to actionable messages. */
function describeAssistantError(message: SDKAssistantMessage): string | undefined {
    if (!message.error) {
        return undefined;
    }
    if (message.error === "authentication_failed" || message.error === "oauth_org_not_allowed") {
        return "Claude Code is not authenticated. Run `claude /login` on the machine running the vibe server to sign in with your Claude subscription (or set an API key).";
    }
    return `Claude Agent error: ${message.error}`;
}

function describeAgentError(error: unknown): string {
    const text = errorMessage(error);
    if (/ENOENT|spawn/i.test(text)) {
        return `Failed to start Claude Code: ${text}`;
    }
    return text;
}
