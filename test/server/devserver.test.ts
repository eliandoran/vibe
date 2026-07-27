import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sandboxDir } from "../setup/server.ts";

/**
 * `spawn` is replaced wholesale: the module's whole job is supervising a child
 * process, and driving a fake one is the only way to make output, crashes and
 * restart backoff deterministic. Nothing here ever starts a real dev server.
 */
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

type DevServerModule = typeof import("../../server/devserver.ts");

const DEV_ENV = ["VIBE_DEV_COMMAND", "VIBE_DEV_PORT", "VIBE_DEV_AUTOSTART"] as const;

/** Minimal stand-in for a spawned dev server: drive stdout/stderr and exits. */
class FakeChild extends EventEmitter {
    stdout: PassThrough | null = new PassThrough();
    stderr: PassThrough | null = new PassThrough();
    exitCode: number | null = null;
    kill = vi.fn(() => true);
    exited = false;

    constructor(readonly pid: number | undefined) {
        super();
    }

    out(text: string): void {
        this.stdout?.emit("data", Buffer.from(text, "utf8"));
    }

    err(text: string): void {
        this.stderr?.emit("data", Buffer.from(text, "utf8"));
    }

    exit(code: number | null, signal: NodeJS.Signals | null = null): void {
        this.exited = true;
        this.exitCode = code;
        this.emit("exit", code, signal);
    }
}

/**
 * The tee to DATA_DIR is captured in memory: `fs.createWriteStream` opens its
 * fd asynchronously, so a real one would still be opening after the sandbox
 * directory is torn down. Capturing it also makes the tee assertable.
 */
class FakeLogStream extends Writable {
    text = "";
    ended = false;

    constructor(readonly logPath: string, readonly flags: string) {
        super();
    }

    override _write(chunk: Buffer, _encoding: string, done: () => void): void {
        this.text += chunk.toString("utf8");
        done();
    }

    override end(...args: unknown[]): this {
        this.ended = true;
        return super.end(...(args as []));
    }
}

let mod: DevServerModule;
let spawned: FakeChild[] = [];
let logStreams: FakeLogStream[] = [];
let nextPid = 5000;
let killSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
/** Fixed start for the faked clock, so reported timestamps are exact values. */
const CLOCK_START_ISO = "2024-01-01T12:00:00.000Z";

function newChild(): FakeChild {
    const child = new FakeChild(nextPid++);
    spawned.push(child);
    return child;
}

/** A child that never got a pid — what `spawn` yields when exec fails. */
function newPidlessChild(): FakeChild {
    const child = new FakeChild(undefined);
    spawned.push(child);
    return child;
}

/** The n-th spawned child (defaults to the most recent one). */
function child(index = spawned.length - 1): FakeChild {
    return spawned[index];
}

/**
 * devserver.ts keeps a module-level registry and config.ts reads env at import
 * time, so every case gets a freshly imported module.
 */
async function load(env: Partial<Record<(typeof DEV_ENV)[number], string>> = {}): Promise<DevServerModule> {
    for (const key of DEV_ENV) {
        delete process.env[key];
    }
    Object.assign(process.env, env);
    vi.resetModules();
    mod = await import("../../server/devserver.ts");
    return mod;
}

let workspaceCounter = 0;

/** A sandbox workspace, optionally carrying a `.vibe.json`. */
function workspace(config?: Record<string, unknown>, name = `ws-${workspaceCounter++}`): string {
    const dir = sandboxDir(name);
    if (config !== undefined) {
        fs.writeFileSync(path.join(dir, ".vibe.json"), JSON.stringify(config));
    }
    return dir;
}

/**
 * The log path devserver.ts is expected to derive, recomputed here rather than
 * read back off the status, so the name *and* the collision-avoiding hash are
 * both actually asserted.
 */
function expectedLogPath(dir: string): string {
    const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    return path.join(process.env.VIBE_DATA_DIR!, "devservers", `${path.basename(dir)}-${hash}.log`);
}

/** A sandbox workspace whose `.vibe.json` holds arbitrary (possibly bad) text. */
function rawWorkspace(text: string): string {
    const dir = sandboxDir(`ws-${workspaceCounter++}`);
    fs.writeFileSync(path.join(dir, ".vibe.json"), text);
    return dir;
}

function logsOf(dir: string): string[] {
    return mod.getDevServerLogs(dir, 10_000).lines;
}

