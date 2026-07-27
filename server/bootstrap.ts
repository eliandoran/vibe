/**
 * Process bootstrap: bind the API to a port, kick off the workspace's managed
 * dev server and preview proxy, and take the whole tree down cleanly on a
 * signal.
 *
 * Kept apart from `app.ts` (which only builds the express app) so the routes
 * can be exercised without a listening socket, and so the shutdown path can be
 * driven in tests with an injected `exit`.
 */

import type { Server } from "node:http";

import { createApp } from "./app.ts";
import { DATA_DIR, PORT, WORKSPACE_DIR, ensureDataDirs } from "./config.ts";
import { autostartDevServer, stopAllDevServers } from "./devserver.ts";
import { startPreviewProxy } from "./preview.ts";

/** Signals that mean "shut down"; a second one force-quits. */
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Create the data dirs, build the app and start listening. */
export function startServer(port: number = PORT): Server {
    ensureDataDirs();
    return createApp().listen(port, () => {
        console.log(`[vibe] server on http://localhost:${port}`);
        console.log(`[vibe] workspace: ${WORKSPACE_DIR}`);
        console.log(`[vibe] data dir:  ${DATA_DIR}`);
        autostartDevServer(WORKSPACE_DIR);
        startPreviewProxy();
    });
}

/**
 * Take dev-server children down on SIGINT/SIGTERM before exiting. They run
 * detached (their own process group) and would otherwise outlive us.
 *
 * `exit` is injectable so tests can drive the handler without killing the test
 * runner. Returns a disposer that unregisters the handlers again.
 */
export function installShutdownHandlers(exit: (code: number) => void = code => process.exit(code)): () => void {
    let shuttingDown = false;
    const handler = () => {
        if (shuttingDown) {
            exit(1); // second signal: force quit
            return;
        }
        shuttingDown = true;
        void stopAllDevServers().finally(() => exit(0));
    };
    for (const signal of SHUTDOWN_SIGNALS) {
        process.on(signal, handler);
    }
    return () => {
        for (const signal of SHUTDOWN_SIGNALS) {
            process.off(signal, handler);
        }
    };
}
