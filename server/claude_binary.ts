/**
 * Resolves the Claude Code CLI binary the agent drives. Adapted from Trilium's
 * `apps/server/src/services/llm/providers/claude_binary.ts`.
 *
 * Resolution order: the VIBE_CLAUDE_PATH override, then `claude` on PATH, then
 * the SDK's own bundled executable as a last resort (signalled by returning
 * undefined so `query()` falls back to its default). The resolved binary is
 * probed with `--version` once so a broken install surfaces as a clear error
 * instead of an opaque spawn failure mid-chat.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The in-flight/successful resolution. Caching the promise lets concurrent
 * first calls share one probe; a failed probe clears it so a later install is
 * picked up without a restart.
 */
let cachedResolution: Promise<string | undefined> | undefined;

export function resolveClaudeBinaryPath(): Promise<string | undefined> {
    if (!cachedResolution) {
        cachedResolution = probeBinary().catch((err: unknown) => {
            cachedResolution = undefined;
            throw err;
        });
    }
    return cachedResolution;
}

async function probeBinary(): Promise<string | undefined> {
    const binary = locateBinary();
    if (binary === undefined) {
        // Nothing found — let the SDK use its bundled executable.
        return undefined;
    }

    // Probe once: confirms the binary actually runs on this host (catches a
    // wrong-arch/broken install) and records the version for diagnostics.
    let version: string;
    try {
        version = (await execFileAsync(binary, ["--version"], {
            timeout: 15000,
            encoding: "utf8",
            // On Windows the resolved binary is typically a .cmd batch file
            // (npm shim); Node's execFile cannot run .cmd files directly —
            // it must delegate to cmd.exe via `shell: true`.
            shell: process.platform === "win32"
        })).stdout.trim();
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Found Claude Code at "${binary}" but it failed to run (${detail}). Ensure it is installed correctly and that you've run \`claude /login\` on this machine.`);
    }

    console.log(`[vibe] using Claude Code at ${binary} (${version})`);
    return binary;
}

function locateBinary(): string | undefined {
    const override = process.env.VIBE_CLAUDE_PATH?.trim();
    if (override) {
        if (!existsSync(override)) {
            throw new Error(`VIBE_CLAUDE_PATH is set to "${override}", but no file exists there.`);
        }
        return override;
    }

    return findOnPath("claude");
}

function findOnPath(binary: string): string | undefined {
    // On Windows, npm-installed packages create a bare extensionless file (a
    // POSIX bash script for Git Bash/WSL) alongside the real .cmd/.exe shims.
    // The bash script can't be executed by Node's execFile/spawn, so we must
    // try the Windows-native extensions first and skip the bare name entirely.
    const extensions = process.platform === "win32" ? [".cmd", ".exe", ".bat"] : [""];
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!dir) {
            continue;
        }
        for (const ext of extensions) {
            const candidate = path.join(dir, binary + ext);
            if (existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}
