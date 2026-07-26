/**
 * Per-chat git worktrees — the isolation layer that lets several chats work on
 * the same repository in parallel without stepping on each other's working
 * tree. A worktree chat gets its own checkout under DATA_DIR/worktrees/<chatId>
 * on a dedicated branch `vibe/<chatId>`, created when the chat is created and
 * removed when the chat is deleted. The branch is deliberately kept on removal
 * so committed work survives deleting the conversation.
 *
 * Unlike git.ts (read-only inspection, errors swallowed), operations here
 * mutate repo state and must surface failures to the API caller.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { ChatWorkspace } from "../shared/protocol.ts";
import { DATA_DIR } from "./config.ts";

const run = promisify(execFile);

/** Run git in `cwd`, throwing a readable error (stderr) on failure. */
async function git(cwd: string, args: string[]): Promise<string> {
    try {
        const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
        return stdout;
    } catch (err) {
        const stderr = (err as { stderr?: string }).stderr?.trim();
        throw new Error(stderr || (err instanceof Error ? err.message : String(err)));
    }
}

const worktreesRoot = () => path.join(DATA_DIR, "worktrees");

/** Throw unless `repo` is the working tree of a git repository. */
export async function assertGitRepo(repo: string): Promise<void> {
    const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
    if (inside.trim() !== "true") {
        throw new Error(`Not a git repository: ${repo}`);
    }
}

/**
 * Create the worktree for a new chat: branch `vibe/<chatId>` off the repo's
 * current HEAD, checked out under DATA_DIR/worktrees/<chatId>.
 */
export async function createWorktree(repo: string, chatId: string): Promise<ChatWorkspace> {
    const repoAbs = path.resolve(repo);
    await assertGitRepo(repoAbs);
    const head = (await git(repoAbs, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
    if (!head) {
        throw new Error("The repository has no commits yet — worktrees need at least one commit to branch from.");
    }

    const dir = path.join(worktreesRoot(), chatId);
    const branch = `vibe/${chatId}`;
    fs.mkdirSync(worktreesRoot(), { recursive: true });
    await git(repoAbs, ["worktree", "add", dir, "-b", branch]);
    return { path: dir, kind: "worktree", repo: repoAbs, branch, baseCommit: head };
}

/**
 * Remove a chat's worktree checkout. `--force` discards uncommitted changes in
 * it; the `vibe/<chatId>` branch (and any commits on it) is kept. Failures are
 * logged, not thrown — a stuck worktree must not block deleting the chat.
 */
export async function removeWorktree(workspace: ChatWorkspace): Promise<void> {
    if (workspace.kind !== "worktree" || !workspace.repo) {
        return;
    }
    try {
        await git(workspace.repo, ["worktree", "remove", "--force", workspace.path]);
    } catch (err) {
        console.error(`[vibe] failed to remove worktree ${workspace.path}:`, err instanceof Error ? err.message : err);
        // The checkout may already be gone (manual rm) — clear stale metadata
        // so the branch can be reused and `git worktree list` stays clean.
        await git(workspace.repo, ["worktree", "prune"]).catch(() => {});
    }
}
