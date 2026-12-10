import { ArrowLeftRight, CircleAlert, CircleQuestionMark, Globe, TriangleAlert } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NETWORK_PROXY_REASONS, NetworkStatusDto } from "../../shared/dto/network.ts";
import { useNetworkStatus } from "../api/network-status.ts";
import { FOCUS_RING } from "../ui/button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const MINUTE_MS = 60_000;
/** The sidebar footer's padding (8 px) plus a tooltip's usual 6 px gap. */
const SIDEBAR_CLEARANCE_PX = 14;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * `plain` is a configuration that looks right, never "connected": no state is drawn in the
 * success colour, because a sane configuration says nothing about whether the proxy answers now.
 * `unknown` is a status that could not be read at all.
 */
type Tone = "plain" | "warn" | "danger" | "unknown";

/** Why the Windows system proxy is not used, in the desktop client's words. */
const SYSTEM_REASON_KEYS = {
  pac: "network.status.pac",
  socks: "network.status.socks",
  scheme: "network.status.scheme",
  unparsable: "network.status.unparsable",
  read_failed: "network.status.readFailed",
} as const satisfies Record<(typeof NETWORK_PROXY_REASONS)[number], string>;

/** The words for the proxy: the desktop client follows the Windows system proxy (代理); a server reaches out through the one its environment names (网关). */
function termOf(status: NetworkStatusDto): "proxy" | "gateway" {
  return status.source === "system" ? "proxy" : "gateway";
}

function useAgo(): (at: number, now: number) => string {
  const { t } = useTranslation();
  return (at, now) => {
    const elapsed = Math.max(0, now - at);
    if (elapsed < MINUTE_MS) return t("network.ago.justNow");
    if (elapsed < HOUR_MS) return t("network.ago.minutes", { n: Math.floor(elapsed / MINUTE_MS) });
    if (elapsed < DAY_MS) return t("network.ago.hours", { n: Math.floor(elapsed / HOUR_MS) });
    return t("network.ago.days", { n: Math.floor(elapsed / DAY_MS) });
  };
}

interface Line {
  /** The few words the sidebar shows; announced when they change. */
  compact: string;
  /** The full sentence, given as the accessible name. */
  sentence: string;
  tone: Tone;
  /** For the mark of a plain line: whether requests go out through a proxy or straight. */
  route?: "proxy" | "direct";
}

/**
 * The line's words and tone. It states the configuration, never "going through the proxy right
 * now": whether the proxy answers is only known from real requests, so the line turns to an error
 * only after the last one through the proxy failed, until one succeeds or the configuration
 * changes (the server then drops that outcome). That failure outranks everything else. The proxy
 * is named with its address whenever the status carries one.
 */
function useDescribe(): (status: NetworkStatusDto, now: number) => Line {
  const { t } = useTranslation();
  const ago = useAgo();
  // Same address for both protocols is written once; one protocol only says which. Without an
  // address (a server shows it to its administrators only) the gateway is only said to be configured.
  const manual = (status: NetworkStatusDto): { compact: string; sentence: string } => {
    const term = termOf(status);
    const sentenceKey = term === "proxy" ? "systemManual" : "serverManual";
    const http = status.proxy?.http;
    const https = status.proxy?.https;
    if (http !== undefined && https !== undefined) {
      if (http === https) return { compact: t(`network.sidebar.${term}`, { proxy: http }), sentence: t(`network.status.${sentenceKey}`, { proxy: http }) };
      return { compact: t(`network.sidebar.${term}Pair`), sentence: t(`network.status.${sentenceKey}`, { proxy: t("network.status.proxyPair", { http, https }) }) };
    }
    if (http !== undefined) return { compact: t(`network.sidebar.${term}HttpOnly`, { proxy: http }), sentence: t(`network.status.${sentenceKey}HttpOnly`, { proxy: http }) };
    if (https !== undefined) return { compact: t(`network.sidebar.${term}HttpsOnly`, { proxy: https }), sentence: t(`network.status.${sentenceKey}HttpsOnly`, { proxy: https }) };
    return { compact: t("network.sidebar.gatewayConfigured"), sentence: t("network.status.serverConfigured") };
  };
  return (status, now) => {
    const system = status.source === "system";
    const term = termOf(status);
    const outcome = status.lastProxyOutcome;
    if (outcome !== undefined && !outcome.ok) {
      const time = ago(outcome.at, now);
      return {
        compact: t(`network.sidebar.${term}Failed`),
        sentence: system ? t("network.status.lastFailedSystem", { time }) : t("network.status.lastFailedServer", { time }),
        tone: "danger",
      };
    }
    switch (status.state) {
      case "off":
        return { compact: t("network.sidebar.direct"), sentence: system ? t("network.status.systemOff") : t("network.status.serverDirect"), tone: "plain", route: "direct" };
      case "unsupported": {
        // Only a PAC script, only SOCKS, a non-http address, or settings that cannot be read as any of them;
        // a server's environment can only name a non-http address or one that cannot be read.
        const reason = status.reason ?? "unparsable";
        const sentence = system ? t(SYSTEM_REASON_KEYS[reason]) : t(reason === "scheme" ? "network.status.serverScheme" : "network.status.serverUnparsable");
        return { compact: t(`network.sidebar.${term}Unsupported`), sentence, tone: "warn" };
      }
      case "error": {
        const compact = t(`network.sidebar.${term}ReadFailed`);
        return { compact, sentence: system ? t("network.status.readFailed") : compact, tone: "warn" };
      }
      case "manual": {
        const line = manual(status);
        const sentence = status.pacIgnored === true ? t("network.status.withNote", { line: line.sentence, note: t("network.status.pacIgnored") }) : line.sentence;
        return { compact: line.compact, sentence, tone: "plain", route: "proxy" };
      }
    }
  };
}

