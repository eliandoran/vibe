import http from "node:http";
import net from "node:net";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevServerStatus } from "../../shared/protocol.ts";
import { sandboxDir } from "../setup/server.ts";

/**
 * The dev-server registry is the only thing preview.ts reads, and it is what a
 * preview proxy is supposed to react to — mocking it lets a workspace be
 * "running on port N" without spawning anything. Everything else (the proxy
 * itself, its upstreams, the sockets between them) is real.
 */
const { statusMock } = vi.hoisted(() => ({ statusMock: vi.fn() }));
vi.mock("../../server/devserver.ts", () => ({ getDevServerStatus: statusMock }));

type PreviewModule = typeof import("../../server/preview.ts");

/** This file's private 50-port window, assigned by test/setup/server.ts. */
const BASE_PORT = Number(process.env.VIBE_PREVIEW_PORT);
const SCAN_LIMIT = 50;

const createServerOriginal = http.createServer;
// Kept so the test client keeps working while preview.ts's own `http.request`
// is stubbed.
const requestOriginal = http.request;

let preview: PreviewModule;
const usedDirs = new Set<string>();
const openServers: (http.Server | net.Server)[] = [];
const openSockets = new Set<net.Socket>();
let workspaceCounter = 0;

function workspace(): string {
    return sandboxDir(`preview-ws-${workspaceCounter++}`);
}

/**
 * preview.ts holds the proxy registry and the allocated-port set at module
 * scope, and config.ts reads PREVIEW_PORT at import time, so each case imports
 * the module afresh (optionally against a different port window).
 */
async function loadPreview(previewPort: number = BASE_PORT): Promise<PreviewModule> {
    process.env.VIBE_PREVIEW_PORT = String(previewPort);
    vi.resetModules();
    preview = await import("../../server/preview.ts");
    return preview;
}

/** `ensurePreviewProxy`, remembering the workspace so afterEach can close it. */
function ensure(dir: string): Promise<number> {
    usedDirs.add(dir);
    return preview.ensurePreviewProxy(dir);
}

function track<T extends http.Server | net.Server>(server: T): T {
    openServers.push(server);
    return server;
}

function trackSocket(socket: net.Socket): net.Socket {
    openSockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => openSockets.delete(socket));
    return socket;
}

function portOf(server: http.Server | net.Server): number {
    return (server.address() as net.AddressInfo).port;
}

function listenOn(server: http.Server | net.Server, port: number): Promise<void> {
    return new Promise(resolve => server.listen(port, () => resolve()));
}

function closeServer(server: http.Server | net.Server): Promise<void> {
    return new Promise(resolve => {
        if (server instanceof http.Server) {
            server.closeAllConnections();
        }
        server.close(() => resolve());
    });
}

/** A real HTTP dev server stand-in on an ephemeral port. */
async function startUpstream(handler: http.RequestListener): Promise<{ port: number; server: http.Server }> {
    const server = track(http.createServer(handler));
    await listenOn(server, 0);
    return { port: portOf(server), server };
}

/** A raw TCP upstream, for inspecting the bytes the upgrade path replays. */
async function startRawUpstream(): Promise<{
    port: number;
    received: () => string;
    write: (text: string) => void;
    closed: () => boolean;
}> {
    let received = "";
    let closed = false;
    let peer: net.Socket | undefined;
    const server = track(net.createServer(socket => {
        peer = socket;
        socket.on("error", () => undefined);
        socket.on("close", () => {
            closed = true;
        });
        socket.on("data", chunk => {
            received += chunk.toString("utf8");
        });
    }));
    await listenOn(server, 0);
    return {
        port: portOf(server),
        received: () => received,
        write: text => peer?.write(text),
        closed: () => closed
    };
}

/** A port that is guaranteed free (and therefore guaranteed to refuse). */
async function deadPort(): Promise<number> {
    const server = net.createServer();
    await listenOn(server, 0);
    const port = portOf(server);
    await closeServer(server);
    return port;
}

