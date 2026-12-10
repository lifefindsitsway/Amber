import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { authMeDtoSchema } from "../../shared/dto/system.ts";
import { resolveEndpoint } from "../api/client.ts";
import { useApi, useTaskHub } from "../api/context.tsx";
import { queryKeys } from "../api/queries.ts";
import { Link } from "react-router";
import { requestOpenTasks } from "../shell/task-panel.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { Modal } from "../ui/modal.tsx";
import { Banner } from "../ui/notice.tsx";
import { EVENT_SIDECAR_FAILED, EVENT_SIDECAR_RESTARTED, onShellEvent } from "./bridge.ts";
import { downloadProgressLabel, releasePageUrl, UpdateFailureNotice } from "./update-failure-notice.tsx";
import { parseUpdateNotes } from "./update-notes.ts";
import { UpdateProvider, useBackupBusy, useUpdater, type UpdateController } from "./updater.ts";
import { useDesktop } from "./use-desktop.ts";

/**
 * Desktop wiring at the app root: following a restarted sidecar, the banner when it
 * is gone for good, external links in the system browser, window fullscreen following the
 * page, and the update prompt. In server mode only the update prompt, for the signed-in
 * administrator; nothing else outside the desktop client.
 */
export function DesktopIntegration(props: { updateController?: UpdateController } = {}) {
  const desktop = useDesktop();
  const serverUpdates = useServerUpdates();
  const failed = useSidecarRecovery(desktop);
  useExternalLinks(desktop);
  useNativeFullscreen(desktop);
  const controller = props.updateController === undefined ? {} : { controller: props.updateController };
  return (
    <>
      {failed ? <SidecarFailedBanner /> : null}
      {desktop ? (
        <UpdateProvider {...controller}>
          <UpdatePrompt />
        </UpdateProvider>
      ) : serverUpdates ? (
        <UpdateProvider {...controller}>
          <ServerUpdatePrompt />
        </UpdateProvider>
      ) : null}
    </>
  );
}

/**
 * Server mode: whether the update check may run, which is once the administrator is signed in
 * with a usable password. Before that every check would be refused and spend the one automatic
 * check of the page.
 */
function useServerUpdates(): boolean {
  const client = useApi();
  const server = client.mode === "server";
  const me = useQuery({
    queryKey: queryKeys.me,
    queryFn: () => client.get("/api/auth/me", authMeDtoSchema, { authRedirect: false }),
    staleTime: Infinity,
    enabled: server,
  });
  return server && me.data?.role === "admin" && !me.data.mustChangePassword;
}

/**
 * After the shell restarted the sidecar (new port, new token): point the client at the new
 * endpoint, reopen the task stream, and refetch every query, since nothing published while
 * the backend was down is replayed. Returns whether the shell gave up.
 */
export function useSidecarRecovery(enabled: boolean): boolean {
  const client = useApi();
  const hub = useTaskHub();
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    let disposed = false;
    const unsubscribers: Array<() => void> = [];
    const keep = (unsubscribe: () => void): void => {
      if (disposed) unsubscribe();
      else unsubscribers.push(unsubscribe);
    };
    void onShellEvent(EVENT_SIDECAR_RESTARTED, () => {
      void (async () => {
        client.setEndpoint(await resolveEndpoint());
        hub.reconnect();
        setFailed(false);
        await queryClient.invalidateQueries();
      })();
    }).then(keep);
    void onShellEvent<string>(EVENT_SIDECAR_FAILED, () => setFailed(true)).then(keep);
    return () => {
      disposed = true;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [enabled, client, hub, queryClient]);
  return failed;
}

