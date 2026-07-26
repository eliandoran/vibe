/**
 * Read-only git inspection for the diff-review panel. Runs `git` in the
 * workspace to collect the working-tree diff vs HEAD, plus untracked files,
 * and parses the unified-diff output into a structured shape the client can
 * render as an expandable, color-coded review.
 *
 * All operations are read-only: no index or working-tree state is mutated.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { DiffFile, DiffHunk, DiffLine, DiffResponse } from "../shared/protocol.ts";
import { WORKSPACE_DIR } from "./config.ts";

const run = promisify(execFile);

/** The well-known empty-tree object — used as the diff base before the first commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Run a git command in the workspace, returning stdout (empty string on failure). */
async function git(args: string[]): Promise<string> {
    try {
        const { stdout } = await run("git", args, {
            cwd: WORKSPACE_DIR,
            maxBuffer: 64 * 1024 * 1024
        });
        return stdout;
    } catch {
        // `git diff` exits non-zero only on real errors here (not on "differences
        // found", which is exit 0 without --exit-code), so treat as no output.
        return "";
    }
}

/** Collect the workspace diff vs HEAD, including untracked files. */
export async function getWorkspaceDiff(): Promise<DiffResponse> {
    const inside = await git(["rev-parse", "--is-inside-work-tree"]);
    if (inside.trim() !== "true") {
        return { isRepo: false, files: [] };
    }

    // Diff base: HEAD if there is a commit, else the empty tree so a fresh repo
    // still shows its staged/committed content as additions.
    const head = await git(["rev-parse", "--verify", "HEAD"]);
    const base = head.trim() ? "HEAD" : EMPTY_TREE;

    const diffText = await git(["diff", "--no-color", base]);
    const files = parseUnifiedDiff(diffText);

    // Untracked files aren't in `git diff`; read them from disk as pure additions.
    const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const rel of untracked.split("\0").filter(Boolean)) {
        files.push(untrackedFile(rel));
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return { isRepo: true, files };
}

/** Build a DiffFile for an untracked path by reading its content as all-additions. */
function untrackedFile(rel: string): DiffFile {
    const abs = path.join(WORKSPACE_DIR, rel);
    let hunks: DiffHunk[] = [];
    let additions = 0;
    let binary = false;
    try {
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) {
            binary = true;
        } else if (buf.length > 0) {
            const text = buf.toString("utf8");
            const rawLines = text.split("\n");
            // A trailing newline yields a final empty element that isn't a line.
            if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
                rawLines.pop();
            }
            additions = rawLines.length;
            hunks = [{
                header: `@@ -0,0 +1,${additions} @@`,
                lines: rawLines.map((content): DiffLine => ({ kind: "add", content }))
            }];
        }
    } catch {
        // File vanished between listing and reading — show it empty.
    }
    return { path: rel, status: "untracked", additions, deletions: 0, binary, hunks };
}

/** Parse `git diff` unified output into per-file structured diffs. */
function parseUnifiedDiff(text: string): DiffFile[] {
    const files: DiffFile[] = [];
    const lines = text.split("\n");
    let current: DiffFile | null = null;
    let hunk: DiffHunk | null = null;

    const pushHunk = () => {
        if (current && hunk) {
            current.hunks.push(hunk);
            hunk = null;
        }
    };

    for (const line of lines) {
        if (line.startsWith("diff --git ")) {
            pushHunk();
            if (current) {
                files.push(current);
            }
            const paths = parseDiffGitPaths(line);
            current = {
                path: paths.newPath,
                status: "modified",
                additions: 0,
                deletions: 0,
                binary: false,
                hunks: []
            };
            continue;
        }
        if (!current) {
            continue;
        }

        if (line.startsWith("new file mode")) {
            current.status = "added";
        } else if (line.startsWith("deleted file mode")) {
            current.status = "deleted";
        } else if (line.startsWith("rename from ")) {
            current.oldPath = line.slice("rename from ".length);
            current.status = "renamed";
        } else if (line.startsWith("rename to ")) {
            current.path = line.slice("rename to ".length);
            current.status = "renamed";
        } else if (line.startsWith("Binary files ")) {
            current.binary = true;
        } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
            // File path markers — the reliable paths already came from `diff --git`.
            pushHunk();
        } else if (line.startsWith("@@")) {
            pushHunk();
            hunk = { header: line, lines: [] };
        } else if (hunk) {
            if (line.startsWith("+")) {
                current.additions++;
                hunk.lines.push({ kind: "add", content: line.slice(1) });
            } else if (line.startsWith("-")) {
                current.deletions++;
                hunk.lines.push({ kind: "del", content: line.slice(1) });
            } else if (line.startsWith(" ")) {
                hunk.lines.push({ kind: "context", content: line.slice(1) });
            }
            // "\ No newline at end of file" and blank trailing lines are ignored.
        }
    }
    pushHunk();
    if (current) {
        files.push(current);
    }
    return files;
}

/**
 * Extract old/new paths from a `diff --git a/x b/y` line. Uses the b/ marker to
 * split so paths containing " b/" don't confuse the parse; falls back to the
 * a/ b/ prefixes stripped.
 */
function parseDiffGitPaths(line: string): { oldPath: string; newPath: string } {
    const body = line.slice("diff --git ".length);
    const marker = body.indexOf(" b/");
    if (marker !== -1) {
        const oldPath = body.slice(0, marker).replace(/^a\//, "");
        const newPath = body.slice(marker + 1).replace(/^b\//, "");
        return { oldPath, newPath };
    }
    return { oldPath: body, newPath: body };
}