beforeEach(async () => {
    spawned = [];
    logStreams = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => newChild());
    vi.spyOn(fs, "createWriteStream").mockImplementation(((target: string, options?: { flags?: string }) => {
        const stream = new FakeLogStream(target, options?.flags ?? "w");
        logStreams.push(stream);
        return stream;
    }) as unknown as typeof fs.createWriteStream);
    // Real signals must never leave this process: the fake pids are arbitrary.
    killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.parse(CLOCK_START_ISO) });
    await load();
});

afterEach(() => {
    // Let every still-live child exit so its log stream is closed, then drop
    // the auto-restart timers those exits scheduled.
    for (const c of spawned) {
        if (!c.exited) {
            c.exit(0, "SIGTERM");
        }
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    Object.defineProperty(process, "platform", platformDescriptor);
    vi.restoreAllMocks();
    for (const key of DEV_ENV) {
        delete process.env[key];
    }
});

describe("resolveDevServerConfig", () => {
    it("reads the command, port and autostart flag from the workspace's .vibe.json", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173, devAutostart: true });
        expect(mod.resolveDevServerConfig(dir)).toEqual({ command: "npm run dev", port: 5173, autostart: true });
    });

    it("autostarts by default when .vibe.json omits devAutostart", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        expect(mod.resolveDevServerConfig(dir)).toEqual({ command: "npm run dev", port: undefined, autostart: true });
    });

    it("ignores a devPort that is not an integer", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: "5173" });
        expect(mod.resolveDevServerConfig(dir)?.port).toBeUndefined();
    });

    it("honours devAutostart: false", () => {
        const dir = workspace({ devCommand: "npm run dev", devAutostart: false });
        expect(mod.resolveDevServerConfig(dir)?.autostart).toBe(false);
    });

    it("returns undefined for a workspace with no .vibe.json and no env fallback", () => {
        expect(mod.resolveDevServerConfig(workspace())).toBeUndefined();
    });

    it("returns undefined for malformed .vibe.json with no env fallback", () => {
        expect(mod.resolveDevServerConfig(rawWorkspace("{ not json"))).toBeUndefined();
    });

    it("returns undefined when .vibe.json parses to null", () => {
        expect(mod.resolveDevServerConfig(rawWorkspace("null"))).toBeUndefined();
    });

    it("returns undefined when devCommand is an empty string", () => {
        expect(mod.resolveDevServerConfig(workspace({ devCommand: "" }))).toBeUndefined();
    });

    it("falls back to the VIBE_DEV_* env vars when .vibe.json has no command", async () => {
        await load({ VIBE_DEV_COMMAND: "make serve", VIBE_DEV_PORT: "44000", VIBE_DEV_AUTOSTART: "0" });
        expect(mod.resolveDevServerConfig(workspace())).toEqual({
            command: "make serve",
            port: 44000,
            autostart: false
        });
    });

    it("prefers .vibe.json over the env fallback", async () => {
        await load({ VIBE_DEV_COMMAND: "make serve" });
        const dir = workspace({ devCommand: "npm run dev" });
        expect(mod.resolveDevServerConfig(dir)?.command).toBe("npm run dev");
    });
});

describe("startDevServer", () => {
    it("spawns the configured command in the workspace, detached and shelled", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        const status = mod.startDevServer(dir);

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const [command, options] = spawnMock.mock.calls[0] as [string, Record<string, unknown>];
        expect(command).toBe("npm run dev");
        expect(options).toMatchObject({ cwd: dir, shell: true, detached: true });
        expect((options.env as Record<string, string>).PORT).toBe("5173");
        expect((options.env as Record<string, string>).NO_COLOR).toBe("1");
        expect(status).toMatchObject({ state: "starting", configured: true, command: "npm run dev", pid: child().pid });
    });

    it("omits PORT from the child environment when no port is configured", () => {
        mod.startDevServer(workspace({ devCommand: "npm run dev" }));
        const options = spawnMock.mock.calls[0][1] as { env: Record<string, string> };
        expect(options.env.PORT).toBeUndefined();
    });

    it("returns the existing entry instead of spawning twice while starting", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        const first = mod.startDevServer(dir);
        const second = mod.startDevServer(dir);
        expect(second).toEqual(first);
        expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("returns the existing entry instead of spawning twice while running", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("Local: http://localhost:5173/\n");
        expect(mod.startDevServer(dir).state).toBe("running");
        expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("throws while the previous process is still stopping", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const stopping = mod.stopDevServer(dir);
        expect(() => mod.startDevServer(dir)).toThrow(/still stopping/);
        child().exit(0, "SIGTERM");
        await stopping;
    });

    it("throws when the workspace has no dev command configured", () => {
        expect(() => mod.startDevServer(workspace())).toThrow(/No dev command configured/);
    });

    it("carries the previous exit over into a fresh start", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const stopping = mod.stopDevServer(dir);
        child().exit(3, null);
        await stopping;

        const restarted = mod.startDevServer(dir);
        expect(restarted.lastExit).toMatchObject({ code: 3, signal: null });
        expect(restarted.state).toBe("starting");
    });

    it("tolerates a child that exposes no stdout or stderr streams", () => {
        spawnMock.mockImplementationOnce(() => {
            const c = newChild();
            c.stdout = null;
            c.stderr = null;
            return c;
        });
        const dir = workspace({ devCommand: "npm run dev" });
        expect(mod.startDevServer(dir).state).toBe("starting");
    });
});