/** The http(s) URL an anchor click should leave the app for, if it is one. */
export function externalHref(anchor: HTMLAnchorElement, appOrigin: string): string | undefined {
  let url: URL;
  try {
    url = new URL(anchor.href, appOrigin);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return anchor.target === "_blank" || url.origin !== appOrigin ? url.href : undefined;
}

/**
 * Desktop client: http(s) links that would leave the app (new tab or another origin) open
 * in the system browser through the opener plugin; every other scheme is left alone and the
 * shell's capability allows nothing else anyway.
 */
export function useExternalLinks(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onClick = (event: MouseEvent): void => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const anchor = event.target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = externalHref(anchor, window.location.origin);
      if (href === undefined) return;
      event.preventDefault();
      void import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => undefined);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [enabled]);
}

/**
 * Desktop client: an element entering fullscreen (the local player, or a platform iframe's
 * own fullscreen button) only fills the WebView, so the window follows it into and out of
 * fullscreen. A failed call leaves the window as it is.
 */
export function useNativeFullscreen(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onChange = (): void => {
      const fullscreen = (document.fullscreenElement ?? null) !== null;
      void import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().setFullscreen(fullscreen))
        .catch(() => undefined);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [enabled]);
}

function SidecarFailedBanner() {
  const { t } = useTranslation();
  return (
    <Banner tone="error" announce="alert" className="fixed inset-x-0 top-0 z-[60]" testId="sidecar-failed">
      {t("shell.desktop.sidecarFailed")}
    </Banner>
  );
}

/**
 * The bottom-right update card: one automatic check per process when the
 * preference allows it; a found version is offered, never downloaded unasked. The card
 * follows the download and the install, explains a refused maintenance admission, and after a
 * failure offers a retry or 「稍后」, which closes it. The card is never taller than the window:
 * the notes give way first, so the status and the buttons stay whole.
 */
