/**
 * jsdom sandbox for the client suites: a clean `localStorage`, a predictable
 * URL, and no leftover stubs between tests.
 */

import { afterEach, beforeEach, vi } from "vitest";

beforeEach(() => {
    localStorage.clear();
    // Hash routing is tested by reading and writing `location.hash`; start from
    // a known state so one test can't leak a hash into the next.
    history.replaceState(null, "", "/");
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});
