import "./styles.css";

import { render } from "preact";

import { App } from "./app.tsx";

const root = document.getElementById("app");
if (root) {
    render(<App />, root);
}

if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
}