describe("starting → running", () => {
    it("flips to running as soon as a local URL is printed", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("  ➜  Local:   http://localhost:5173/\n");
        expect(mod.getDevServerStatus(dir)).toMatchObject({
            state: "running",
            port: 5173,
            url: "http://localhost:5173"
        });
    });

    it("flips to running after the fallback grace period when no URL is printed", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("compiling...\n");
        expect(mod.getDevServerStatus(dir).state).toBe("starting");
        vi.advanceTimersByTime(10_000);
        expect(mod.getDevServerStatus(dir).state).toBe("running");
        expect(mod.getDevServerStatus(dir).port).toBeUndefined();
    });

    it("does not flip to running when the grace period elapses during a stop", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        const stopping = mod.stopDevServer(dir);
        vi.advanceTimersByTime(10_000);
        expect(mod.getDevServerStatus(dir).state).toBe("stopping");

        child().exit(null, "SIGKILL");
        await stopping;
    });

    it("detects a URL printed on stderr too", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().err("listening on http://127.0.0.1:4321\n");
        expect(mod.getDevServerStatus(dir).port).toBe(4321);
    });
});

describe("port detection", () => {
    it("prefers the configured port when several URLs are printed", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        mod.startDevServer(dir);
        child().out("api on http://localhost:3000/ and client on http://[::1]:5173/\n");
        expect(mod.getDevServerStatus(dir).port).toBe(5173);
    });

    it("keeps the first URL when no port is configured", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("http://localhost:3000/ then http://0.0.0.0:4000/\n");
        expect(mod.getDevServerStatus(dir).port).toBe(3000);
    });

    it("keeps looking until the configured port shows up", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        mod.startDevServer(dir);
        child().out("api on http://localhost:3000/\n");
        expect(mod.getDevServerStatus(dir).port).toBe(3000);
        child().out("client on http://localhost:5173/\n");
        expect(mod.getDevServerStatus(dir).port).toBe(5173);
    });

    it("stops re-detecting once a port has settled", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("http://localhost:3000/\n");
        child().out("http://localhost:9999/\n");
        expect(mod.getDevServerStatus(dir).port).toBe(3000);
    });

    it("ignores URLs pointing at other hosts", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("see https://example.com:8080/docs\n");
        expect(mod.getDevServerStatus(dir).port).toBeUndefined();
    });
});

