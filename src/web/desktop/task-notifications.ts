import type { TFunction } from "i18next";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { TaskDto } from "../../shared/dto/task.ts";
import { useApi, useTaskHub } from "../api/context.tsx";
import { taskKindLabel } from "../components/task-kind-label.ts";
import { useDesktop } from "./use-desktop.ts";

/** Sends one system notification, asking for permission the first time; failures stay silent. */
export async function notifySystem(title: string, body: string): Promise<void> {
  try {
    const notification = await import("@tauri-apps/plugin-notification");
    let granted = await notification.isPermissionGranted();
    if (!granted) {
      granted = (await notification.requestPermission()) === "granted";
    }
    if (granted) {
      notification.sendNotification({ title, body });
    }
  } catch {
    // A missing permission or plugin only loses the notification; the task list still shows the result.
  }
}

/**
 * Asks once per page for the browser's notification permission, and only while the user has
 * just interacted (submitting a task): browsers such as Firefox ignore a request made without a
 * user gesture, and asking when a task finishes would come while the user is away.
 */
let permissionAsked = false;
export function askBrowserPermission(): void {
  try {
    if (permissionAsked || typeof Notification === "undefined" || !window.isSecureContext) return;
    if (Notification.permission !== "default" || navigator.userActivation?.isActive !== true) return;
    permissionAsked = true;
    void Notification.requestPermission().catch(() => undefined);
  } catch {
    // An unsupported permission request only loses the notification.
  }
}

/** Test hook: lets each test start as a fresh page that has not asked yet. */
export function resetBrowserPermissionAsked(): void {
  permissionAsked = false;
}

/**
 * The browser's notification, for server mode. Browsers only offer notifications to secure
 * pages (HTTPS or localhost); without permission nothing is shown, and the task list still
 * shows the result.
 */
export function notifyBrowser(title: string, body: string): void {
  try {
    if (typeof Notification === "undefined" || !window.isSecureContext) return;
    if (Notification.permission === "granted") {
      new Notification(title, { body });
    }
  } catch {
    // A refused or unsupported notification only loses the notification.
  }
}

/**
 * A notification when a Task reaches its final state while the window is not focused (in the
 * foreground the task list already shows it): a system notification in the desktop client, a
 * browser notification in server mode. A plain browser on the local backend shows none.
 */
export function useTaskNotifications(): void {
  const hub = useTaskHub();
  const desktop = useDesktop();
  const server = useApi().mode === "server";
  const { t } = useTranslation();
  useEffect(() => {
    if (!desktop && !server) return undefined;
    return hub.onEvent((event) => {
      if (event.type !== "task.finished") {
        if (!desktop) askBrowserPermission();
        return;
      }
      if (document.hasFocus()) return;
      const { title, body } = taskNotification(event.task, t);
      if (desktop) void notifySystem(title, body);
      else notifyBrowser(title, body);
    });
  }, [hub, desktop, server, t]);
}

/** Title = what the Task worked on (its kind when untitled); body = kind and final status. */
export function taskNotification(task: Pick<TaskDto, "kind" | "comparison" | "statusProjection" | "targetTitle">, t: TFunction): { title: string; body: string } {
  const kind = taskKindLabel(task, t);
  return {
    title: task.targetTitle ?? kind,
    body: t("shell.notification.finished", { kind, status: t(`common.status.${task.statusProjection}`) }),
  };
}
