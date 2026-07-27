import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { assertGitRepo, createWorktree, removeWorktree } from "../../server/worktrees.ts";
import { commitFile, git, initRepo } from "../helpers/git.ts";
import { TEST_DATA_DIR, sandboxDir } from "../setup/server.ts";

/** A throwaway repository with one commit. */
async function repoWithCommit(): Promise<string> {
    const dir = await initRepo(sandboxDir());
    await commitFile(dir, "README.md", "hello\n", "init");
    return dir;
}

describe("assertGitRepo", () => {
    it("accepts a git working tree", async () => {
        await expect(assertGitRepo(await repoWithCommit())).resolves.toBeUndefined();
    });

    it("rejects a directory that is not a repository", async () => {
        const dir = sandboxDir();
        await expect(assertGitRepo(dir)).rejects.toThrow(`Not a git repository: ${dir}`);
    });

    it("rejects a path that does not exist", async () => {
        const dir = path.join(sandboxDir(), "absent");
        await expect(assertGitRepo(dir)).rejects.toThrow(`Not a git repository: ${dir}`);
    });
});

describe("createWorktree", () => {
    it("checks out a dedicated branch under the data directory", async () => {
        const repo = await repoWithCommit();
        const head = (await git(repo, "rev-parse", "HEAD")).trim();

        const workspace = await createWorktree(repo, "chat-1");
        expect(workspace).toEqual({
            path: path.join(TEST_DATA_DIR, "worktrees", "chat-1"),
            kind: "worktree",
            repo,
            branch: "vibe/chat-1",
            baseCommit: head
        });
        expect(fs.readFileSync(path.join(workspace.path, "README.md"), "utf8")).toBe("hello\n");
        expect((await git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe("vibe/chat-1");
    });

    it("resolves a relative repo path", async () => {
        const repo = await repoWithCommit();
        const relative = path.relative(process.cwd(), repo);

        const workspace = await createWorktree(relative, "chat-relative");
        expect(workspace.repo).toBe(repo);
    });

    it("refuses a repository with no commits", async () => {
        const repo = await initRepo(sandboxDir());
        await expect(createWorktree(repo, "chat-empty")).rejects.toThrow(/no commits yet/);
    });

    it("refuses a directory that is not a repository", async () => {
        await expect(createWorktree(sandboxDir(), "chat-nonrepo")).rejects.toThrow(/Not a git repository/);
    });

    it("surfaces a git failure, such as a branch that already exists", async () => {
        const repo = await repoWithCommit();
        await createWorktree(repo, "chat-dup");
        await expect(createWorktree(repo, "chat-dup")).rejects.toThrow(/already exists/);
    });
});

describe("removeWorktree", () => {
    it("removes the checkout but keeps the branch", async () => {
        const repo = await repoWithCommit();
        const workspace = await createWorktree(repo, "chat-remove");
        fs.writeFileSync(path.join(workspace.path, "scratch.txt"), "uncommitted\n");

        await removeWorktree(workspace);
        expect(fs.existsSync(workspace.path)).toBe(false);
        expect((await git(repo, "branch", "--list", "vibe/chat-remove")).trim()).toContain("vibe/chat-remove");
    });

    it("does nothing for a shared workspace", async () => {
        const repo = await repoWithCommit();
        await removeWorktree({ path: repo, kind: "shared" });
        expect(fs.existsSync(repo)).toBe(true);
    });

    it("does nothing for a worktree workspace with no base repo", async () => {
        const dir = sandboxDir();
        await removeWorktree({ path: dir, kind: "worktree" });
        expect(fs.existsSync(dir)).toBe(true);
    });

    it("logs and prunes instead of throwing when git refuses", async () => {
        const repo = await repoWithCommit();
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        // Not a worktree of this repo, so `worktree remove` fails.
        await expect(removeWorktree({ path: path.join(repo, "nope"), kind: "worktree", repo })).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining("failed to remove worktree"),
            expect.stringContaining("is not a working tree")
        );
        error.mockRestore();
    });

    it("swallows a failing prune too", async () => {
        // The base repo is gone, so neither `worktree remove` nor the follow-up
        // `worktree prune` can run.
        const gone = sandboxDir();
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        await expect(removeWorktree({ path: path.join(gone, "wt"), kind: "worktree", repo: gone }))
            .resolves.toBeUndefined();
        expect(error).toHaveBeenCalledOnce();
        error.mockRestore();
    });
});
