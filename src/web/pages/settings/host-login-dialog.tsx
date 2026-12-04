import { useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, CircleX, LoaderCircle, LockKeyhole, TimerOff, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { HOST_BROWSER_LOGIN_POLL_MS } from "../../../shared/defaults.ts";
import { platformAccountDtoSchema, platformHostLoginAttemptDtoSchema, platformHostLoginStatusDtoSchema, type PlatformHostLoginStatusDto } from "../../../shared/dto/platform-account.ts";
import { HOST_BROWSER_UNAVAILABLE_REASONS, type HostBrowserUnavailableReason } from "../../../shared/enums.ts";
import { ApiError } from "../../api/client.ts";
import { useApi } from "../../api/context.tsx";
import { queryKeys } from "../../api/queries.ts";
import { closeXiaohongshuLogin, openXiaohongshuLogin, waitXiaohongshuLogin } from "../../desktop/bridge.ts";
import { Button } from "../../ui/button.tsx";
import { Spinner } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { TextAction } from "../../ui/notice.tsx";
import { PlatformIcon } from "../../ui/platform-icons/platform-icon.tsx";
import { TrustLine } from "./qr-login-dialog.tsx";
import { RequestError } from "./settings-ui.tsx";

/** The platforms whose own login page Amber can open in a separate window. */
export type OfficialLoginPlatform = "bilibili" | "xiaohongshu";

/**
 * Who opens the window: `host` asks the server to open a browser on the machine it runs on and
 * polls the attempt; `desktop` asks the desktop shell for its own login window and hands each
 * candidate login to the server, which stores it only once the platform confirms it.
 */
export type OfficialLoginVia = "host" | "desktop";

/** The address the login page is on, shown under the dialog's title. */
const OFFICIAL_SITE: Readonly<Record<OfficialLoginPlatform, string>> = {
  bilibili: "passport.bilibili.com",
  xiaohongshu: "www.xiaohongshu.com",
};

interface ShellWindow {
  open: () => Promise<{ cookies: string } | null>;
  wait: () => Promise<{ cookies: string } | null>;
  close: () => Promise<void>;
}

/** The desktop shell's login windows that report candidate logins (bilibili's has its own, older flow). */
const SHELL_WINDOWS: Readonly<Partial<Record<OfficialLoginPlatform, ShellWindow>>> = {
  xiaohongshu: { open: openXiaohongshuLogin, wait: waitXiaohongshuLogin, close: closeXiaohongshuLogin },
};

/** Closes a shell window; one already gone, or a shell that fails to close it, changes nothing here. */
async function closeQuietly(shell: ShellWindow): Promise<void> {
  try {
    await shell.close();
  } catch {
    return;
  }
}

/** How an attempt ended without a login, each with its own wording and next step. */
type Ending = "closed" | "expired" | "cancelled" | "busy" | "remote";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  /** `unconfirmed`: the platform did not accept the last candidate; the window is still open. */
  | { kind: "waiting"; unconfirmed: boolean }
  | { kind: "checking" }
  /** Stored; the page is being refreshed before the dialog closes. */
  | { kind: "saving" }
  | { kind: "ended"; ending: Ending }
  | { kind: "failed"; reason: HostBrowserUnavailableReason }
  | { kind: "error"; error: unknown };

function isReason(value: unknown): value is HostBrowserUnavailableReason {
  return HOST_BROWSER_UNAVAILABLE_REASONS.some((reason) => reason === value);
}

function hasCode(error: unknown, code: string): error is ApiError {
  return error instanceof ApiError && error.error.code === code;
}

/** Why opening the host browser was refused, as a phase of the dialog. */
function refusal(error: unknown): Phase {
  if (hasCode(error, "conflict.host_browser_unavailable")) {
    const reason = error.error.details?.["reason"];
    return { kind: "failed", reason: isReason(reason) ? reason : "launch_failed" };
  }
  if (hasCode(error, "conflict.host_browser_busy")) return { kind: "ended", ending: "busy" };
  if (hasCode(error, "forbidden.remote_client")) return { kind: "ended", ending: "remote" };
  return { kind: "error", error };
}

/**
 * How this page can open the platform's login page, if at all: the desktop shell's own window,
 * or a browser on the machine running the server when the list of login methods offers it.
 */
export function officialLoginVia(platform: OfficialLoginPlatform, desktop: boolean, hostLogin: readonly string[]): OfficialLoginVia | undefined {
  if (desktop) return SHELL_WINDOWS[platform] === undefined ? undefined : "desktop";
  return hostLogin.includes(platform) ? "host" : undefined;
}

export interface OfficialLoginOptions {
  /** `undefined` for a platform without an official-page login: nothing ever opens. */
  platform: OfficialLoginPlatform | undefined;
  /** How the window is opened here; nothing opens without one. */
  via: OfficialLoginVia | undefined;
  /** A login was stored: refresh what the page shows of it. The dialog closes once this settles. */
  onStored: () => Promise<void>;
  /** Runs right after the dialog closed on a stored login (focus has gone back by then). */
  onSettled: () => void;
  /** Offered as a way out when present: bilibili's QR login. */
  onUseQr: (() => void) | undefined;
  /** The way out that always exists: importing cookies by hand. */
  onUseCookies: () => void;
  /** A warning to read before logging in (the risk a logged-in visit carries for the account), shown above the attempt's state. */
  notice?: ReactNode;
}

/**
 * The official-page login: `start` opens the platform's login page in a separate window and a
 * dialog that waits for the login, says how it is going and closes once the login is stored.
 * Closing the dialog cancels: the host attempt is deleted (which closes its browser) and the
 * desktop window is closed; leaving the page does the same. Candidate cookies from the desktop
 * window go straight to the server and are kept nowhere else.
 */
export function useOfficialLogin(options: OfficialLoginOptions): { start: () => void; dialog: ReactNode } {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const { platform, via } = options;
  const path = `/api/platform-accounts/${platform ?? ""}/host-login`;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  /** The host attempt being polled; `undefined` stops polling. */
  const [polled, setPolled] = useState<string | undefined>(undefined);
  const [round, setRound] = useState(0);
  const [pollError, setPollError] = useState<unknown>(undefined);
  // Each start bumps the run; anything finishing for an older run is dropped.
  const run = useRef(0);
  /** A host attempt the server may still be running, so it must be cancelled when left. */
  const liveAttempt = useRef<string | undefined>(undefined);
  /** The desktop window that may still be open. */
  const liveWindow = useRef<ShellWindow | undefined>(undefined);
  const latest = useRef(options);
  latest.current = options;
  /** What to do once the dialog has closed and handed focus back to its opener. */
  const afterClose = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const next = afterClose.current;
    if (phase.kind !== "idle" || next === undefined) return;
    afterClose.current = undefined;
    // The dialog returns focus on a timer of its own, set as it unmounted: run after it.
    window.setTimeout(next, 0);
  }, [phase.kind]);

  /** Ends whatever is still running; failures are left to the server's own expiry. */
  const release = () => {
    const attempt = liveAttempt.current;
    liveAttempt.current = undefined;
    if (attempt !== undefined) {
      void client.delete(`${path}/${encodeURIComponent(attempt)}`, z.undefined()).catch(() => undefined);
    }
    const shell = liveWindow.current;
    liveWindow.current = undefined;
    if (shell !== undefined) void closeQuietly(shell);
  };
  const releaseOnUnmount = useRef(release);
  releaseOnUnmount.current = release;
  useEffect(
    () => () => {
      // Leaving the page ends the run too: a start still in flight then cancels the attempt it
      // gets back, and a candidate the window reports late is never handed over.
      run.current += 1;
      releaseOnUnmount.current();
    },
    [],
  );

  const cancel = () => {
    run.current += 1;
    release();
    setPolled(undefined);
    setPollError(undefined);
    setPhase({ kind: "idle" });
  };

  /** Stored: show it on the page first, then close the dialog. */
  const finish = async (id: number) => {
    setPhase({ kind: "saving" });
    try {
      await latest.current.onStored();
    } catch {
      // The login is stored either way; a failed refresh shows on the page itself.
    }
    if (run.current !== id) return;
    run.current += 1;
    afterClose.current = () => latest.current.onSettled();
    setPhase({ kind: "idle" });
  };

  const startHost = async (id: number) => {
    setPhase({ kind: "starting" });
    try {
      const created = await client.post(path, platformHostLoginAttemptDtoSchema);
      if (run.current !== id) {
        void client.delete(`${path}/${encodeURIComponent(created.attemptId)}`, z.undefined()).catch(() => undefined);
        return;
      }
      liveAttempt.current = created.attemptId;
      setPhase({ kind: "waiting", unconfirmed: false });
      setPolled(created.attemptId);
    } catch (error) {
      if (run.current !== id) return;
      const next = refusal(error);
      // Refused as remote, or the route is gone: the ways in offered here have changed.
      if ((next.kind === "ended" && next.ending === "remote") || (error instanceof ApiError && error.status === 404)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.platformAccounts });
      }
      setPhase(next);
    }
  };

  const startWindow = async (id: number, shellPlatform: OfficialLoginPlatform, shell: ShellWindow) => {
    setPhase({ kind: "waiting", unconfirmed: false });
    liveWindow.current = shell;
    try {
      let candidate = await shell.open();
      for (;;) {
        if (run.current !== id) return;
        if (candidate === null) {
          // The user closed the window before a login was confirmed.
          liveWindow.current = undefined;
          setPhase({ kind: "ended", ending: "closed" });
          return;
        }
        setPhase({ kind: "checking" });
        try {
          await client.put(`/api/platform-accounts/${shellPlatform}/cookies`, platformAccountDtoSchema, { body: { value: candidate.cookies, confirm: true } });
        } catch (error) {
          candidate = null;
          if (run.current !== id) return;
          if (!hasCode(error, "conflict.login_not_confirmed")) throw error;
          // Not logged in as far as the platform can tell: nothing was stored, keep waiting.
          setPhase({ kind: "waiting", unconfirmed: true });
          candidate = await shell.wait();
          continue;
        }
        candidate = null;
        if (run.current !== id) {
          // Closing the dialog does not withdraw a confirmation already sent: the server may
          // have stored that login, so the page reads it again.
          void latest.current.onStored();
          return;
        }
        liveWindow.current = undefined;
        await closeQuietly(shell);
        await finish(id);
        return;
      }
    } catch (error) {
      if (run.current !== id) return;
      release();
      setPhase({ kind: "error", error });
    }
  };

  const start = () => {
    if (platform === undefined || via === undefined) return;
    release();
    run.current += 1;
    const id = run.current;
    setPolled(undefined);
    setPollError(undefined);
    const shell = SHELL_WINDOWS[platform];
    if (via === "desktop") {
      if (shell !== undefined) void startWindow(id, platform, shell);
      return;
    }
    void startHost(id);
  };

  // Polls the host attempt until it ends; each answer schedules the next question.
  useEffect(() => {
    if (polled === undefined) return undefined;
    const id = run.current;
    let stopped = false;
    const settle = (status: PlatformHostLoginStatusDto) => {
      switch (status.status) {
        case "waiting":
          setPhase({ kind: "waiting", unconfirmed: false });
          return;
        case "checking":
          setPhase({ kind: "checking" });
          return;
        case "confirmed":
          // The server stored the login and closed its browser.
          liveAttempt.current = undefined;
          setPolled(undefined);
          void finish(id);
          return;
        case "failed":
          liveAttempt.current = undefined;
          setPolled(undefined);
          setPhase({ kind: "failed", reason: status.reason ?? "launch_failed" });
          return;
        default:
          liveAttempt.current = undefined;
          setPolled(undefined);
          setPhase({ kind: "ended", ending: status.status });
      }
    };
    const timer = window.setTimeout(() => {
      client
        .get(`${path}/${encodeURIComponent(polled)}`, platformHostLoginStatusDtoSchema)
        .then((status) => {
          if (stopped || run.current !== id) return;
          setPollError(undefined);
          settle(status);
        })
        .catch((error: unknown) => {
          if (stopped || run.current !== id) return;
          if (error instanceof ApiError && error.status === 404) {
            // Forgotten by the server (replaced elsewhere, or a restart): nothing is running any more.
            settle({ status: "cancelled" });
          } else {
            setPollError(error);
          }
        })
        .finally(() => {
          if (!stopped) setRound((value) => value + 1);
        });
    }, HOST_BROWSER_LOGIN_POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // `finish` and `path` follow the platform, which a row never changes.
  }, [client, polled, round]);

  const switchToQr =
    options.onUseQr === undefined
      ? undefined
      : () => {
          // After the dialog has closed and given focus back, so the next dialog returns it there too.
          afterClose.current = () => latest.current.onUseQr?.();
          cancel();
        };
  const switchToCookies = () => {
    afterClose.current = () => latest.current.onUseCookies();
    cancel();
  };
  const live = phase.kind === "starting" || phase.kind === "waiting" || phase.kind === "checking" || phase.kind === "saving";

  const dialog =
    platform === undefined ? null : (
    <Modal
      open={phase.kind !== "idle"}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      title={t(`settings.platformAccounts.methods.official.title.${platform}`)}
      titleIcon={<PlatformIcon platform={platform} size={20} />}
      description={
        <span className="flex items-center gap-1 pl-7 text-note" data-testid="official-login-site">
          <LockKeyhole size={12} aria-hidden="true" className="shrink-0" />
          <span className="sr-only">{t("settings.platformAccounts.officialLogin.siteLabel")}</span>
          <span>{OFFICIAL_SITE[platform]}</span>
        </span>
      }
      testId="official-login-dialog"
      footer={
        <>
          {switchToQr === undefined || phase.kind === "saving" ? null : (
            <TextAction className="mr-auto text-sm" onClick={switchToQr} data-testid="official-login-use-qr">
              {t("settings.platformAccounts.officialLogin.action.useQr")}
            </TextAction>
          )}
          <Button size="md" onClick={cancel} disabled={phase.kind === "saving"} data-testid="official-login-cancel">
            {t(live ? "common.action.cancel" : "common.action.close")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4" data-phase={phase.kind}>
        {options.notice}
        {live ? <p className="text-sm">{t(`settings.platformAccounts.officialLogin.${phase.kind === "starting" ? "opening" : "opened"}.${platform}`)}</p> : null}
        <PhaseCard
          phase={phase}
          platform={platform}
          pollError={pollError}
          qrFallback={switchToQr !== undefined}
          onRetry={() => {
            start();
          }}
          onUseCookies={switchToCookies}
        />
        <TrustLine />
      </div>
    </Modal>
    );
  return { start, dialog };
}

type Look = "progress" | "done" | "ended" | "problem";

const CARD_LOOK: Readonly<Record<Look, string>> = {
  progress: "border-line bg-panel",
  done: "border-ok/25 bg-ok-soft",
  ended: "border-line bg-panel",
  problem: "border-warn/25 bg-warn-soft",
};

/**
 * The state of the attempt: one live status line, kept as the same element through every
 * phase so each change is announced, with an icon of its own per kind of state (colour is
 * never the only signal), what it means and what can be done next.
 */
function PhaseCard(props: {
  phase: Phase;
  platform: OfficialLoginPlatform;
  pollError: unknown;
  qrFallback: boolean;
  onRetry: () => void;
  onUseCookies: () => void;
}) {
  const { t } = useTranslation();
  const { phase, platform } = props;
  let look: Look = "progress";
  let icon: ReactNode = <Spinner size={16} />;
  let status = "";
  let detail: ReactNode = null;
  let actions: ReactNode = null;
  const fallback = t(`settings.platformAccounts.officialLogin.hint.${props.qrFallback ? "fallbackQr" : "fallbackCookies"}`);
  const reopen = (label: "reopen" | "retry") => (
    <Button size="sm" onClick={props.onRetry} data-testid="official-login-retry">
      {label === "reopen" ? t(`settings.platformAccounts.officialLogin.action.reopen`) : t("common.action.retry")}
    </Button>
  );
  const cookies = (label: "useCookies" | "otherWays") => (
    <TextAction className="text-note" onClick={props.onUseCookies} data-testid="official-login-use-cookies">
      {t(`settings.platformAccounts.officialLogin.action.${label}`)}
    </TextAction>
  );
  switch (phase.kind) {
    case "idle":
    case "starting":
      status = t(`settings.platformAccounts.officialLogin.status.starting`);
      break;
    case "waiting":
      status = t(`settings.platformAccounts.officialLogin.status.waiting`);
      detail = (
        <>
          {phase.unconfirmed ? (
            <p className="flex items-start gap-1.5 text-note text-warn" data-testid="official-login-unconfirmed">
              <CircleAlert size={14} className="mt-[3px] shrink-0" aria-hidden="true" />
              <span>{t(`settings.platformAccounts.officialLogin.notConfirmed.${platform}`)}</span>
            </p>
          ) : null}
          <p className="text-note text-muted">{t(`settings.platformAccounts.officialLogin.note`)}</p>
        </>
      );
      break;
    case "checking":
      icon = <LoaderCircle size={16} className="animate-spin text-accent" aria-hidden="true" />;
      status = t(`settings.platformAccounts.officialLogin.status.checking.${platform}`);
      detail = <p className="text-note text-muted">{t(`settings.platformAccounts.officialLogin.note`)}</p>;
      break;
    case "saving":
      look = "done";
      icon = <CircleCheck size={16} className="text-ok" aria-hidden="true" />;
      status = t(`settings.platformAccounts.officialLogin.status.saving`);
      break;
    case "ended": {
      const problem = phase.ending === "busy" || phase.ending === "remote";
      look = problem ? "problem" : "ended";
      icon =
        phase.ending === "expired" ? (
          <TimerOff size={16} className="text-muted" aria-hidden="true" />
        ) : problem ? (
          <TriangleAlert size={16} className="text-warn" aria-hidden="true" />
        ) : (
          <CircleX size={16} className="text-muted" aria-hidden="true" />
        );
      status = t(`settings.platformAccounts.officialLogin.ended.${phase.ending}`);
      const hint = phase.ending === "remote" ? fallback : t(`settings.platformAccounts.officialLogin.hint.${phase.ending}`);
      detail = <p className="text-note text-muted">{hint}</p>;
      actions =
        phase.ending === "remote" ? (
          cookies("useCookies")
        ) : phase.ending === "busy" ? (
          <>
            {reopen("retry")}
            {cookies("otherWays")}
          </>
        ) : (
          <>
            {reopen("reopen")}
            {cookies("otherWays")}
          </>
        );
      break;
    }
    case "failed":
      look = "problem";
      icon = <TriangleAlert size={16} className="text-warn" aria-hidden="true" />;
      status = t(`settings.platformAccounts.officialLogin.failed.${phase.reason}`);
      detail = <p className="text-note text-muted">{fallback}</p>;
      actions = (
        <>
          {phase.reason === "launch_failed" ? reopen("retry") : null}
          {cookies("useCookies")}
        </>
      );
      break;
    case "error":
      look = "problem";
      icon = <TriangleAlert size={16} className="text-warn" aria-hidden="true" />;
      status = t(`settings.platformAccounts.officialLogin.ended.error`);
      detail = <RequestError error={phase.error} />;
      actions = (
        <>
          {reopen("retry")}
          {cookies("otherWays")}
        </>
      );
      break;
  }
  return (
    <div className={`rounded-md border px-3.5 py-3 ${CARD_LOOK[look]}`} data-testid="official-login-status" data-look={look}>
      <p className="flex items-center gap-2 text-sm font-medium" role="status" aria-atomic="true">
        <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
        <span>{status}</span>
      </p>
      {detail === null && actions === null && props.pollError === undefined ? null : (
        <div className="mt-1.5 flex flex-col gap-1.5 pl-6">
          {detail}
          <RequestError error={props.pollError} />
          {actions === null ? null : <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2">{actions}</div>}
        </div>
      )}
    </div>
  );
}
