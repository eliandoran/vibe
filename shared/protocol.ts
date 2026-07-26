/**
 * Wire protocol shared by the vibe server and client — adapted from Trilium's
 * `packages/commons/src/lib/llm_api.ts` (LlmMessage / LlmStreamChunk), with the
 * Trilium-specific attachment parts removed: messages here are plain text.
 */

/**
 * Reasoning-effort levels, mirroring Claude Code's own effort setting. The CLI
 * silently downgrades a level the selected model doesn't support.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const DEFAULT_EFFORT: EffortLevel = "high";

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
    /** Reasoning effort for this turn; the server default applies when absent. */
    effort?: EffortLevel;
}

/** A selectable model, as returned by `GET /api/models`. */
export interface ModelOption {
    id: string;
    name: string;
    isDefault?: boolean;
}

// ---- Workspaces -----------------------------------------------------------

/**
 * Where a chat's agent runs. Absent on a chat = the server's default shared
 * workspace (the pre-worktree behavior). Stored on the chat at creation and
 * never changed afterwards — Claude Code keys its session state by cwd, so a
 * chat's directory must stay stable for session resume to work.
 */
export interface ChatWorkspace {
    /** Absolute directory the agent (and the diff panel) operate in. */
    path: string;
    /** "shared" = a registered repo itself; "worktree" = a dedicated worktree. */
    kind: "shared" | "worktree";
    /** Base repository the worktree was created from (worktree only). */
    repo?: string;
    /** Git branch dedicated to this chat, e.g. `vibe/<chatId>` (worktree only). */
    branch?: string;
    /** Commit the worktree branched from, kept as metadata (worktree only). */
    baseCommit?: string;
}

/** What `POST /api/chats` accepts to place the new chat in a workspace. */
export interface WorkspaceRequest {
    kind: "shared" | "worktree";
    /** Registered repo path; the server's default workspace when absent. */
    repo?: string;
}

/** A registered repository, as returned by `GET /api/repos`. */
export interface RepoInfo {
    /** Absolute path of the repository. */
    path: string;
    /** Display name (the directory's basename). */
    name: string;
    /** True for the server's default workspace repo. */
    isDefault?: boolean;
    /** True when the path no longer looks like a git repository (moved/deleted). */
    missing?: boolean;
}

/** A subdirectory in a `GET /api/fs` listing (the repo-picker browser). */
export interface FsEntry {
    name: string;
    /** Absolute path. */
    path: string;
    /** True when the directory looks like a git repository. */
    isRepo: boolean;
}

/** Response of `GET /api/fs` — one directory level of the server's filesystem. */
export interface FsListing {
    /** Absolute path of the listed directory. */
    path: string;
    /** Parent directory; absent at the filesystem root. */
    parent?: string;
    /** True when the listed directory itself looks like a git repository. */
    isRepo: boolean;
    /** Subdirectories only (no files), hidden entries excluded. */
    entries: FsEntry[];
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
    /** Where this chat's agent runs; absent = the default shared workspace. */
    workspace?: ChatWorkspace;
}

