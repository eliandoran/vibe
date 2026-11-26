/**
 * Managed dev servers — vibe owns the workspace's dev-server process instead of
 * letting the agent spawn one inside a turn (where it hangs the turn until
 * timeout, dies with the session, or double-starts on a bumped port).
 *
 * The registry is keyed by resolved workspace path. Today the server has
 * exactly one workspace, but nothing here assumes that — every entry point
 * takes a workspace dir, so worktree-per-chat later means more map entries,
 * not a rewrite.
 *
 * Output handling serves two consumers:
 *   - a ring buffer of recent lines for the logs API (the client's log view);
 *   - a tee to a file under DATA_DIR/devservers/ that the *agent* is pointed
 *     at via its system prompt (see agent.ts), so it can read compile errors
 *     and stack traces from the running instance while debugging.
 *
 * Lifecycle: `starting` flips to `running` when a local URL is parsed from the
 * output (Vite/Next/CRA all print one) or after a grace period. Unexpected
 * exits auto-restart with exponential backoff; repeated fast crashes settle in
 * `crashed` until an explicit start. Processes are spawned in their own
 * process group so stop kills the whole tree (npm → node → esbuild …).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { DevServerLogsResponse, DevServerStatus } from "../shared/protocol.ts";
import { DATA_DIR, DEV_AUTOSTART, DEV_COMMAND, DEV_PORT } from "./config.ts";

/** Max lines kept in the in-memory ring buffer for the logs API. */
const MAX_LOG_LINES = 2000;
/** `starting` becomes `running` after this long even if no URL was parsed. */
const RUNNING_FALLBACK_MS = 10_000;
/** An exit after at least this much uptime resets the crash-restart counter. */
const STABLE_UPTIME_MS = 60_000;
/** Give up auto-restarting after this many consecutive fast crashes. */
const MAX_RESTART_ATTEMPTS = 5;
/** SIGTERM → SIGKILL escalation delay when stopping. */
const KILL_GRACE_MS = 5_000;

export interface DevServerConfig {
    command: string;
    port?: number;
    autostart: boolean;
}

interface Managed {
    workspaceDir: string;
    config: DevServerConfig;
    logPath: string;
    state: DevServerStatus["state"];
    child?: ChildProcess;
    logStream?: fs.WriteStream;
    /** Recent output lines (ring buffer); survives auto-restarts. */
    lines: string[];
    /** Incomplete trailing line carried between output chunks. */
    partial: string;
    detectedPort?: number;
    startedAt?: number;
    lastExit?: DevServerStatus["lastExit"];
    restartAttempts: number;
    restartTimer?: ReturnType<typeof setTimeout>;
    runningTimer?: ReturnType<typeof setTimeout>;
    killTimer?: ReturnType<typeof setTimeout>;
}

const servers = new Map<string, Managed>();

/**
 * Per-workspace dev-server configuration. Resolution order:
 *   1. `.vibe.json` in the workspace root — `{ "devCommand": "npm run dev",
 *      "devPort": 5173, "devAutostart": true }`. This is the multi-workspace
 *      path: the config travels with the repo being worked on.
 *   2. `VIBE_DEV_COMMAND` / `VIBE_DEV_PORT` / `VIBE_DEV_AUTOSTART` env vars,
 *      as the single-workspace fallback.
 */
export function resolveDevServerConfig(workspaceDir: string): DevServerConfig | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(workspaceDir, ".vibe.json"), "utf8"));
        if (typeof parsed?.devCommand === "string" && parsed.devCommand) {
            return {
                command: parsed.devCommand,
                port: Number.isInteger(parsed.devPort) ? parsed.devPort : undefined,
                autostart: parsed.devAutostart !== false
            };
        }
    } catch {
        // absent or malformed → fall through to env config
    }
    if (DEV_COMMAND) {
        return { command: DEV_COMMAND, port: DEV_PORT, autostart: DEV_AUTOSTART };
    }
    return undefined;
}

export function getDevServerStatus(workspaceDir: string): DevServerStatus {
    const dir = path.resolve(workspaceDir);
    return statusOf(servers.get(dir), dir);
}

/**
 * Start (or return the already-running) dev server for a workspace. Returns
 * immediately with state `starting`; the port/url fills in as output is
 * parsed. Throws when no dev command is configured.
 */
