import { describe, expect, it } from "vitest";

import { errorMessage } from "../../shared/errors.ts";

describe("errorMessage", () => {
    it("takes the message of an Error", () => {
        expect(errorMessage(new Error("git exploded"))).toBe("git exploded");
    });

    it("takes the message of an Error subclass", () => {
        expect(errorMessage(new TypeError("not a function"))).toBe("not a function");
    });

    it("stringifies a thrown string", () => {
        expect(errorMessage("plain failure")).toBe("plain failure");
    });

    it("stringifies a thrown object, null and undefined", () => {
        expect(errorMessage({ code: "EACCES" })).toBe("[object Object]");
        expect(errorMessage(null)).toBe("null");
        expect(errorMessage(undefined)).toBe("undefined");
    });
});
