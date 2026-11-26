/**
 * Process startup and shutdown. The signal handlers are invoked directly
 * rather than by emitting real signals — emitting SIGINT would also reach the
 * test runner's own handler and tear the run down.
 */

import { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/devserver.ts", () => ({
    autostartDevServer: vi.fn(),
    stopAllDevServers: vi.fn(async () => {}),
    getDevServerStatus: vi.fn(() => ({ workspace: "/w", configured: false, state: "stopped" })),
    getDevServerLogs: vi.fn(() => ({ lines: [] })),
    startDevServer: vi.fn(),
    stopDevServer: vi.fn(async () => {}),
    restartDevServer: vi.fn(async () => {})
}));

vi.mock("../../server/preview.ts", () => ({
    startPreviewProxy: vi.fn(),
    ensurePreviewProxy: vi.fn(async () => 41000),
    closePreviewProxy: vi.fn(async () => {})
}));

const { installShutdownHandlers, startServer } = await import("../../server/bootstrap.ts");
const { DATA_DIR, PORT, WORKSPACE_DIR } = await import("../../server/config.ts");
const { autostartDevServer, stopAllDevServers } = await import("../../server/devserver.ts");
const { startPreviewProxy } = await import("../../server/preview.ts");

afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

/** Register the shutdown handlers and hand back the one that was installed. */
function captureShutdownHandler(exit: (code: number) => void) {
    const on = vi.spyOn(process, "on");
    const dispose = installShutdownHandlers(exit);
    const signals = on.mock.calls.map(([signal]) => signal);
    const handler = on.mock.calls[0][1] as () => void;
    on.mockRestore();
    return { dispose, handler, signals };
}

describe("startServer", () => {
    it("creates the data directories and serves the API", async () => {
        const server = startServer(0);
        try {
            await vi.waitFor(() => expect(server.listening).toBe(true));
            const { port } = server.address() as AddressInfo;
            const response = await fetch(`http://127.0.0.1:${port}/api/workspace`);
            expect(await response.json()).toEqual({ path: WORKSPACE_DIR });
        } finally {
            // `fetch` leaves a pooled keep-alive socket behind, which would keep
            // the server open past the end of the test.
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("announces itself and starts the dev server and preview proxy once listening", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        const server = startServer(0);
        try {
            await vi.waitFor(() => expect(startPreviewProxy).toHaveBeenCalled());
            expect(autostartDevServer).toHaveBeenCalledWith(WORKSPACE_DIR);
            expect(log.mock.calls.flat().join("\n")).toContain(DATA_DIR);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("defaults to the configured port", () => {
        // Binding the configured port would collide with a real instance, so
        // `listen` is stubbed out: nothing binds and the listening callback
        // never runs, but the port it was asked for is still observable.
        const listen = vi.spyOn(Server.prototype, "listen")
            .mockImplementation(function (this: Server) {
                return this;
            } as Server["listen"]);

        const server = startServer();

        expect(listen).toHaveBeenCalledWith(PORT, expect.any(Function));
        expect(server.listening).toBe(false);
    });
});

describe("installShutdownHandlers", () => {
    it("stops every dev server before exiting cleanly", async () => {
        const exit = vi.fn();
        const { dispose, handler, signals } = captureShutdownHandler(exit);

        expect(signals).toEqual(["SIGINT", "SIGTERM"]);
        handler();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(stopAllDevServers).toHaveBeenCalledOnce();

        dispose();
    });

    it("force-quits on a second signal without waiting again", async () => {
        const exit = vi.fn();
        const { dispose, handler } = captureShutdownHandler(exit);

        handler();
        handler();
        expect(exit).toHaveBeenCalledWith(1);
        expect(stopAllDevServers).toHaveBeenCalledOnce();

        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        dispose();
    });

    it("unregisters both handlers when disposed", () => {
        const off = vi.spyOn(process, "off");
        const { dispose } = captureShutdownHandler(vi.fn());

        dispose();

        expect(off.mock.calls.map(([signal]) => signal)).toEqual(["SIGINT", "SIGTERM"]);
    });

    it("exits the process by default", async () => {
        const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
        const { dispose, handler } = captureShutdownHandler(undefined as unknown as (code: number) => void);

        // Two signals: the second takes the synchronous force-quit path, which
        // is enough to prove the default `exit` is wired to `process.exit`.
        handler();
        handler();

        expect(exit).toHaveBeenCalledWith(1);
        // The first signal left `stopAllDevServers().finally(…)` pending. Let it
        // settle here: if it drained after the spy was restored, it would call
        // the real `process.exit(0)` and kill the test worker.
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        dispose();
    });
});