export function startDevServer(workspaceDir: string): DevServerStatus {
    const dir = path.resolve(workspaceDir);
    const existing = servers.get(dir);
    if (existing && (existing.state === "starting" || existing.state === "running")) {
        return statusOf(existing, dir);
    }
    if (existing?.state === "stopping") {
        throw new Error("Dev server is still stopping; retry in a moment.");
    }
    const config = resolveDevServerConfig(dir);
    if (!config) {
        throw new Error(
            "No dev command configured for this workspace. Set \"devCommand\" in " +
            "the workspace's .vibe.json, or the VIBE_DEV_COMMAND env var."
        );
    }
    // Fresh entry on every explicit start: re-read config, clear the buffer
    // and crash counters. `lastExit` carries over as context.
    const m: Managed = {
        workspaceDir: dir,
        config,
        logPath: logPathFor(dir),
        state: "stopped",
        lines: [],
        partial: "",
        lastExit: existing?.lastExit,
        restartAttempts: 0
    };
    servers.set(dir, m);
    spawnProcess(m, /* truncateLog */ true);
    return statusOf(m, dir);
}

/** Stop a workspace's dev server (and cancel any pending auto-restart). */
export async function stopDevServer(workspaceDir: string): Promise<DevServerStatus> {
    const dir = path.resolve(workspaceDir);
    const m = servers.get(dir);
    if (!m) {
        return statusOf(undefined, dir);
    }
    clearTimeout(m.restartTimer);
    m.restartTimer = undefined;
    const child = m.child;
    if (!child) {
        m.state = "stopped";
        return statusOf(m, dir);
    }
    m.state = "stopping";
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    killTree(child, "SIGTERM");
    m.killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    await exited;
    return statusOf(m, dir);
}

export async function restartDevServer(workspaceDir: string): Promise<DevServerStatus> {
    await stopDevServer(workspaceDir);
    return startDevServer(workspaceDir);
}

/** Tail of the captured output for the logs API. */
export function getDevServerLogs(workspaceDir: string, lines = 200): DevServerLogsResponse {
    const m = servers.get(path.resolve(workspaceDir));
    return {
        lines: m ? m.lines.slice(-Math.max(1, lines)) : [],
        logPath: m?.logPath
    };
}

/** Start the dev server at boot when the workspace config asks for it. */
export function autostartDevServer(workspaceDir: string): void {
    const config = resolveDevServerConfig(workspaceDir);
    if (!config?.autostart) {
        return;
    }
    try {
        startDevServer(workspaceDir);
        console.log(`[vibe] dev server: ${config.command} (autostart)`);
    } catch (error) {
        console.error("[vibe] dev server autostart failed:", error);
    }
}

/** Stop every managed process — server shutdown; detached children would outlive us. */
export async function stopAllDevServers(): Promise<void> {
    await Promise.all(
        [...servers.keys()].map(dir => stopDevServer(dir).catch(() => undefined))
    );
}

// ---- internals -------------------------------------------------------------

function spawnProcess(m: Managed, truncateLog: boolean): void {
    fs.mkdirSync(path.dirname(m.logPath), { recursive: true });
    m.logStream = fs.createWriteStream(m.logPath, { flags: truncateLog ? "w" : "a" });
    m.logStream.write(`[vibe] $ ${m.config.command}  (cwd: ${m.workspaceDir})\n`);

    // shell:true — the command is a full command line ("npm run dev").
    // detached (POSIX) puts the shell in its own process group so stop can
    // signal the entire tree via the negative pid.
    const child = spawn(m.config.command, {
        cwd: m.workspaceDir,
        shell: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            // Plain output: the log is parsed for the port and read by the agent.
            FORCE_COLOR: "0",
            NO_COLOR: "1",
            ...(m.config.port !== undefined ? { PORT: String(m.config.port) } : {})
        }
    });

    m.child = child;
    m.state = "starting";
    m.startedAt = Date.now();
    m.detectedPort = undefined;

    child.stdout?.on("data", (chunk: Buffer) => appendOutput(m, chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendOutput(m, chunk));
    child.on("error", err => {
        pushLine(m, `[vibe] failed to spawn dev server: ${err.message}`);
        if (child.pid === undefined) {
            // spawn failed outright — no "exit" event will follow
            handleExit(m, child, null, null);
        }
    });
    child.on("exit", (code, signal) => handleExit(m, child, code, signal));

    // Not every server prints a parseable URL; don't stay "starting" forever.
    m.runningTimer = setTimeout(() => {
        if (m.state === "starting" && m.child === child) {
            m.state = "running";
        }
    }, RUNNING_FALLBACK_MS);
}