describe("output capture", () => {
    it("strips ANSI colour codes and OSC title sequences", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const esc = "\u001b";
        child().out(`${esc}]0;title\u0007${esc}[32mready in 300 ms${esc}[0m\n`);
        child().out(`${esc}]0;other${esc}\\second line\n`);
        expect(logsOf(dir)).toEqual(["ready in 300 ms", "second line"]);
    });

    it("buffers a partial line across chunks", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("partial ");
        expect(logsOf(dir)).toEqual([]);
        child().out("line complete\r\n");
        expect(logsOf(dir)).toEqual(["partial line complete"]);
    });

    it("flushes a pathologically long line that never ends", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const huge = "x".repeat(8193);
        child().out(huge);
        expect(logsOf(dir)).toEqual([huge]);
        child().out("\n");
        expect(logsOf(dir)).toEqual([huge]);
    });

    it("skips blank and whitespace-only lines", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("\n\n   \nreal output\n");
        expect(logsOf(dir)).toEqual(["real output"]);
    });

    it("trims the ring buffer to the last 2000 lines", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const lines = Array.from({ length: 2100 }, (_, i) => `line-${i}`);
        child().out(`${lines.join("\n")}\n`);
        const captured = logsOf(dir);
        expect(captured).toHaveLength(2000);
        expect(captured[0]).toBe("line-100");
        expect(captured.at(-1)).toBe("line-2099");
    });

    it("tees the command header and raw output to the workspace log file", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("building\n");

        expect(logStreams).toHaveLength(1);
        expect(logStreams[0].logPath).toBe(expectedLogPath(dir));
        expect(logStreams[0].flags).toBe("w");
        expect(logStreams[0].text).toBe(`[vibe] $ npm run dev  (cwd: ${dir})\nbuilding\n`);
    });

    it("appends to the log file across an auto-restart and closes the old stream", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().exit(1, null);
        expect(logStreams[0].ended).toBe(true);

        vi.advanceTimersByTime(1_000);
        expect(logStreams[1].flags).toBe("a");
    });

    it("still buffers output that arrives after the process is gone", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const c = child();
        c.exit(1, null);
        c.out("late output\n");
        expect(logsOf(dir)).toContain("late output");
    });
});

describe("getDevServerLogs", () => {
    it("returns no lines and no log path for an unmanaged workspace", () => {
        const result = mod.getDevServerLogs(workspace());
        expect(result.lines).toEqual([]);
        expect(result.logPath).toBeUndefined();
    });

    it("returns the last 200 lines by default alongside the log path", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out(`${Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n")}\n`);
        const result = mod.getDevServerLogs(dir);
        expect(result.lines).toHaveLength(200);
        expect(result.lines[0]).toBe("l100");
        expect(result.logPath).toMatch(/devservers/);
    });

    it("honours an explicit line count", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("a\nb\nc\n");
        expect(mod.getDevServerLogs(dir, 2).lines).toEqual(["b", "c"]);
    });

    it("returns a single line for a non-positive count", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().out("a\nb\nc\n");
        expect(mod.getDevServerLogs(dir, 0).lines).toEqual(["c"]);
        expect(mod.getDevServerLogs(dir, -10).lines).toEqual(["c"]);
    });
});

describe("stopDevServer", () => {
    it("reports a stopped status for an unknown workspace", async () => {
        const dir = workspace();
        const status = await mod.stopDevServer(dir);
        expect(status).toMatchObject({ workspace: dir, state: "stopped", configured: false });
    });

    it("marks an entry with no live child as stopped and cancels its pending restart", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().exit(1, null); // schedules an auto-restart
        expect(mod.getDevServerStatus(dir).state).toBe("starting");

        expect((await mod.stopDevServer(dir)).state).toBe("stopped");
        vi.advanceTimersByTime(60_000);
        expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("signals the whole process group and settles once the child exits", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const c = child();

        const stopping = mod.stopDevServer(dir);
        expect(killSpy).toHaveBeenCalledWith(-(c.pid as number), "SIGTERM");
        c.exit(0, "SIGTERM");

        const status = await stopping;
        expect(status.state).toBe("stopped");
        expect(status.pid).toBeUndefined();
        expect(logsOf(dir)).toContain("[vibe] dev server stopped");
    });

    it("escalates to SIGKILL when the child ignores SIGTERM", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const c = child();

        const stopping = mod.stopDevServer(dir);
        vi.advanceTimersByTime(5_000);
        expect(killSpy).toHaveBeenCalledWith(-(c.pid as number), "SIGKILL");
        c.exit(null, "SIGKILL");
        await stopping;
    });
});

describe("restartDevServer", () => {
    it("stops the current process and spawns a fresh one", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const restarting = mod.restartDevServer(dir);
        child(0).exit(0, "SIGTERM");

        const status = await restarting;
        expect(status.state).toBe("starting");
        expect(spawnMock).toHaveBeenCalledTimes(2);
    });
});

