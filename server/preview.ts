/**
 * Dev-server preview proxies — one plain HTTP server per workspace, each on
 * its own port, forwarding every request (and WebSocket upgrade, so HMR works)
 * to that workspace's managed dev server on loopback.
 *
 * A whole-origin proxy on a dedicated port, rather than a path prefix under
 * the API server, because dev servers assume they own their origin: absolute
 * asset paths (`/assets/…`, `/@vite/client`) and location-derived HMR socket
 * URLs all break under a prefix, and rewriting HTML/JS to compensate is a
 * losing game. It also makes the preview reachable from other devices (the
 * phone use case) even though Vite and friends bind only to loopback — the
 * proxy listens on all interfaces and connects to loopback from the inside.
 *
 * The default workspace's proxy is created at boot on PREVIEW_PORT; other
 * workspaces (worktree chats, extra repos) get one lazily on their first
 * dev-server status request, on the next free port scanning up from
 * PREVIEW_PORT. The client never assumes a port — it reads `previewPort`
 * from the dev-server status.
 */

import http from "node:http";
import net from "node:net";
import path from "node:path";

import { errorMessage } from "../shared/errors.ts";
import { PREVIEW_PORT, WORKSPACE_DIR } from "./config.ts";
import { getDevServerStatus } from "./devserver.ts";

/** How many ports above PREVIEW_PORT to try before giving up. */
const PORT_SCAN_LIMIT = 50;

interface PreviewProxy {
    port: number;
    server: http.Server;
}

/** workspace dir → proxy (as a promise, so concurrent ensures share one). */
const proxies = new Map<string, Promise<PreviewProxy>>();
/** Ports held by resolved proxies — skipped when allocating the next one. */
const allocatedPorts = new Set<number>();

/** Where to forward: the workspace's dev-server port, when it could be serving. */
function targetPort(dir: string): number | undefined {
    const status = getDevServerStatus(dir);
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

/**
 * The proxy port for a workspace, creating the proxy if needed. Idempotent and
 * safe to call on every status request. Rejects when no port could be bound.
 */
export async function ensurePreviewProxy(workspaceDir: string): Promise<number> {
    const dir = path.resolve(workspaceDir);
    let entry = proxies.get(dir);
    if (!entry) {
        entry = createProxy(dir);
        proxies.set(dir, entry);
        // A failed creation must not poison the map — let a later call retry.
        entry.catch(() => proxies.delete(dir));
    }
    return (await entry).port;
}

/** Shut down a workspace's proxy and release its port (chat deletion). */
export async function closePreviewProxy(workspaceDir: string): Promise<void> {
    const dir = path.resolve(workspaceDir);
    const entry = proxies.get(dir);
    if (!entry) {
        return;
    }
    proxies.delete(dir);
    try {
        const proxy = await entry;
        allocatedPorts.delete(proxy.port);
        proxy.server.close();
        proxy.server.closeAllConnections();
    } catch {
        // never bound — nothing to release
    }
}

/** Create the default workspace's proxy at boot (it gets PREVIEW_PORT itself). */
export function startPreviewProxy(): void {
    ensurePreviewProxy(WORKSPACE_DIR)
        .then(port => console.log(`[vibe] preview proxy on http://localhost:${port}`))
        .catch(error => {
            // The preview is a convenience, not worth taking the API server down over.
            console.error("[vibe] preview proxy failed:", errorMessage(error));
        });
}

/** Build the proxy server for a workspace and bind it to the next free port. */
async function createProxy(dir: string): Promise<PreviewProxy> {
    const server = buildProxyServer(dir);
    for (let candidate = PREVIEW_PORT; candidate < PREVIEW_PORT + PORT_SCAN_LIMIT; candidate++) {
        if (allocatedPorts.has(candidate)) {
            continue;
        }
        try {
            await listen(server, candidate);
            allocatedPorts.add(candidate);
            // Errors after binding (rare) must not crash the process.
            server.on("error", error => {
                console.error(`[vibe] preview proxy for ${dir} errored:`, error.message);
            });
            return { port: candidate, server };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
                throw error;
            }
            // Taken by another process (or another vibe instance) — try the next.
        }
    }
    throw new Error(`no free preview port in ${PREVIEW_PORT}–${PREVIEW_PORT + PORT_SCAN_LIMIT - 1}`);
}

function listen(server: http.Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(port, () => {
            server.removeListener("error", onError);
            resolve();
        });
    });
}

function buildProxyServer(dir: string): http.Server {
    const server = http.createServer((req, res) => {
        const port = targetPort(dir);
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
            res.writeHead(upstreamRes.statusCode ?? 502, unframe(upstreamRes.headers));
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
        const port = targetPort(dir);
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

    return server;
}

/**
 * Upstream response headers with framing guards dropped. The preview iframe is
 * always on a different origin than the proxy it embeds (its own port), so a
 * dev server behind stock security headers — `X-Frame-Options: SAMEORIGIN` is
 * helmet's default — makes the browser blank the frame, even though the same
 * URL opens fine in a tab. A CSP `frame-ancestors` does the same and overrides
 * X-Frame-Options where both are sent, so both have to go. Everything else is
 * forwarded untouched.
 */
function unframe(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
    const out = { ...headers };
    delete out["x-frame-options"];
    const csp = out["content-security-policy"];
    if (typeof csp === "string") {
        const kept = csp.split(";").filter(directive => !/^\s*frame-ancestors\b/i.test(directive));
        // A policy that was *only* frame-ancestors must not become an empty header.
        if (kept.some(directive => directive.trim())) {
            out["content-security-policy"] = kept.join(";");
        } else {
            delete out["content-security-policy"];
        }
    }
    return out;
}