interface Fetched {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

/** Plain GET with no keep-alive agent, so no socket outlives the call. */
function get(port: number, urlPath: string): Promise<Fetched> {
    return new Promise((resolve, reject) => {
        const req = requestOriginal({ host: "127.0.0.1", port, path: urlPath, agent: false }, res => {
            let body = "";
            let done = false;
            res.setEncoding("utf8");
            res.on("data", chunk => {
                body += chunk;
            });
            res.on("error", reject);
            res.on("end", () => {
                done = true;
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
            });
            // A destroyed proxy response closes without ending.
            res.on("close", () => {
                if (!done) {
                    reject(new Error("response closed before it ended"));
                }
            });
        });
        req.on("error", reject);
        req.end();
    });
}

const UPGRADE_HEAD = "HEADBYTES";

/** Opens a raw connection to the proxy and sends a WebSocket upgrade request. */
function sendUpgrade(port: number, withHead: boolean): { socket: net.Socket; received: () => string } {
    const socket = trackSocket(net.connect(port, "127.0.0.1"));
    let received = "";
    socket.on("data", chunk => {
        received += chunk.toString("utf8");
    });
    socket.on("connect", () => {
        socket.write(
            `GET /hmr HTTP/1.1\r\n`
            + `Host: 127.0.0.1:${port}\r\n`
            + `Upgrade: websocket\r\n`
            + `Connection: Upgrade\r\n`
            + `Sec-WebSocket-Version: 13\r\n\r\n`
            + (withHead ? UPGRADE_HEAD : "")
        );
    });
    return { socket, received: () => received };
}

/**
 * Hands back the `http.Server` instances preview.ts builds. Also lifts their
 * listener cap: the real port scan reuses one server across every attempt, and
 * a failed `listen` leaves its one-shot 'listening' listener behind.
 */
function captureProxyServers(): http.Server[] {
    const created: http.Server[] = [];
    vi.spyOn(http, "createServer").mockImplementation(((...args: Parameters<typeof http.createServer>) => {
        const server = createServerOriginal(...args);
        server.setMaxListeners(0);
        created.push(server);
        return server;
    }) as typeof http.createServer);
    return created;
}

function status(overrides: Partial<DevServerStatus>): DevServerStatus {
    return { workspace: "/ws", configured: true, state: "stopped", ...overrides };
}

beforeEach(async () => {
    statusMock.mockReset();
    statusMock.mockReturnValue(status({ state: "stopped" }));
    await loadPreview();
});

afterEach(async () => {
    for (const dir of usedDirs) {
        await preview.closePreviewProxy(dir);
    }
    usedDirs.clear();
    for (const socket of openSockets) {
        socket.destroy();
    }
    openSockets.clear();
    for (const server of openServers.splice(0)) {
        await closeServer(server);
    }
    process.env.VIBE_PREVIEW_PORT = String(BASE_PORT);
    vi.restoreAllMocks();
});

describe("ensurePreviewProxy", () => {
    it("binds the configured preview port for the first workspace", async () => {
        expect(await ensure(workspace())).toBe(BASE_PORT);
    });

    it("returns the same port for repeated calls on one workspace", async () => {
        const dir = workspace();
        expect(await ensure(dir)).toBe(await ensure(dir));
    });

    it("shares a single proxy between concurrent calls", async () => {
        const dir = workspace();
        const [first, second] = await Promise.all([ensure(dir), ensure(dir)]);
        expect(first).toBe(second);
        // If the concurrent calls had each created a proxy, this one would be +2.
        expect(await ensure(workspace())).toBe(BASE_PORT + 1);
    });

    it("skips ports already allocated to other workspaces", async () => {
        expect(await ensure(workspace())).toBe(BASE_PORT);
        expect(await ensure(workspace())).toBe(BASE_PORT + 1);
        expect(await ensure(workspace())).toBe(BASE_PORT + 2);
    });

    it("steps past a port held by another process", async () => {
        const blocker = track(net.createServer());
        await listenOn(blocker, BASE_PORT);
        expect(await ensure(workspace())).toBe(BASE_PORT + 1);
    });

    it("rethrows a listen failure that is not EADDRINUSE", async () => {
        await loadPreview(70_000); // out of the valid port range
        await expect(ensure(workspace())).rejects.toThrow(/port should be >= 0 and < 65536/);
    });

    it("rejects when every port in the scan window is taken", async () => {
        captureProxyServers();
        await blockWholeWindow();
        await expect(ensure(workspace())).rejects.toThrow(
            `no free preview port in ${BASE_PORT}–${BASE_PORT + SCAN_LIMIT - 1}`
        );
    });

    it("retries after a failed creation instead of caching the rejection", async () => {
        captureProxyServers();
        const blockers = await blockWholeWindow();
        const dir = workspace();
        await expect(ensure(dir)).rejects.toThrow(/no free preview port/);

        await closeServer(blockers[7]);
        expect(await ensure(dir)).toBe(BASE_PORT + 7);
    });

    /** Occupy this file's whole port window with real listeners. */
    async function blockWholeWindow(): Promise<net.Server[]> {
        const blockers: net.Server[] = [];
        for (let port = BASE_PORT; port < BASE_PORT + SCAN_LIMIT; port++) {
            const blocker = track(net.createServer());
            await listenOn(blocker, port);
            blockers.push(blocker);
        }
        return blockers;
    }

    it("logs but does not crash on a stray error after the proxy is bound", async () => {
        const created = captureProxyServers();
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const dir = workspace();
        await ensure(dir);
        created[0].emit("error", new Error("boom"));

        expect(errorSpy).toHaveBeenCalledWith(`[vibe] preview proxy for ${dir} errored:`, "boom");
    });
});

describe("closePreviewProxy", () => {
    it("does nothing for a workspace with no proxy", async () => {
        await expect(preview.closePreviewProxy(workspace())).resolves.toBeUndefined();
    });

    it("releases the port so a later workspace can reuse it", async () => {
        const first = workspace();
        expect(await ensure(first)).toBe(BASE_PORT);
        expect(await ensure(workspace())).toBe(BASE_PORT + 1);

        await preview.closePreviewProxy(first);
        usedDirs.delete(first);
        expect(await ensure(workspace())).toBe(BASE_PORT);
    });

    it("stops answering requests once closed", async () => {
        const dir = workspace();
        const port = await ensure(dir);
        await preview.closePreviewProxy(dir);
        usedDirs.delete(dir);
        await expect(get(port, "/")).rejects.toThrow();
    });

    it("tolerates a proxy whose creation rejected", async () => {
        await loadPreview(70_000);
        const dir = workspace();
        const creating = preview.ensurePreviewProxy(dir);
        const closing = preview.closePreviewProxy(dir);

        await expect(creating).rejects.toThrow();
        await expect(closing).resolves.toBeUndefined();
    });
});

describe("startPreviewProxy", () => {
    it("logs the proxy URL for the default workspace", async () => {
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        usedDirs.add(process.env.VIBE_WORKSPACE!);

        preview.startPreviewProxy();

        await vi.waitFor(() => {
            expect(logSpy).toHaveBeenCalledWith(`[vibe] preview proxy on http://localhost:${BASE_PORT}`);
        });
    });

    it("logs an Error's message instead of throwing when no port can be bound", async () => {
        await loadPreview(70_000);
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        preview.startPreviewProxy();

        await vi.waitFor(() => {
            expect(errorSpy).toHaveBeenCalledWith("[vibe] preview proxy failed:", expect.any(String));
        });
        expect(errorSpy.mock.calls[0][1]).toMatch(/port/i);
    });

    it("logs a non-Error rejection verbatim", async () => {
        // Only a broken `listen` can produce a non-Error failure here.
        const fake = new net.Server() as unknown as http.Server;
        (fake as unknown as { listen: () => void }).listen = () => {
            throw "listen exploded";
        };
        vi.spyOn(http, "createServer").mockReturnValue(fake);
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        preview.startPreviewProxy();

        await vi.waitFor(() => {
            expect(errorSpy).toHaveBeenCalledWith("[vibe] preview proxy failed:", "listen exploded");
        });
    });
});

describe("HTTP proxying", () => {
    it("forwards the request to the dev server and returns its response", async () => {
        let seenUrl = "";
        let seenHost = "";
        const upstream = await startUpstream((req, res) => {
            seenUrl = req.url ?? "";
            seenHost = String(req.headers.host);
            res.writeHead(201, { "Content-Type": "text/plain", "X-Upstream": "yes" });
            res.end("hello from the dev server");
        });
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));

        const port = await ensure(workspace());
        const response = await get(port, "/assets/app.js?v=1");

        expect(response.status).toBe(201);
        expect(response.body).toBe("hello from the dev server");
        expect(response.headers["x-upstream"]).toBe("yes");
        expect(seenUrl).toBe("/assets/app.js?v=1");
        // Rewritten so dev servers with host checks accept the request.
        expect(seenHost).toBe(`localhost:${upstream.port}`);
    });