const TONE_CLASS: Readonly<Record<Tone, string>> = { plain: "text-muted", warn: "text-warn", danger: "text-danger", unknown: "text-muted" };

/** The mark before the words; it alone stands for the line in the collapsed column. */
function Mark(props: { tone: Tone; route: "proxy" | "direct" | undefined }) {
  // Every mark takes the same 16 px box as the icons of the entries above it, so they line up.
  const box = "flex size-4 shrink-0 items-center justify-center";
  if (props.tone === "plain") {
    const Route = props.route === "direct" ? Globe : ArrowLeftRight;
    return (
      <span className={box} aria-hidden="true" data-mark={props.route ?? "proxy"}>
        <Route size={14} />
      </span>
    );
  }
  const Icon = props.tone === "danger" ? CircleAlert : props.tone === "warn" ? TriangleAlert : CircleQuestionMark;
  return (
    <span className={box} aria-hidden="true" data-mark={props.tone}>
      <Icon size={14} />
    </span>
  );
}

interface CardRow {
  label: string;
  value: string;
  tone?: "danger";
}

/**
 * What the tooltip shows: the problem first, if there is one, in its own colour, then the facts as
 * label and value rows, so nothing the sidebar line already says is merely repeated as a sentence.
 */
interface Card {
  message?: { text: string; tone: "warn" | "danger" | "unknown" };
  rows: CardRow[];
  footnote?: string;
}

function useCard(): (status: NetworkStatusDto | undefined, line: Line, now: number, stale: boolean) => Card {
  const { t } = useTranslation();
  const ago = useAgo();
  return (status, line, now, stale) => {
    const rows: CardRow[] = [];
    const card: Card = { rows };
    if (line.tone !== "plain") card.message = { text: line.sentence, tone: line.tone };
    if (status !== undefined) {
      const system = status.source === "system";
      const http = status.proxy?.http;
      const https = status.proxy?.https;
      if (status.state === "manual") {
        const named = http !== undefined || https !== undefined;
        rows.push({ label: t("network.card.exit"), value: system ? t("network.card.systemProxy") : named ? t("network.card.gateway") : t("network.card.gatewayConfigured") });
        if (http !== undefined && https !== undefined && http !== https) {
          rows.push({ label: "HTTP", value: http }, { label: "HTTPS", value: https });
        } else if (http !== undefined || https !== undefined) {
          const address = (http ?? https) as string;
          const only = https === undefined ? "network.card.onlyHttp" : http === undefined ? "network.card.onlyHttps" : undefined;
          rows.push({ label: t("network.card.address"), value: only === undefined ? address : t("network.card.withScope", { address, scope: t(only) }) });
        }
        if (status.pacIgnored === true) rows.push({ label: t("network.card.note"), value: t("network.status.pacIgnored") });
      } else if (status.state === "off") {
        rows.push({ label: t("network.card.exit"), value: t("network.sidebar.direct") });
        if (system) rows.push({ label: t("network.card.note"), value: t("network.card.systemOff") });
      }
      const outcome = status.lastProxyOutcome;
      // A failure is already the message; a success is the one thing the line itself never says.
      if (outcome?.ok === true) rows.push({ label: t("network.card.recent"), value: t("network.card.recentOk", { time: ago(outcome.at, now) }) });
    }
    if (stale) card.footnote = t("network.sidebar.stale");
    return card;
  };
}

const MESSAGE_CLASS: Readonly<Record<"warn" | "danger" | "unknown", string>> = { warn: "text-warn", danger: "text-danger", unknown: "text-ink" };

/**
 * The tooltip's content: a small card titled 网络, its problem (if any) above label and value
 * rows. It is as wide as its rows need, with each value right after its label; a long message
 * or address wraps within the cap instead of widening the card.
 */
