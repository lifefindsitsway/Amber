import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button, FOCUS_RING } from "../ui/button.tsx";
import { NOTE_TEXT_CLASS } from "../ui/notice.tsx";

/** 「在原平台打开」: a link styled as a small secondary button. */
export const OPEN_ORIGINAL_CLASS = `inline-flex h-7 items-center rounded-md border border-line bg-surface px-2 text-xs font-medium transition duration-150 motion-reduce:transition-none hover:bg-sunken ${FOCUS_RING}`;

/**
 * Stands where a player that could not play would be: says so and offers caching (where this
 * run can cache), trying again (`onRetry`, an online stream) and the original page. `primary`
 * marks the one action most likely to help; `note` explains a known cause. `style` lets a
 * caller keep the frame height of the player it replaces.
 */
export function FailedPlayer(props: {
  originalUrl?: string | undefined;
  onCache?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  primary?: "retry" | "cache" | undefined;
  note?: string | undefined;
  style?: CSSProperties | undefined;
  testId?: string | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-md bg-sunken p-4 text-center text-sm"
      style={props.style}
      data-testid={props.testId ?? "player-failed"}
    >
      <p>{t("contentView.player.failed")}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {props.onRetry === undefined ? null : (
          <Button size="sm" variant={props.primary === "retry" ? "primary" : "secondary"} onClick={props.onRetry} data-testid="player-stream-retry">
            {t("common.action.retry")}
          </Button>
        )}
        {props.onCache === undefined ? (
          <Button size="sm" disabled title={t("contentView.player.clientOnly")}>
            {t("contentView.player.cacheToPlay")}
          </Button>
        ) : (
          <Button size="sm" variant={props.primary === "cache" ? "primary" : "secondary"} onClick={props.onCache} data-testid="player-cache">
            {t("contentView.player.cacheToPlay")}
          </Button>
        )}
        {props.originalUrl === undefined ? null : (
          <a className={OPEN_ORIGINAL_CLASS} href={props.originalUrl} target="_blank" rel="noopener noreferrer" data-testid="player-open-original">
            {t("contentView.player.openOriginal")}
          </a>
        )}
      </div>
      {props.note === undefined ? null : (
        <p className={`max-w-prose ${NOTE_TEXT_CLASS}`} data-testid="player-failed-note">
          {props.note}
        </p>
      )}
    </div>
  );
}
