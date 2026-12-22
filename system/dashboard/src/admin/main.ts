import { AdminApp } from "./app";

declare global {
    interface Window {
        __miceliaAdminApp?: AdminApp;
    }
}

function boot(): void {
    const app = new AdminApp(document);
    window.__miceliaAdminApp = app;
    void app.start();
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
    boot();
}