    it("proxies while the dev server is still starting", async () => {
        const upstream = await startUpstream((_req, res) => res.end("starting up"));
        statusMock.mockReturnValue(status({ state: "starting", port: upstream.port }));

        const port = await ensure(workspace());
        expect((await get(port, "/")).body).toBe("starting up");
    });

    it("serves the waiting page when the dev server is not running", async () => {
        statusMock.mockReturnValue(status({ state: "stopped", port: 12345 }));
        const response = await get(await ensure(workspace()), "/");

        expect(response.status).toBe(502);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.body).toContain("The dev server is not running.");
    });

    it("serves the waiting page when the dev server is running without a known port", async () => {
        statusMock.mockReturnValue(status({ state: "running" }));
        expect((await get(await ensure(workspace()), "/")).status).toBe(502);
    });

    it("serves the waiting page when the upstream connection is refused", async () => {
        statusMock.mockReturnValue(status({ state: "running", port: await deadPort() }));
        const response = await get(await ensure(workspace()), "/");

        expect(response.status).toBe(502);
        expect(response.body).toContain("retries every 2 seconds");
    });

    it("falls back to 502 when the upstream response carries no status code", async () => {
        // Only reachable with a stubbed client: a real response always has one.
        const upstreamRes = Readable.from(["no status"]) as Readable & {
            statusCode?: number;
            headers: http.IncomingHttpHeaders;
        };
        upstreamRes.headers = { "x-from": "stub" };
        vi.spyOn(http, "request").mockImplementation(((_options: unknown, onResponse: (r: unknown) => void) => {
            const clientRequest = new PassThrough();
            setImmediate(() => onResponse(upstreamRes));
            return clientRequest as unknown as http.ClientRequest;
        }) as unknown as typeof http.request);
        statusMock.mockReturnValue(status({ state: "running", port: 45_999 }));

        const response = await get(await ensure(workspace()), "/");
        expect(response.status).toBe(502);
        expect(response.body).toBe("no status");
        expect(response.headers["x-from"]).toBe("stub");
    });

    it("destroys the response when the upstream dies after the headers were sent", async () => {
        const upstream = await startUpstream((_req, res) => {
            res.writeHead(200, { "Content-Length": "1000" });
            res.write("partial");
            // A reset (not a graceful close) is what makes the proxy's own
            // upstream request emit an error once the headers are already out.
            setTimeout(() => res.socket?.resetAndDestroy(), 20);
        });
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));

        await expect(get(await ensure(workspace()), "/")).rejects.toThrow();
    });
});

