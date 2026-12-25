import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string): string {
  return readFileSync(resolve(root, path), "utf8");
}

describe("notification product boundary", () => {
  it("keeps free local thresholds in the desktop process", () => {
    const rust = source("apps/desktop/src-tauri/src/notifications.rs");
    const view = source("apps/desktop/src-tauri/src/desktop_view.rs");
    const app = source("apps/desktop/ui/app.js");
    expect(rust).toContain("const THRESHOLDS: [u32; 3] = [60, 80, 90]");
    /* 3.0: a sleeping or closed window can no longer lose an alert. */
    expect(view).toContain("notifications::evaluate(");
    expect(app).not.toMatch(/evaluateNotifications|setTrayStatus/u);
    /* 2.0.3 owner decision: the bell and its events list left the desktop
       window, so only the threshold evaluation and the user's settings stay. */
    const settings = source("apps/desktop/ui/settings.js");
    expect(settings).toMatch(/threshold60[\s\S]*threshold80[\s\S]*threshold90/u);
    expect(settings).toContain('"alerts-reset"');
  });

  it("keeps remote controls behind the Pro function and the bell", () => {
    const bell = source("apps/web/app/app/notification-bell.tsx");
    const client = source("apps/web/lib/pro-notifications.ts");
    expect(bell).toContain("NotificationBell");
    const settings = source("apps/web/app/app/notification-settings.tsx");
    expect(settings).toMatch(/quietStart[\s\S]*alerts\.from/u);
    expect(settings).toContain('t("alerts.digest")');
    expect(client).toMatch(/functions\.invoke(<T>)?\("pro-service"/u);
  });

  it("receives push only through the application service worker", () => {
    const worker = source("apps/web/public/sw.js");
    expect(worker).toContain('self.addEventListener("push"');
    expect(worker).toContain('self.addEventListener("notificationclick"');
    expect(worker).toContain('showNotification(title');
  });
});
