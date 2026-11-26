/**
 * Resolution of the Claude Code CLI.
 *
 * `execFile` is mocked so the `--version` probe never spawns anything (the real
 * CLI must not run in tests), but the *candidates* are real — empty — files in
 * the sandbox, since resolution itself is nothing but `existsSync` over PATH.
 *
 * The module caches its resolution in a module-level promise, so every test
 * re-imports it through `vi.resetModules()` to start from a cold cache.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sandboxDir } from "../setup/server.ts";

/**
 * `claude_binary.ts` calls `promisify(execFile)`; promisify hands back the
 * function hung off the `promisify.custom` symbol, which is how the mock gets
 * to be the promise-returning form the module actually awaits.
 */
const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));

vi.mock("node:child_process", async () => {
    const { promisify } = await import("node:util");
    return { execFile: Object.assign(vi.fn(), { [promisify.custom]: probe }) };
});

type Resolver = typeof import("../../server/claude_binary.ts").resolveClaudeBinaryPath;

let resolveClaudeBinaryPath: Resolver;
let originalPath: string | undefined;
const originalPlatform = process.platform;

/** `process.platform` is read at call time, so it can be swapped per test. */
function setPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { value, configurable: true });
}

/** An empty file standing in for an installed CLI; only its existence matters. */
function fakeBinary(dir: string, name: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "");
    return file;
}

beforeEach(async () => {
    vi.resetModules();
    probe.mockReset();
    probe.mockResolvedValue({ stdout: "2.0.0 (Claude Code)\n", stderr: "" });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    originalPath = process.env.PATH;
    ({ resolveClaudeBinaryPath } = await import("../../server/claude_binary.ts"));
});

afterEach(() => {
    vi.restoreAllMocks();
    if (originalPath === undefined) {
        delete process.env.PATH;
    } else {
        process.env.PATH = originalPath;
    }
    delete process.env.VIBE_CLAUDE_PATH;
    setPlatform(originalPlatform);
});

describe("resolveClaudeBinaryPath — VIBE_CLAUDE_PATH override", () => {
    it("uses the override, trims it, and probes it once for a version", async () => {
        const binary = fakeBinary(sandboxDir(), "my-claude");
        process.env.VIBE_CLAUDE_PATH = `  ${binary}  `;

        expect(await resolveClaudeBinaryPath()).toBe(binary);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith(binary, ["--version"], {
            timeout: 15000,
            encoding: "utf8",
            shell: false
        });
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining("2.0.0 (Claude Code)"));
    });

    it("throws without probing when the override points at a missing file", async () => {
        const missing = path.join(sandboxDir(), "nope");
        process.env.VIBE_CLAUDE_PATH = missing;

        await expect(resolveClaudeBinaryPath()).rejects.toThrow(
            `VIBE_CLAUDE_PATH is set to "${missing}", but no file exists there.`
        );
        expect(probe).not.toHaveBeenCalled();
    });

    it("ignores a blank override and falls back to PATH", async () => {
        const dir = sandboxDir();
        const binary = fakeBinary(dir, "claude");
        process.env.VIBE_CLAUDE_PATH = "   ";
        process.env.PATH = dir;

        expect(await resolveClaudeBinaryPath()).toBe(binary);
    });
});

describe("resolveClaudeBinaryPath — PATH lookup", () => {
    it("finds `claude` on PATH, skipping empty entries", async () => {
        const dir = sandboxDir();
        const binary = fakeBinary(dir, "claude");
        process.env.PATH = `${path.delimiter}${dir}`;

        expect(await resolveClaudeBinaryPath()).toBe(binary);
    });

    it("returns undefined — deferring to the SDK's bundle — when PATH holds no claude", async () => {
        process.env.PATH = sandboxDir();

        expect(await resolveClaudeBinaryPath()).toBeUndefined();
        expect(probe).not.toHaveBeenCalled();
    });

    it("returns undefined when PATH is not set at all", async () => {
        delete process.env.PATH;

        expect(await resolveClaudeBinaryPath()).toBeUndefined();
    });
});

describe("resolveClaudeBinaryPath — probing", () => {
    it("reports a binary that fails to run and re-probes on the next call", async () => {
        const dir = sandboxDir();
        const binary = fakeBinary(dir, "claude");
        process.env.PATH = dir;
        probe.mockRejectedValueOnce(new Error("Command failed: exit status 1"));

        await expect(resolveClaudeBinaryPath()).rejects.toThrow(
            `Found Claude Code at "${binary}" but it failed to run (Command failed: exit status 1). ` +
            "Ensure it is installed correctly and that you've run `claude /login` on this machine."
        );

        // The failed probe cleared the cache, so a fixed install is picked up
        // without restarting the server.
        expect(await resolveClaudeBinaryPath()).toBe(binary);
        expect(probe).toHaveBeenCalledTimes(2);
    });

    it("stringifies a probe rejection that is not an Error", async () => {
        const dir = sandboxDir();
        fakeBinary(dir, "claude");
        process.env.PATH = dir;
        probe.mockRejectedValueOnce("killed by the sandbox");

        await expect(resolveClaudeBinaryPath()).rejects.toThrow("(killed by the sandbox)");
    });

    it("shares a single probe between concurrent callers", async () => {
        const dir = sandboxDir();
        const binary = fakeBinary(dir, "claude");
        process.env.PATH = dir;

        const first = resolveClaudeBinaryPath();
        const second = resolveClaudeBinaryPath();

        expect(first).toBe(second);
        expect(await first).toBe(binary);
        expect(await second).toBe(binary);
        expect(probe).toHaveBeenCalledTimes(1);
    });
});

describe("resolveClaudeBinaryPath — Windows", () => {
    beforeEach(() => setPlatform("win32"));

    it("prefers the .cmd shim over the bare npm script and probes through a shell", async () => {
        const dir = sandboxDir();
        fakeBinary(dir, "claude"); // the POSIX bash script npm also installs
        const cmd = fakeBinary(dir, "claude.cmd");
        process.env.PATH = dir;

        expect(await resolveClaudeBinaryPath()).toBe(cmd);
        expect(probe).toHaveBeenCalledWith(cmd, ["--version"], expect.objectContaining({ shell: true }));
    });

    it("falls back to the .exe when there is no .cmd", async () => {
        const dir = sandboxDir();
        fakeBinary(dir, "claude");
        const exe = fakeBinary(dir, "claude.exe");
        process.env.PATH = dir;

        expect(await resolveClaudeBinaryPath()).toBe(exe);
    });

    it("falls back to the .bat when there is no .cmd or .exe", async () => {
        const dir = sandboxDir();
        const bat = fakeBinary(dir, "claude.bat");
        process.env.PATH = dir;

        expect(await resolveClaudeBinaryPath()).toBe(bat);
    });
});