describe("framing guards", () => {
    async function proxied(headers: http.OutgoingHttpHeaders): Promise<Fetched> {
        const upstream = await startUpstream((_req, res) => {
            res.writeHead(200, headers);
            res.end("ok");
        });
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));
        return await get(await ensure(workspace()), "/");
    }

    it("drops X-Frame-Options", async () => {
        const response = await proxied({ "X-Frame-Options": "SAMEORIGIN", "X-Keep": "me" });
        expect(response.headers["x-frame-options"]).toBeUndefined();
        expect(response.headers["x-keep"]).toBe("me");
    });

    it("strips only the frame-ancestors directive from a CSP", async () => {
        const response = await proxied({
            "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; img-src *"
        });
        expect(response.headers["content-security-policy"]).toBe("default-src 'self'; img-src *");
    });

    it("removes a CSP that consisted only of frame-ancestors", async () => {
        const response = await proxied({ "Content-Security-Policy": "frame-ancestors 'none'" });
        expect(response.headers["content-security-policy"]).toBeUndefined();
    });

    it("leaves a response without a CSP alone", async () => {
        const response = await proxied({ "X-Other": "1" });
        expect(response.headers["content-security-policy"]).toBeUndefined();
        expect(response.headers["x-other"]).toBe("1");
    });
});