/** Full stored chat, as returned by `GET /api/chats/:id`. */
export interface StoredChat extends ChatSummary {
    messages: StoredMessage[];
    model?: string;
    effort?: EffortLevel;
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

// ---- Git diff review ------------------------------------------------------

/** One line inside a diff hunk. */
export interface DiffLine {
    kind: "add" | "del" | "context";
    /** Line text without the leading +/-/space marker. */
    content: string;
}

/** A contiguous change block within a file. */
export interface DiffHunk {
    /** The `@@ -a,b +c,d @@` header, section heading included. */
    header: string;
    lines: DiffLine[];
}

/** The change status of a file in the working tree, relative to HEAD. */
export type DiffStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

/** A single changed file in the workspace diff. */
export interface DiffFile {
    /** Current path (new path for renames; old path for deletions). */
    path: string;
    /** Previous path, present only for renames. */
    oldPath?: string;
    status: DiffStatus;
    additions: number;
    deletions: number;
    /** True when git reports a binary change; `hunks` is then empty. */
    binary: boolean;
    /** True when the path is a recognized image type that can be previewed. */
    image?: boolean;
    hunks: DiffHunk[];
}

/** Response of `GET /api/diff` — the workspace working-tree diff vs HEAD. */
export interface DiffResponse {
    /** False when the workspace is not a git repository; `files` is then empty. */
    isRepo: boolean;
    files: DiffFile[];
}

// ---- Commit history --------------------------------------------------------

/** One commit in the recent history of the workspace's current branch. */
export interface CommitInfo {
    /** Full commit hash — the id used to request the commit's diff. */
    hash: string;
    /** Abbreviated hash, as git formats it. */
    shortHash: string;
    /** First line of the commit message. */
    subject: string;
    author: string;
    /** Author date, ISO 8601. */
    date: string;
}

/** Response of `GET /api/commits` — the tip of the workspace's current branch. */
export interface CommitLogResponse {
    /** False when the workspace is not a git repository; `commits` is then empty. */
    isRepo: boolean;
    /** Current branch; absent when HEAD is detached. */
    branch?: string;
    /** True when HEAD points straight at a commit rather than a branch. */
    detached?: boolean;
    /** Newest first, capped by the server. */
    commits: CommitInfo[];
}

// ---- Managed dev server ---------------------------------------------------

/** Lifecycle state of a workspace's managed dev-server process. */
export type DevServerState = "stopped" | "starting" | "running" | "stopping" | "crashed";

/** Response of `GET /api/devserver` — status of the workspace's managed dev server. */
export interface DevServerStatus {
    /** Absolute path of the workspace this dev server belongs to. */
    workspace: string;
    /** False when the workspace has no dev command configured. */
    configured: boolean;
    /** The configured dev command (e.g. `npm run dev`). */
    command?: string;
    state: DevServerState;
    pid?: number;
    /** Detected (parsed from output) or configured port, when known. */
    port?: number;
    /** `http://localhost:<port>` while the server is starting/running. */
    url?: string;
    /** File the process output is teed to — readable by the agent. */
    logPath?: string;
    /**
     * Port of vibe's preview proxy, which forwards to the dev server. The
     * client builds the iframe URL from its own hostname plus this port, so
     * the preview works from other devices even when the dev server itself
     * only listens on loopback.
     */
    previewPort?: number;
    startedAt?: string;
    /** Details of the most recent process exit, if any. */
    lastExit?: { code: number | null; signal: string | null; at: string };
}

/** Response of `GET /api/devserver/logs`. */
export interface DevServerLogsResponse {
    /** Tail of the captured output, one entry per line. */
    lines: string[];
    logPath?: string;
}

// ---- Subscription usage ----------------------------------------------------

/**
 * One rate-limit bucket from Claude Code's subscription usage endpoint — a
 * single bar in the `/usage`-style sidebar meter.
 */
export interface UsageLimit {
    /** Bucket group, e.g. `"session"` (the 5-hour window) or `"weekly"`. */
    group: string;
    /** Percent of the limit consumed, 0–100. */
    percent: number;
    /** Anthropic's own severity label for the bucket, e.g. `"normal"`. */
    severity: string;
    /** ISO timestamp when this bucket resets, when known. */
    resetsAt?: string;
    /** Label for a model/surface-scoped bucket (e.g. `"Fable"`), when scoped. */
    scopeLabel?: string;
    /** True when this is the bucket currently binding the account. */
    isActive: boolean;
}

/**
 * Response of `GET /api/usage` — Claude subscription quota, the data behind
 * Claude Code's own `/usage` view. Read best-effort from an undocumented
 * endpoint (see `server/usage.ts`), so `error` may be set with `limits` empty.
 */
export interface UsageResponse {
    limits: UsageLimit[];
    /** ISO time the server last fetched this from Anthropic. */
    fetchedAt: string;
    /** True when `limits` is the last good data served past a failed refresh. */
    stale?: boolean;
    /** Set when usage is unavailable (not authenticated, rate limited, …). */
    error?: string;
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
