import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { getCommitDiff, getCommitLog, getWorkspaceDiff, isImagePath, readImageBlob } from "../../server/git.ts";
import type { DiffFile } from "../../shared/protocol.ts";
import { commitAll, commitFile, git, initRepo, writeFile } from "../helpers/git.ts";
import { sandboxDir } from "../setup/server.ts";

/** A throwaway repository in this file's sandbox. */
async function repo(): Promise<string> {
    const dir = await initRepo(sandboxDir());
    // Rename detection must not depend on the machine's git config.
    await git(dir, "config", "diff.renames", "true");
    return dir;
}

/** The diff entry for `p`. */
function fileAt(files: DiffFile[], p: string): DiffFile {
    const found = files.find(f => f.path === p);
    expect(found, `no diff entry for ${p}`).toBeDefined();
    return found!;
}

describe("isImagePath", () => {
    it("accepts the previewable image extensions", () => {
        expect(isImagePath("a/b/logo.png")).toBe(true);
        expect(isImagePath("icon.svg")).toBe(true);
    });

    it("ignores extension case", () => {
        expect(isImagePath("SHOT.PNG")).toBe(true);
    });

    it("rejects other and missing extensions", () => {
        expect(isImagePath("notes.txt")).toBe(false);
        expect(isImagePath("Makefile")).toBe(false);
    });
});

describe("getWorkspaceDiff", () => {
    it("reports isRepo: false outside a git repository", async () => {
        expect(await getWorkspaceDiff(sandboxDir())).toEqual({ isRepo: false, files: [] });
    });

    it("diffs a repo with no commits against the empty tree", async () => {
        const dir = await repo();
        writeFile(dir, "a.txt", "hello\n");
        await git(dir, "add", "-A");

        const { isRepo, files } = await getWorkspaceDiff(dir);
        expect(isRepo).toBe(true);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatchObject({ path: "a.txt", status: "added", additions: 1, deletions: 0 });
    });

    it("classifies added, modified, deleted and renamed files", async () => {
        const dir = await repo();
        writeFile(dir, "keep.txt", "one\ntwo\nthree\n");
        writeFile(dir, "gone.txt", "obsolete\n");
        writeFile(dir, "old.txt", Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n");
        await commitAll(dir, "init");

        writeFile(dir, "keep.txt", "one\ntwo\nthree!\n");
        fs.rmSync(path.join(dir, "gone.txt"));
        await git(dir, "mv", "old.txt", "renamed.txt");
        writeFile(dir, "fresh.txt", "brand new\n");
        await git(dir, "add", "fresh.txt");

        const { files } = await getWorkspaceDiff(dir);
        expect(files.map(f => f.path)).toEqual(["fresh.txt", "gone.txt", "keep.txt", "renamed.txt"]);
        expect(fileAt(files, "fresh.txt").status).toBe("added");
        expect(fileAt(files, "gone.txt")).toMatchObject({ status: "deleted", additions: 0, deletions: 1 });
        expect(fileAt(files, "keep.txt")).toMatchObject({ status: "modified", additions: 1, deletions: 1 });
        expect(fileAt(files, "renamed.txt")).toMatchObject({ status: "renamed", oldPath: "old.txt" });
    });

    it("parses hunk headers and add/del/context lines", async () => {
        const dir = await repo();
        await commitFile(dir, "poem.txt", "one\ntwo\nthree\n");
        writeFile(dir, "poem.txt", "one\nTWO\nthree\n");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0].hunks).toHaveLength(1);
        expect(files[0].hunks[0].header).toMatch(/^@@ -1,3 \+1,3 @@/);
        expect(files[0].hunks[0].lines).toEqual([
            { kind: "context", content: "one" },
            { kind: "del", content: "two" },
            { kind: "add", content: "TWO" },
            { kind: "context", content: "three" }
        ]);
    });

    it("marks a tracked binary change as binary with no hunks", async () => {
        const dir = await repo();
        await commitFile(dir, "blob.bin", "bin\u0000one");
        writeFile(dir, "blob.bin", "bin\u0000two");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0]).toMatchObject({ path: "blob.bin", binary: true, hunks: [], additions: 0, deletions: 0 });
    });

    it("flags image paths so the client can preview them", async () => {
        const dir = await repo();
        await commitFile(dir, "seed.txt", "seed\n");
        writeFile(dir, "logo.png", "PNG\u0000data");
        writeFile(dir, "notes.txt", "text\n");

        const { files } = await getWorkspaceDiff(dir);
        expect(fileAt(files, "logo.png").image).toBe(true);
        expect(fileAt(files, "notes.txt").image).toBe(false);
    });

    it("renders an untracked text file as one all-additions hunk", async () => {
        const dir = await repo();
        writeFile(dir, "new.txt", "alpha\nbeta\n");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0]).toEqual({
            path: "new.txt",
            status: "untracked",
            additions: 2,
            deletions: 0,
            binary: false,
            image: false,
            hunks: [{
                header: "@@ -0,0 +1,2 @@",
                lines: [{ kind: "add", content: "alpha" }, { kind: "add", content: "beta" }]
            }]
        });
    });

    it("counts the last line of an untracked file without a trailing newline", async () => {
        const dir = await repo();
        writeFile(dir, "new.txt", "alpha\nbeta");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0].additions).toBe(2);
        expect(files[0].hunks[0].lines.at(-1)).toEqual({ kind: "add", content: "beta" });
    });

    it("renders an empty untracked file with no hunks", async () => {
        const dir = await repo();
        writeFile(dir, "empty.txt", "");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0]).toMatchObject({ status: "untracked", additions: 0, binary: false, hunks: [] });
    });

    it("marks an untracked file containing a NUL byte as binary", async () => {
        const dir = await repo();
        writeFile(dir, "blob.bin", "raw\u0000bytes");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0]).toMatchObject({ status: "untracked", binary: true, additions: 0, hunks: [] });
    });

    it("shows an untracked file that vanished between listing and reading as empty", async () => {
        const dir = await repo();
        // A dangling symlink is listed by `ls-files --others` but cannot be read.
        fs.symlinkSync("nowhere", path.join(dir, "ghost.txt"));

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0]).toMatchObject({ path: "ghost.txt", status: "untracked", additions: 0, hunks: [] });
    });
});