describe("WebSocket upgrades", () => {
    it("replays the upgrade request upstream with a rewritten Host and splices the sockets", async () => {
        const upstream = await startRawUpstream();
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));
        const port = await ensure(workspace());

        const client = sendUpgrade(port, /* withHead */ true);
        await vi.waitFor(() => expect(upstream.received()).toContain(UPGRADE_HEAD));

        expect(upstream.received()).toContain("GET /hmr HTTP/1.1\r\n");
        expect(upstream.received()).toContain(`Host: localhost:${upstream.port}\r\n`);
        expect(upstream.received()).toContain("Sec-WebSocket-Version: 13\r\n");
        expect(upstream.received()).not.toContain(`Host: 127.0.0.1:${port}`);

        upstream.write("HTTP/1.1 101 Switching Protocols\r\n\r\nFRAME");
        await vi.waitFor(() => expect(client.received()).toContain("FRAME"));

        client.socket.write("PONG");
        await vi.waitFor(() => expect(upstream.received()).toContain("PONG"));
    });

    it("forwards an upgrade that carries no leftover head bytes", async () => {
        const upstream = await startRawUpstream();
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));
        const port = await ensure(workspace());

        sendUpgrade(port, /* withHead */ false);
        await vi.waitFor(() => expect(upstream.received()).toContain("\r\n\r\n"));
        expect(upstream.received()).not.toContain(UPGRADE_HEAD);
    });

    it("destroys the upgrade when no dev server is running", async () => {
        statusMock.mockReturnValue(status({ state: "stopped" }));
        const port = await ensure(workspace());

        const client = sendUpgrade(port, false);
        await new Promise<void>(resolve => client.socket.on("close", () => resolve()));
        expect(client.received()).toBe("");
    });

    it("destroys the client socket when the dev server refuses the upgrade connection", async () => {
        statusMock.mockReturnValue(status({ state: "running", port: await deadPort() }));
        const port = await ensure(workspace());

        const client = sendUpgrade(port, false);
        await new Promise<void>(resolve => client.socket.on("close", () => resolve()));
        expect(client.received()).toBe("");
    });

    it("tears down the upstream connection when the client socket errors", async () => {
        const upstream = await startRawUpstream();
        statusMock.mockReturnValue(status({ state: "running", port: upstream.port }));
        const port = await ensure(workspace());

        const client = sendUpgrade(port, false);
        await vi.waitFor(() => expect(upstream.received()).toContain("\r\n\r\n"));

        client.socket.resetAndDestroy(); // RST → 'error' on the proxy's socket
        await vi.waitFor(() => expect(upstream.closed()).toBe(true));
    });
});
