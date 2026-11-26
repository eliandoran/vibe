/**
 * Real (but tiny and throwaway) git repositories for the tests that are about
 * git itself — diff parsing, worktrees, the commit log. Mocking `execFile`
 * there would only assert that we build the argv we already wrote down; a real
 * repo checks that git actually answers the way the parsers expect.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Run git in `cwd`, throwing with stderr attached when it fails. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, { cwd });
    return stdout;
}

/**
 * Initialise a repository with a deterministic identity and no dependence on
 * the machine's git config (hooks, signing, default branch, templates).
 */
export async function initRepo(dir: string): Promise<string> {
    fs.mkdirSync(dir, { recursive: true });
    await git(dir, "init", "--quiet", "--initial-branch=main");
    await git(dir, "config", "user.email", "test@example.com");
    await git(dir, "config", "user.name", "Test User");
    await git(dir, "config", "commit.gpgsign", "false");
    await git(dir, "config", "core.hooksPath", "/dev/null");
    return dir;
}

/** Write a file (creating parent dirs), relative to the repo root. */
export function writeFile(dir: string, rel: string, content: string): void {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
}

/** Stage everything and commit, returning the new commit's hash. */
export async function commitAll(dir: string, message: string): Promise<string> {
    await git(dir, "add", "-A");
    await git(dir, "commit", "--quiet", "-m", message);
    return (await git(dir, "rev-parse", "HEAD")).trim();
}

/** Shorthand: write one file and commit it. */
export async function commitFile(dir: string, rel: string, content: string, message = `add ${rel}`): Promise<string> {
    writeFile(dir, rel, content);
    return commitAll(dir, message);
}