describe("crash handling", () => {
    it("auto-restarts an unexpected exit with exponential backoff", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        child().exit(1, null);
        expect(mod.getDevServerStatus(dir).state).toBe("starting");
        expect(logsOf(dir)).toContain("[vibe] dev server exited unexpectedly (code 1, signal null)");
        expect(logsOf(dir)).toContain("[vibe] restarting in 1000ms (attempt 1/5)");
        vi.advanceTimersByTime(1_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);

        child().exit(1, null);
        expect(logsOf(dir)).toContain("[vibe] restarting in 2000ms (attempt 2/5)");
        vi.advanceTimersByTime(2_000);
        expect(spawnMock).toHaveBeenCalledTimes(3);
    });

    it("resets the crash counter after a stable run", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        child().exit(1, null);
        vi.advanceTimersByTime(1_000);
        vi.advanceTimersByTime(60_000); // the replacement stays up long enough
        child().exit(1, null);
        expect(logsOf(dir)).toContain("[vibe] restarting in 1000ms (attempt 1/5)");
    });

    it("gives up in the crashed state after five rapid crashes", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
            child().exit(1, null);
            vi.advanceTimersByTime(delay);
        }
        child().exit(1, null);

        expect(mod.getDevServerStatus(dir).state).toBe("crashed");
        expect(logsOf(dir)).toContain(
            "[vibe] giving up after 5 rapid crashes — fix the cause, then start it again"
        );
        expect(spawnMock).toHaveBeenCalledTimes(6);
    });

    it("restarts a crashed server on an explicit start", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
            child().exit(1, null);
            vi.advanceTimersByTime(delay);
        }
        child().exit(1, null);

        expect(mod.startDevServer(dir).state).toBe("starting");
        expect(spawnMock).toHaveBeenCalledTimes(7);
    });

    it("logs a spawn error and waits for the exit event when the child has a pid", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().emit("error", new Error("EPIPE"));

        expect(logsOf(dir)).toContain("[vibe] failed to spawn dev server: EPIPE");
        expect(mod.getDevServerStatus(dir).state).toBe("starting");
        expect(logsOf(dir).some(line => line.includes("exited unexpectedly"))).toBe(false);
    });

    it("synthesises an exit when the spawn failed outright and there is no pid", () => {
        spawnMock.mockImplementationOnce(() => newPidlessChild());
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child().emit("error", new Error("ENOENT"));

        expect(logsOf(dir)).toContain("[vibe] failed to spawn dev server: ENOENT");
        expect(logsOf(dir)).toContain("[vibe] dev server exited unexpectedly (code null, signal null)");
        expect(mod.getDevServerStatus(dir).lastExit).toMatchObject({ code: null, signal: null });
    });

    it("ignores an exit from a child that a newer spawn already superseded", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        child(0).exit(1, null);
        vi.advanceTimersByTime(1_000);

        const before = logsOf(dir).length;
        child(0).exit(1, null);
        expect(logsOf(dir)).toHaveLength(before);
        expect(spawnMock).toHaveBeenCalledTimes(2);
    });
});

describe("stopDevServer process signalling", () => {
    it("uses child.kill() on Windows, where there are no process groups", async () => {
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const c = child();

        const stopping = mod.stopDevServer(dir);
        expect(c.kill).toHaveBeenCalledTimes(1);
        expect(killSpy).not.toHaveBeenCalled();
        c.exit(0, "SIGTERM");
        await stopping;
    });

    it("does not signal a child that has already exited", async () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const c = child();
        c.exitCode = 0; // reaped, but the exit event has not been delivered yet

        const stopping = mod.stopDevServer(dir);
        expect(killSpy).not.toHaveBeenCalled();
        c.exit(0, null);
        await stopping;
    });

    it("does not signal a child that never got a pid", async () => {
        spawnMock.mockImplementationOnce(() => newPidlessChild());
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        const stopping = mod.stopDevServer(dir);
        expect(killSpy).not.toHaveBeenCalled();
        child().exit(null, null);
        await stopping;
    });

    it("swallows a signal that fails because the group is already gone", async () => {
        killSpy.mockImplementation(() => {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        });
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);

        const stopping = mod.stopDevServer(dir);
        child().exit(0, null);
        expect((await stopping).state).toBe("stopped");
    });
});