function NetworkCard(props: { card: Card }) {
  const { t } = useTranslation();
  const { card } = props;
  return (
    <span className="flex w-max min-w-32 max-w-60 flex-col gap-1" data-testid="sidebar-network-card">
      <span className="font-medium">{t("network.card.title")}</span>
      {card.message === undefined ? null : <span className={`leading-snug ${MESSAGE_CLASS[card.message.tone]}`}>{card.message.text}</span>}
      {card.rows.length === 0 ? null : (
        <span className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 border-t border-line pt-1">
          {card.rows.map((row) => (
            <Fragment key={row.label}>
              <span className="text-muted">{row.label}</span>
              <span className={`break-all tabular-nums ${row.tone === "danger" ? "text-danger" : ""}`}>{row.value}</span>
            </Fragment>
          ))}
        </span>
      )}
      {card.footnote === undefined ? null : <span className="text-muted">{card.footnote}</span>}
    </span>
  );
}

/**
 * The words to announce: they change only when the compact text does, and the first reading is
 * not announced at all (the app just opened; nothing changed). Relative times live in the tooltip
 * and the name only, so they never set off an announcement as they tick.
 */
function useAnnouncement(compact: string | undefined): string {
  const [said, setSaid] = useState("");
  const last = useRef(compact);
  useEffect(() => {
    if (compact === undefined || compact === last.current) return;
    if (last.current !== undefined) setSaid(compact);
    last.current = compact;
  }, [compact]);
  return said;
}

/**
 * A quiet line under the sidebar's account card saying how Amber reaches the network, on every
 * page. It sits beside the card's button, not in it, so clicking it opens no menu. It is focusable
 * so the full sentence (tooltip and name) can be read by keyboard when the words are cut off or
 * the column is collapsed to the mark. Until the first reading arrives the row keeps its height
 * and shows nothing; a failed re-read keeps the last words and says they are not current.
 */
export function SidebarNetwork(props: { collapsed: boolean }) {
  const { t } = useTranslation();
  const status = useNetworkStatus({ poll: true });
  const describe = useDescribe();
  const cardOf = useCard();
  const ago = useAgo();
  // Reading the refresh time re-renders the line at every refresh, so "2 minutes ago" keeps
  // counting while the page is open.
  const now = Math.max(Date.now(), status.dataUpdatedAt, status.errorUpdatedAt);
  let line: Line | undefined;
  const details: string[] = [];
  if (status.data !== undefined) {
    line = describe(status.data, now);
    const outcome = status.data.lastProxyOutcome;
    // A failure already names its time in the sentence; only a success needs its own line.
    if (outcome?.ok === true) details.push(t(`network.sidebar.${termOf(status.data)}LastOk`, { time: ago(outcome.at, now) }));
    if (status.isError) details.push(t("network.sidebar.stale"));
  } else if (status.isError) {
    line = { compact: t("network.sidebar.unknown"), sentence: t("network.sidebar.unknown"), tone: "unknown" };
  }
  const announcement = useAnnouncement(line?.compact);
  const sentences = line === undefined ? [] : [line.sentence, ...details];
  const card = line === undefined ? undefined : cardOf(status.data, line, now, status.data !== undefined && status.isError);
  return (
    <div data-testid="sidebar-network" className={`flex h-6 min-w-0 items-center ${props.collapsed ? "justify-center" : ""}`}>
      {line === undefined ? null : (
        <Tooltip
          // To the right of the sidebar, beside the line, so it never covers the entries above it.
          side="right"
          align={props.collapsed ? "center" : "end"}
          // The sidebar's own padding plus the usual gap, so the card starts outside the sidebar.
          sideOffset={SIDEBAR_CLEARANCE_PX}
          content={<NetworkCard card={card as Card} />}
        >
          {/* An image of the status, named by its full sentence: the visible words are a shorthand of it. */}
          <span
            role="img"
            tabIndex={0}
            aria-label={sentences.join(t("network.sidebar.labelSeparator"))}
            data-testid="sidebar-network-status"
            data-tone={line.tone}
            data-stale={status.data !== undefined && status.isError}
            className={`flex h-6 min-w-0 items-center gap-2 rounded text-xs ${props.collapsed ? "w-full justify-center" : "w-full px-2"} ${TONE_CLASS[line.tone]} ${FOCUS_RING}`}
          >
            <Mark tone={line.tone} route={line.route} />
            {props.collapsed ? null : <span className="truncate">{line.compact}</span>}
          </span>
        </Tooltip>
      )}
      <span role="status" className="sr-only" data-testid="sidebar-network-live">
        {announcement}
      </span>
    </div>
  );
}