function handleExit(m: Managed, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (m.child !== child) {
        return; // a newer spawn superseded this process
    }
    clearTimeout(m.runningTimer);
    clearTimeout(m.killTimer);
    m.child = undefined;
    m.logStream?.end();
    m.logStream = undefined;
    m.lastExit = { code, signal, at: new Date().toISOString() };

    if (m.state === "stopping") {
        m.state = "stopped";
        pushLine(m, "[vibe] dev server stopped");
        return;
    }

    pushLine(m, `[vibe] dev server exited unexpectedly (code ${code}, signal ${signal})`);
    // `spawnProcess` stamps `startedAt` before it registers the listener that
    // gets us here, so there is always a start time to measure from.
    const uptime = Date.now() - m.startedAt!;
    if (uptime >= STABLE_UPTIME_MS) {
        m.restartAttempts = 0;
    }
    if (m.restartAttempts >= MAX_RESTART_ATTEMPTS) {
        m.state = "crashed";
        pushLine(m, `[vibe] giving up after ${m.restartAttempts} rapid crashes — fix the cause, then start it again`);
        return;
    }
    m.restartAttempts += 1;
    const delay = Math.min(1000 * 2 ** (m.restartAttempts - 1), 30_000);
    m.state = "starting";
    pushLine(m, `[vibe] restarting in ${delay}ms (attempt ${m.restartAttempts}/${MAX_RESTART_ATTEMPTS})`);
    m.restartTimer = setTimeout(() => spawnProcess(m, /* truncateLog */ false), delay);
}

function appendOutput(m: Managed, chunk: Buffer): void {
    const cleaned = stripAnsi(chunk.toString("utf8"));
    m.logStream?.write(cleaned);

    const text = m.partial + cleaned;
    const parts = text.split(/\r?\n/);
    // `split` always yields at least one element; the last is whatever follows
    // the final newline — the incomplete line to carry into the next chunk.
    m.partial = parts.pop()!;
    if (m.partial.length > 8192) {
        // pathological line with no newline — flush it rather than grow forever
        parts.push(m.partial);
        m.partial = "";
    }
    for (const line of parts) {
        if (line.trim()) {
            pushLine(m, line);
        }
    }

    // Local URL detection ("Local: http://localhost:5173/"). First URL wins,
    // except that a URL on the *configured* port always wins — compound
    // commands print several (API server first, client dev server second),
    // and the configured port is the one meant for previewing.
    const settled = m.detectedPort !== undefined
        && (m.config.port === undefined || m.detectedPort === m.config.port);
    if (!settled) {
        for (const match of text.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[:0-9a-fA-F]*\]):(\d{2,5})/g)) {
            const port = Number(match[1]);
            if (m.detectedPort === undefined || port === m.config.port) {
                m.detectedPort = port;
            }
            if (port === m.config.port) {
                break;
            }
        }
        if (m.detectedPort !== undefined && m.state === "starting") {
            clearTimeout(m.runningTimer);
            m.state = "running";
        }
    }
}

function pushLine(m: Managed, line: string): void {
    m.lines.push(line);
    if (m.lines.length > MAX_LOG_LINES) {
        m.lines.splice(0, m.lines.length - MAX_LOG_LINES);
    }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined || child.exitCode !== null) {
        return;
    }
    try {
        if (process.platform === "win32") {
            // No process groups on Windows; the shell's children may survive.
            child.kill();
        } else {
            process.kill(-child.pid, signal); // negative pid → whole group
        }
    } catch {
        // already gone
    }
}

function statusOf(m: Managed | undefined, dir: string): DevServerStatus {
    const config = m?.config ?? resolveDevServerConfig(dir);
    const port = m?.detectedPort ?? config?.port;
    const live = m !== undefined && (m.state === "starting" || m.state === "running");
    return {
        workspace: dir,
        configured: config !== undefined,
        // `previewPort` is not set here: the API layer injects the workspace's
        // own preview-proxy port (see ensurePreviewProxy) into responses.
        ...(config ? { command: config.command } : {}),
        state: m?.state ?? "stopped",
        ...(m?.child?.pid !== undefined ? { pid: m.child.pid } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(live && port !== undefined ? { url: `http://localhost:${port}` } : {}),
        ...(m ? { logPath: m.logPath } : config ? { logPath: logPathFor(dir) } : {}),
        ...(m?.startedAt !== undefined ? { startedAt: new Date(m.startedAt).toISOString() } : {}),
        ...(m?.lastExit ? { lastExit: m.lastExit } : {})
    };
}

/** Log file for a workspace: readable name plus a path hash to avoid collisions. */
function logPathFor(workspaceDir: string): string {
    const hash = createHash("sha256").update(workspaceDir).digest("hex").slice(0, 8);
    return path.join(DATA_DIR, "devservers", `${path.basename(workspaceDir)}-${hash}.log`);
}

/** Strip ANSI escape sequences (colors, cursor moves, OSC titles). */
function stripAnsi(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}