describe("autostartDevServer", () => {
    it("starts the dev server when the workspace asks for it", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.autostartDevServer(dir);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith("[vibe] dev server: npm run dev (autostart)");
    });

    it("does nothing when the workspace has no dev command", () => {
        mod.autostartDevServer(workspace());
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it("does nothing when autostart is disabled", () => {
        mod.autostartDevServer(workspace({ devCommand: "npm run dev", devAutostart: false }));
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it("logs and swallows a failure to start", () => {
        spawnMock.mockImplementationOnce(() => {
            throw new Error("spawn EACCES");
        });
        expect(() => mod.autostartDevServer(workspace({ devCommand: "npm run dev" }))).not.toThrow();
        expect(errorSpy).toHaveBeenCalledWith("[vibe] dev server autostart failed:", expect.any(Error));
    });
});

describe("stopAllDevServers", () => {
    it("stops every managed workspace", async () => {
        const a = workspace({ devCommand: "npm run dev" });
        const b = workspace({ devCommand: "npm start" });
        mod.startDevServer(a);
        mod.startDevServer(b);

        const stopping = mod.stopAllDevServers();
        child(0).exit(0, "SIGTERM");
        child(1).exit(0, "SIGTERM");
        await stopping;

        expect(mod.getDevServerStatus(a).state).toBe("stopped");
        expect(mod.getDevServerStatus(b).state).toBe("stopped");
    });

    it("keeps stopping the others when one workspace's stop rejects", async () => {
        const a = workspace({ devCommand: "npm run dev" });
        const b = workspace({ devCommand: "npm start" });
        mod.startDevServer(a);
        mod.startDevServer(b);
        // Force the first stop to reject; the second must still complete.
        child(0).once = () => {
            throw new Error("listener registration failed");
        };

        const stopping = mod.stopAllDevServers();
        child(1).exit(0, "SIGTERM");
        await expect(stopping).resolves.toBeUndefined();
        expect(mod.getDevServerStatus(b).state).toBe("stopped");
    });

    it("resolves immediately when nothing is managed", async () => {
        await expect(mod.stopAllDevServers()).resolves.toBeUndefined();
    });
});

describe("status reporting", () => {
    it("reports an unconfigured, unmanaged workspace as stopped with no log path", () => {
        const dir = workspace();
        expect(mod.getDevServerStatus(dir)).toEqual({
            workspace: dir,
            configured: false,
            state: "stopped"
        });
    });

    it("reports the log path from config alone for a configured but unstarted workspace", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        const status = mod.getDevServerStatus(dir);
        expect(status).toMatchObject({ configured: true, command: "npm run dev", state: "stopped", port: 5173 });
        expect(status.logPath).toBe(expectedLogPath(dir));
        expect(status.url).toBeUndefined();
        expect(status.pid).toBeUndefined();
        expect(status.startedAt).toBeUndefined();
        expect(status.lastExit).toBeUndefined();
    });

    it("gives two same-named workspaces distinct log files", () => {
        const config = { devCommand: "npm run dev" };
        const a = workspace(config, "parent-a/app");
        const b = workspace(config, "parent-b/app");

        const first = mod.getDevServerStatus(a).logPath!;
        const second = mod.getDevServerStatus(b).logPath!;
        expect(first).toBe(expectedLogPath(a));
        expect(second).toBe(expectedLogPath(b));
        // Same basename, same directory — only the path hash keeps them apart.
        expect(first).not.toBe(second);
    });

    it("reports pid, port, url and startedAt while the server is live", () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        mod.startDevServer(dir);
        const status = mod.getDevServerStatus(dir);
        expect(status.pid).toBe(child().pid);
        expect(status.port).toBe(5173);
        expect(status.url).toBe("http://localhost:5173");
        expect(status.startedAt).toBe(CLOCK_START_ISO);
    });

    it("keeps the configured port but drops the url once the server is no longer live", async () => {
        const dir = workspace({ devCommand: "npm run dev", devPort: 5173 });
        mod.startDevServer(dir);
        const stopping = mod.stopDevServer(dir);
        vi.advanceTimersByTime(1_500); // short of the SIGKILL escalation
        child().exit(0, "SIGTERM");
        const status = await stopping;

        expect(status.port).toBe(5173);
        expect(status.url).toBeUndefined();
        expect(status.lastExit).toMatchObject({ code: 0, signal: "SIGTERM" });
        // Stamped when the child exited, not when it started.
        expect(status.lastExit!.at).toBe("2024-01-01T12:00:01.500Z");
    });

    it("omits the port entirely when neither configured nor detected", () => {
        const dir = workspace({ devCommand: "npm run dev" });
        mod.startDevServer(dir);
        const status = mod.getDevServerStatus(dir);
        expect(status.port).toBeUndefined();
        expect(status.url).toBeUndefined();
    });
});
