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
                target: "http://localhost:3300",
                changeOrigin: true
            }
        }
    }
});