function UpdatePrompt() {
  const { t } = useTranslation();
  const update = useUpdater();
  const backupBusy = useBackupBusy();
  const { controller } = update;
  useEffect(() => {
    void controller.autoCheck();
  }, [controller]);
  const visible = update.prompt && (update.status === "available" || update.status === "downloading" || update.status === "ready_to_install" || update.status === "installing" || (update.status === "failed" && update.error?.step !== "check"));
  return (
    <>
      {visible ? (
        <div className={UPDATE_CARD_CLASS} role="status" data-testid="update-prompt">
          <UpdateCardHeader version={update.version} />
          {update.notes === undefined || update.notes.trim() === "" ? null : <UpdateNotes notes={update.notes} />}
          <div className="flex shrink-0 flex-col gap-2.5 border-t border-line bg-panel px-5 py-3">
            <p className="flex items-start gap-1.5 text-note text-muted">
              <ShieldCheck aria-hidden="true" size={13} className="mt-[0.2em] shrink-0 text-ok" />
              <span>{t("shell.desktop.updateBackupHint")}</span>
            </p>
            <UpdateProgressLine />
            {update.status === "ready_to_install" ? <p className="text-note text-muted">{t("shell.desktop.updateDownloaded")}</p> : null}
            {update.status === "installing" ? <p className="text-note text-muted">{t("shell.desktop.updateInstalling")}</p> : null}
            {update.status === "failed" && update.error !== undefined ? <UpdateFailureNotice error={update.error} version={update.version} /> : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Link to="/settings/backup" className="inline-flex h-9 items-center rounded-md px-3 text-sm font-medium text-link hover:bg-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" data-testid="update-backup-first">
                {t("shell.desktop.updateBackupFirst")}
              </Link>
              {update.status === "available" || update.status === "failed" ? (
                <Button variant="ghost" onClick={() => controller.later()} data-testid="update-later">
                  {t("shell.desktop.updateLater")}
                </Button>
              ) : null}
              {update.status === "available" ? (
                <Button variant="primary" disabled={backupBusy} onClick={() => void controller.download()} data-testid="update-download">
                  {t("shell.desktop.updateDownload")}
                </Button>
              ) : null}
              {update.status === "ready_to_install" ? (
                <Button variant="primary" disabled={backupBusy} onClick={() => void controller.install()} data-testid="update-install">
                  {t("shell.desktop.updateInstall")}
                </Button>
              ) : null}
              {update.status === "failed" ? (
                <Button variant="primary" onClick={() => void controller.retry()} data-testid="update-retry">
                  {t("shell.desktop.updateRetry")}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      <UpdateBlockedDialog />
    </>
  );
}

const UPDATE_CARD_CLASS =
  "fixed right-5 bottom-5 z-50 flex max-h-[calc(100dvh-2.5rem)] w-[26rem] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-xl border border-line bg-surface text-sm text-ink shadow-2xl";

/** The card's title row: the found version beside the heading. */
function UpdateCardHeader(props: { version: string | undefined }) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3">
      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        <Sparkles size={16} />
      </span>
      <p className="min-w-0 flex-1 text-[15px] font-semibold">{t("shell.desktop.updateTitle")}</p>
      <span className="shrink-0 rounded-full border border-accent/25 bg-accent-soft px-2 py-px text-[11px] font-semibold tracking-wide tabular-nums text-accent" data-testid="update-version">
        v{props.version ?? ""}
      </span>
    </div>
  );
}

/**
 * Server mode's update card, raised by the automatic check like the client's: the version and
 * the notes, then the release page in place of downloading, since a server is upgraded by hand
 * following its deployment guide. 「稍后」 hides it for this version until the page reloads.
 */
function ServerUpdatePrompt() {
  const { t } = useTranslation();
  const update = useUpdater();
  const { controller } = update;
  useEffect(() => {
    void controller.autoCheck();
  }, [controller]);
  if (!update.prompt || update.status !== "available") return null;
  return (
    <div className={UPDATE_CARD_CLASS} role="status" data-testid="update-prompt">
      <UpdateCardHeader version={update.version} />
      {update.notes === undefined || update.notes.trim() === "" ? null : <UpdateNotes notes={update.notes} />}
      <div className="flex shrink-0 flex-col gap-2.5 border-t border-line bg-panel px-5 py-3">
        <p className="flex items-start gap-1.5 text-note text-muted" data-testid="update-server-hint">
          <ShieldCheck aria-hidden="true" size={13} className="mt-[0.2em] shrink-0 text-ok" />
          <span>{t("shell.desktop.updateServerHint")}</span>
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Link to="/settings/backup" className="inline-flex h-9 items-center rounded-md px-3 text-sm font-medium text-link hover:bg-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" data-testid="update-backup-first">
            {t("shell.desktop.updateBackupFirst")}
          </Link>
          <Button variant="ghost" onClick={() => controller.later()} data-testid="update-later">
            {t("shell.desktop.updateLater")}
          </Button>
          <a href={releasePageUrl(update.version)} target="_blank" rel="noopener noreferrer" className={buttonClass("primary")} data-testid="update-release-notes">
            {t("shell.desktop.updateReleaseNotes")}
          </a>
        </div>
      </div>
    </div>
  );
}

/**
 * The notes of a found update, laid out as an opening paragraph and titled sections of items.
 * They come from the update feed, so they are rendered as text only. A fade at the bottom shows
 * there is more to scroll.
 */
function UpdateNotes(props: { notes: string }) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const node = scroller.current;
    if (node !== null) setMore(node.scrollTop + node.clientHeight < node.scrollHeight - 2);
  }, []);
  useEffect(measure, [measure, props.notes]);
  // The card lets the notes shrink when the status under them grows (a failure) or the window is short.
  useEffect(() => {
    const node = scroller.current;
    if (node === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measure]);
  return (
    <div className="relative flex min-h-0 flex-col">
      <div ref={scroller} onScroll={measure} className="max-h-72 min-h-0 overflow-y-auto px-5 pb-4 [scrollbar-color:var(--color-line)_transparent] [scrollbar-width:thin]" role="region" aria-label={t("shell.desktop.updateNotes")} data-testid="update-notes">
        {parseUpdateNotes(props.notes).map((block, index) =>
          block.kind === "paragraph" ? (
            <p key={index} className="mt-3 text-[13px] leading-relaxed text-ink first:mt-0">
              {block.text}
            </p>
          ) : (
            <section key={index} className="mt-4 first:mt-0" data-testid="update-notes-section">
              {block.title === undefined ? null : (
                <h3 className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-ink">
                  <span aria-hidden="true" className="h-3 w-0.5 rounded-full bg-accent" />
                  {block.title}
                </h3>
              )}
              <ul className="flex flex-col gap-1.5">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex} className="flex gap-2.5 text-[13px] leading-relaxed text-muted">
                    <span aria-hidden="true" className="mt-[0.6em] size-1.5 shrink-0 rounded-full bg-accent" />
                    <span className="min-w-0">{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          ),
        )}
      </div>
      {more ? <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-surface to-transparent" data-testid="update-notes-fade" /> : null}
    </div>
  );
}

/**
 * Download progress of the current update, when one is downloading. While the shell reconnects
 * after a drop the bar keeps its place and a line under it says so; the bytes resume from there.
 */
export function UpdateProgressLine() {
  const { t } = useTranslation();
  const update = useUpdater();
  if (update.status !== "downloading" || update.progress === undefined) return null;
  const { downloaded, total, retrying } = update.progress;
  const label = t("shell.desktop.updateDownloading", { progress: downloadProgressLabel(t, update.progress) });
  return (
    <div data-testid="update-progress">
      <p className="text-xs text-muted tabular-nums">{label}</p>
      {total === undefined || total === 0 ? null : <progress className="mt-1.5 block h-1.5 w-full" max={total} value={Math.min(downloaded, total)} aria-label={label} />}
      {/* Always present, so the reconnect line is announced when it appears. */}
      <div aria-live="polite">
        {retrying === undefined ? null : (
          <p className="mt-1.5 text-xs text-muted" data-testid="update-retrying">
            {t("shell.desktop.updateRetrying", { attempt: retrying.attempt })}
          </p>
        )}
      </div>
    </div>
  );
}

const BLOCKED_REASONS = [
  "conflict.tasks_unfinished",
  "conflict.tasks_still_running",
  "conflict.chat_inflight",
  "conflict.backup_in_progress",
  "conflict.cache_migrating",
  "conflict.starting_up",
  "conflict.maintenance",
] as const;
type BlockedReason = (typeof BLOCKED_REASONS)[number];

function isBlockedReason(code: string): code is BlockedReason {
  return (BLOCKED_REASONS as readonly string[]).includes(code);
}

/** Why the sidecar refused the maintenance admission, with the ways on: wait, cancel tasks, or give up. */
export function UpdateBlockedDialog() {
  const { t } = useTranslation();
  const update = useUpdater();
  const { controller } = update;
  const blocked = update.blocked;
  const tasks = blocked?.some((code) => code === "conflict.tasks_unfinished" || code === "conflict.tasks_still_running") === true;
  return (
    <Modal
      open={blocked !== undefined}
      onOpenChange={(open) => (open ? undefined : controller.dismissBlocked())}
      title={t("shell.desktop.updateBlockedTitle")}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              controller.dismissBlocked();
              controller.later();
            }}
          >
            {t("shell.desktop.updateBlockedAbandon")}
          </Button>
          {tasks ? (
            <Button
              onClick={() => {
                controller.dismissBlocked();
                requestOpenTasks();
              }}
            >
              {t("shell.desktop.updateBlockedCancelTasks")}
            </Button>
          ) : null}
          <Button variant="primary" onClick={() => controller.dismissBlocked()}>
            {t("shell.desktop.updateBlockedWait")}
          </Button>
        </>
      }
    >
      <p className="mb-2 text-sm">{t("shell.desktop.updateBlockedIntro")}</p>
      <ul className="list-disc pl-5 text-sm" data-testid="update-blocked-reasons">
        {(blocked ?? []).map((code) => (
          <li key={code}>{isBlockedReason(code) ? t(`shell.desktop.updateBlockedReason.${code}`) : t("shell.desktop.updateBlockedReason.other", { code })}</li>
        ))}
      </ul>
    </Modal>
  );
}
