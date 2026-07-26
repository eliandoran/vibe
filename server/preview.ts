/**
 * Dev-server preview proxy — a plain HTTP server on its own port that forwards
 * every request (and WebSocket upgrade, so HMR works) to the workspace's
 * managed dev server on loopback.
 *
 * A whole-origin proxy on a dedicated port, rather than a path prefix under
 * the API server, because dev servers assume they own their origin: absolute
 * asset paths (`/assets/…`, `/@vite/client`) and location-derived HMR socket
 * URLs all break under a prefix, and rewriting HTML/JS to compensate is a
 * losing game. It also makes the preview reachable from other devices (the
 * phone use case) even though Vite and friends bind only to loopback — the
 * proxy listens on all interfaces and connects to loopback from the inside.
 */

import http from "node:http";
import net from "node:net";

import { PREVIEW_PORT, WORKSPACE_DIR } from "./config.ts";
import { getDevServerStatus } from "./devserver.ts";

/** Where to forward: the managed dev server's port, when it could be serving. */
function targetPort(): number | undefined {
    const status = getDevServerStatus(WORKSPACE_DIR);
    return status.state === "running" || status.state === "starting" ? status.port : undefined;
}

/** Shown while the dev server is down; self-refreshes into the app once up. */
const WAITING_PAGE = `<!doctype html>
<html>
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="refresh" content="2">
    <title>vibe preview</title>
    <style>
        body { background: #101014; color: #9a9aa8; font-family: system-ui, sans-serif;
               display: grid; place-items: center; height: 100vh; margin: 0; }
        p { text-align: center; line-height: 1.6; }
    </style>
</head>
<body><p>The dev server is not running.<br>This page retries every 2 seconds.</p></body>
</html>`;

function waitingPage(res: http.ServerResponse): void {
    res.writeHead(502, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(WAITING_PAGE);
}

export function startPreviewProxy(): void {
    const server = http.createServer((req, res) => {
        const port = targetPort();
        if (port === undefined) {
            waitingPage(res);
            return;
        }
        const upstream = http.request({
            // "localhost", not 127.0.0.1: Vite binds only IPv6 loopback (::1)
            // on hosts that resolve localhost to ::1 first. Node's family
            // autoselection dials whichever loopback the server actually uses.
            host: "localhost",
            port,
            path: req.url,
            method: req.method,
            // Rewrite Host so dev servers with host checks (Vite's
            // `allowedHosts` defaults) accept the request.
            headers: { ...req.headers, host: `localhost:${port}` }
        }, upstreamRes => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
        });
        upstream.on("error", () => {
            if (!res.headersSent) {
                waitingPage(res);
            } else {
                res.destroy();
            }
        });
        req.pipe(upstream);
    });

    // WebSocket passthrough (Vite/Next HMR): replay the upgrade request to the
    // dev server verbatim (minus Host), then splice the sockets together.
    server.on("upgrade", (req, socket, head) => {
        const port = targetPort();
        if (port === undefined) {
            socket.destroy();
            return;
        }
        const upstream = net.connect({ port, host: "localhost" }, () => {
            const lines = [`${req.method} ${req.url} HTTP/1.1`];
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
                const name = req.rawHeaders[i];
                const value = name.toLowerCase() === "host" ? `localhost:${port}` : req.rawHeaders[i + 1];
                lines.push(`${name}: ${value}`);
            }
            upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
            if (head.length > 0) {
                upstream.write(head);
            }
            upstream.pipe(socket);
            socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        socket.on("error", () => upstream.destroy());
    });

    server.on("error", (error: NodeJS.ErrnoException) => {
        // Most likely EADDRINUSE — the preview is a convenience, not worth
        // taking the API server down over.
        console.error(`[vibe] preview proxy failed on port ${PREVIEW_PORT}:`, error.message);
    });

    server.listen(PREVIEW_PORT, () => {
        console.log(`[vibe] preview proxy on http://localhost:${PREVIEW_PORT}`);
    });
}
