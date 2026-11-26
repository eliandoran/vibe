/**
 * Vibe-owned slash commands. A user message that is *exactly* one of these
 * keys is expanded to the full instruction below when the agent prompt is
 * built (see `agent.ts`), while the stored/displayed message stays terse.
 *
 * This keeps the timeline readable (`/commit`, not a paragraph) and works in
 * any workspace repo — the instruction travels with vibe, so it does not
 * depend on the target repo defining a `.claude/commands/` file.
 *
 * Exact match only: a message that merely *contains* "/commit" in prose is
 * left untouched and sent as-is.
 */
const COMMANDS: Record<string, string> = {
    "/commit":
        "Commit the current workspace changes. Stage everything (including " +
        "untracked files), write a clear, conventional commit message that " +
        "summarizes the changes, and commit. Do not push."
};

/** Expand `text` if it is exactly a known command; otherwise return it unchanged. */
export function expandCommand(text: string): string {
    const key = text.trim();
    // `hasOwn`, not a plain lookup: a message of exactly "constructor" or
    // "toString" would otherwise pick up the inherited Object.prototype member.
    return Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : text;
}