describe("readImageBlob", () => {
    it("reads the working-tree side of an image", async () => {
        const dir = await repo();
        writeFile(dir, "logo.png", "PNG\u0000new");

        const blob = await readImageBlob(dir, "logo.png", "new");
        expect(blob?.contentType).toBe("image/png");
        expect(blob?.data).toEqual(fs.readFileSync(path.join(dir, "logo.png")));
    });

    it("reads the diff-base side of an image from git", async () => {
        const dir = await repo();
        await commitFile(dir, "pics/logo.jpg", "committed-bytes");
        writeFile(dir, "pics/logo.jpg", "changed");

        const blob = await readImageBlob(dir, "pics/logo.jpg", "old");
        expect(blob?.contentType).toBe("image/jpeg");
        expect(blob?.data.toString()).toBe("committed-bytes");
    });

    it("returns null when the working-tree file is gone", async () => {
        const dir = await repo();
        expect(await readImageBlob(dir, "absent.png", "new")).toBeNull();
    });

    it("returns null when the diff base has no such blob", async () => {
        const dir = await repo();
        await commitFile(dir, "seed.txt", "seed\n");
        expect(await readImageBlob(dir, "absent.png", "old")).toBeNull();
    });

    it("refuses paths that are not previewable images", async () => {
        const dir = await repo();
        writeFile(dir, "notes.txt", "text\n");
        expect(await readImageBlob(dir, "notes.txt", "new")).toBeNull();
    });

    it("refuses paths escaping the workspace", async () => {
        const dir = await repo();
        writeFile(path.dirname(dir), "outside.png", "secret");
        expect(await readImageBlob(dir, "../outside.png", "new")).toBeNull();
    });
});

