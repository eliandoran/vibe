import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
    root: "client",
    plugins: [preact()],
    build: {
        outDir: "dist",
        emptyOutDir: true
    },
    server: {
        port: 5173,
        proxy: {
            "/api": {
                // Same env var the API server binds to, so a dev stack started
                // on an alternate port (e.g. next to a prod instance) stays
                // wired to its own backend.
                target: `http://localhost:${process.env.VIBE_PORT ?? 3300}`,
                changeOrigin: true
            }
        }
    }
});
