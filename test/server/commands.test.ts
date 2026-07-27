import { describe, expect, it } from "vitest";

import { expandCommand } from "../../server/commands.ts";

describe("expandCommand", () => {
    it("expands an exact /commit message into the full instruction", () => {
        const expanded = expandCommand("/commit");
        expect(expanded).not.toBe("/commit");
        expect(expanded).toContain("Commit the current workspace changes");
        expect(expanded).toContain("Do not push.");
    });

    it("ignores surrounding whitespace when matching a command", () => {
        expect(expandCommand("  /commit\n")).toBe(expandCommand("/commit"));
    });

    it("leaves a message that merely mentions a command untouched", () => {
        const text = "please run /commit when the tests pass";
        expect(expandCommand(text)).toBe(text);
    });

    it("leaves an unknown command untouched", () => {
        expect(expandCommand("/deploy")).toBe("/deploy");
    });

    it("leaves ordinary prose untouched, whitespace included", () => {
        expect(expandCommand("  hello  ")).toBe("  hello  ");
    });

    it("returns the empty string unchanged", () => {
        expect(expandCommand("")).toBe("");
    });

    it.each(["constructor", "toString", "valueOf", "__proto__"])(
        "leaves the inherited Object property %s untouched",
        name => {
            expect(expandCommand(name)).toBe(name);
        }
    );
});