describe("getCommitLog", () => {
    it("reports isRepo: false outside a git repository", async () => {
        expect(await getCommitLog(sandboxDir())).toEqual({ isRepo: false, commits: [] });
    });

    it("returns no commits but a branch for a fresh repository", async () => {
        const dir = await repo();
        expect(await getCommitLog(dir)).toEqual({ isRepo: true, branch: "main", commits: [] });
    });

    it("lists commits newest first with their metadata", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n", "first commit");
        const second = await commitFile(dir, "b.txt", "b\n", "second commit");

        const log = await getCommitLog(dir);
        expect(log).toMatchObject({ isRepo: true, branch: "main" });
        expect(log.commits.map(c => c.subject)).toEqual(["second commit", "first commit"]);
        expect(log.commits[0]).toMatchObject({ hash: second, author: "Test User" });
        expect(log.commits[0].shortHash.length).toBeGreaterThanOrEqual(7);
        expect(second.startsWith(log.commits[0].shortHash)).toBe(true);
        expect(Date.parse(log.commits[0].date)).not.toBeNaN();
    });

    it("honours the limit", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n", "one");
        await commitFile(dir, "b.txt", "b\n", "two");
        await commitFile(dir, "c.txt", "c\n", "three");

        const log = await getCommitLog(dir, 2);
        expect(log.commits.map(c => c.subject)).toEqual(["three", "two"]);
    });

    it("reports a detached HEAD instead of a branch", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n", "only commit");
        await git(dir, "checkout", "--quiet", "--detach", "HEAD");

        const log = await getCommitLog(dir);
        expect(log).toMatchObject({ isRepo: true, detached: true });
        expect(log.branch).toBeUndefined();
        expect(log.commits).toHaveLength(1);
    });
});

describe("getCommitDiff", () => {
    it("reports isRepo: false outside a git repository", async () => {
        expect(await getCommitDiff(sandboxDir(), "abcdef")).toEqual({ isRepo: false, files: [] });
    });

    it("rejects revisions that are not plain object ids", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n");
        expect(await getCommitDiff(dir, "HEAD")).toEqual({ isRepo: true, files: [] });
        expect(await getCommitDiff(dir, "--output=/tmp/x")).toEqual({ isRepo: true, files: [] });
    });

    it("returns no files for a well-formed but unknown revision", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n");
        expect(await getCommitDiff(dir, "0123456789abcdef0123456789abcdef01234567")).toEqual({ isRepo: true, files: [] });
    });

    it("diffs a root commit against the empty tree", async () => {
        const dir = await repo();
        const root = await commitFile(dir, "a.txt", "a\n", "root");

        const { files } = await getCommitDiff(dir, root);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatchObject({ path: "a.txt", status: "added", additions: 1 });
        // Image previews would be served from the wrong side here, so no flag.
        expect(files[0].image).toBeUndefined();
    });

    it("diffs a commit against its first parent", async () => {
        const dir = await repo();
        await commitFile(dir, "a.txt", "a\n", "root");
        writeFile(dir, "a.txt", "a\nb\n");
        writeFile(dir, "c.txt", "c\n");
        const second = await commitAll(dir, "second");

        const { files } = await getCommitDiff(dir, second);
        expect(files.map(f => f.path)).toEqual(["a.txt", "c.txt"]);
        expect(fileAt(files, "a.txt")).toMatchObject({ status: "modified", additions: 1, deletions: 0 });
        expect(fileAt(files, "c.txt").status).toBe("added");
    });
});

describe("unified-diff parsing quirks", () => {
    it("ignores the no-newline-at-end-of-file marker", async () => {
        const dir = await repo();
        await commitFile(dir, "tail.txt", "one\ntwo");
        writeFile(dir, "tail.txt", "one\nthree");

        const { files } = await getWorkspaceDiff(dir);
        expect(files[0].hunks[0].lines).toEqual([
            { kind: "context", content: "one" },
            { kind: "del", content: "two" },
            { kind: "add", content: "three" }
        ]);
        expect(files[0]).toMatchObject({ additions: 1, deletions: 1 });
    });

    it("splits the diff --git line at the first ' b/', so such a path is mis-attributed", async () => {
        const dir = await repo();
        await commitFile(dir, "x b/y.txt", "one\n");
        writeFile(dir, "x b/y.txt", "two\n");

        const { files } = await getWorkspaceDiff(dir);
        expect(files).toHaveLength(1);
        expect(files[0].path).toBe("y.txt b/x b/y.txt");
        expect(files[0].hunks[0].lines).toEqual([
            { kind: "del", content: "one" },
            { kind: "add", content: "two" }
        ]);
    });

    it("falls back to the whole body when git quotes the paths", async () => {
        const dir = await repo();
        await commitFile(dir, "ta\tb.txt", "one\n");
        writeFile(dir, "ta\tb.txt", "two\n");

        const { files } = await getWorkspaceDiff(dir);
        expect(files).toHaveLength(1);
        expect(files[0].path).toBe('"a/ta\\tb.txt" "b/ta\\tb.txt"');
        expect(files[0]).toMatchObject({ additions: 1, deletions: 1 });
    });
});
