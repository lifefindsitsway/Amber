import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, ShieldCheck, Smartphone } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { QR_POLL_INTERVAL_MS } from "../../../shared/defaults.ts";
import { platformQrAttemptDtoSchema, platformQrStatusDtoSchema, type PlatformQrAttemptDto } from "../../../shared/dto/platform-account.ts";
import type { PlatformQrStatus } from "../../../shared/enums.ts";
import { ApiError } from "../../api/client.ts";
import { useApi } from "../../api/context.tsx";
import { queryKeys } from "../../api/queries.ts";
import { Button } from "../../ui/button.tsx";
import { Loading, Spinner } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { PlatformIcon } from "../../ui/platform-icons/platform-icon.tsx";
import { RequestError } from "./settings-ui.tsx";

const QR_PATH = "/api/platform-accounts/bilibili/qr";

/**
 * The server-mode bilibili QR login: `start` asks the server for a code and opens a dialog that
 * polls it until the login is confirmed or the code lapses. The attempt starts from a click (the
 * caller's handler), never from a mount effect, so a remount never creates a second one. Render
 * `dialog` once, wherever the buttons that call `start` live.
 */
export function useQrLogin(onConfirmed: () => void): { start: () => void; dialog: ReactNode } {
  const { t } = useTranslation();
  const client = useApi();
  const [open, setOpen] = useState(false);
  const attempt = useMutation({ mutationFn: () => client.post(QR_PATH, platformQrAttemptDtoSchema) });
  const begin = () => {
    attempt.reset();
    attempt.mutate();
  };
  const dialog = (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title={t("settings.platformAccounts.qr.title")}
      titleIcon={<PlatformIcon platform="bilibili" size={20} />}
      testId="qr-login-dialog"
      footer={
        <Button size="md" onClick={() => setOpen(false)}>
          {t("common.action.cancel")}
        </Button>
      }
    >
      {attempt.data === undefined ? (
        attempt.isError ? <RequestError error={attempt.error} /> : <Loading />
      ) : (
        <QrAttempt
          key={attempt.data.attemptId}
          attempt={attempt.data}
          refreshing={attempt.isPending}
          onRefresh={begin}
          onConfirmed={() => {
            setOpen(false);
            onConfirmed();
          }}
        />
      )}
    </Modal>
  );
  return {
    start: () => {
      setOpen(true);
      begin();
    },
    dialog,
  };
}

const STATUS_TONE: Readonly<Record<PlatformQrStatus, string>> = {
  pending: "text-muted",
  scanned: "text-accent",
  expired: "text-danger",
  confirmed: "text-ok",
};

/** One attempt: its code and its status, polled while the dialog shows it. */
function QrAttempt(props: { attempt: PlatformQrAttemptDto; refreshing: boolean; onRefresh: () => void; onConfirmed: () => void }) {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const { attempt, onConfirmed } = props;
  const image = useQrImage(attempt.qrUrl);
  const [status, setStatus] = useState<PlatformQrStatus>("pending");
  const [pollError, setPollError] = useState<unknown>(undefined);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (status === "confirmed" || status === "expired") {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (Date.now() >= attempt.expiresAt) {
        setStatus("expired");
        return;
      }
      client
        .get(`${QR_PATH}/${encodeURIComponent(attempt.attemptId)}`, platformQrStatusDtoSchema)
        .then((next) => {
          if (cancelled) return;
          setPollError(undefined);
          setStatus(next.status);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          // The server forgets an attempt that was replaced or outlived a restart.
          if (error instanceof ApiError && error.status === 404) {
            setStatus("expired");
          } else {
            setPollError(error);
          }
        })
        .finally(() => {
          if (!cancelled) setRound((value) => value + 1);
        });
    }, QR_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, attempt, status, round]);

  // Once per attempt, however often the parent re-renders before the dialog closes.
  const reported = useRef(false);
  useEffect(() => {
    if (status === "confirmed" && !reported.current) {
      reported.current = true;
      void queryClient.invalidateQueries({ queryKey: queryKeys.platformAccounts });
      onConfirmed();
    }
  }, [status, queryClient, onConfirmed]);

  const expired = status === "expired";
  // The state is said in words and marked by its own icon, so colour is never the only signal.
  const icon = status === "scanned" ? <Smartphone size={14} aria-hidden="true" /> : expired ? <CircleAlert size={14} aria-hidden="true" /> : status === "pending" ? <Spinner size={14} /> : <CircleCheck size={14} aria-hidden="true" />;
  return (
    <div className="flex flex-col items-center gap-3 pt-1">
      <div className={`relative rounded-md border border-line bg-white p-2 ${expired ? "opacity-30" : ""}`}>
        {image === undefined ? (
          <div className="size-48" />
        ) : (
          <img src={image} alt={t("settings.platformAccounts.qr.image")} className="size-48" data-testid="qr-image" />
        )}
      </div>
      <p className="text-center text-sm" data-testid="qr-instruction">
        {t("settings.platformAccounts.qr.instruction")}
      </p>
      <p className={`inline-flex min-h-5 items-center gap-1.5 text-note font-medium ${STATUS_TONE[status]}`} role="status" data-state={status}>
        {icon}
        <span>{t(`settings.platformAccounts.qr.${status}`)}</span>
      </p>
      {expired ? (
        <Button size="sm" variant="primary" loading={props.refreshing} onClick={props.onRefresh}>
          {t("settings.platformAccounts.qr.refresh")}
        </Button>
      ) : null}
      <RequestError error={pollError} />
      <TrustLine className="mt-1 justify-center text-center" />
    </div>
  );
}

/** What Amber does and does not get from a login made on the platform's own page or app. */
export function TrustLine(props: { className?: string }) {
  const { t } = useTranslation();
  return (
    <p className={`flex items-start gap-1.5 text-note text-muted ${props.className ?? ""}`} data-testid="login-trust">
      <ShieldCheck size={14} className="mt-[3px] shrink-0" aria-hidden="true" />
      <span>{t("settings.platformAccounts.trust")}</span>
    </p>
  );
}

/** The code as a data URL, drawn locally; the login URL it encodes never leaves the page. */
function useQrImage(text: string): string | undefined {
  const [image, setImage] = useState<string | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    // SVG needs no canvas, so the same code path runs in every WebView and in tests.
    QRCode.toString(text, { type: "svg", errorCorrectionLevel: "M", margin: 1 })
      .then((svg) => {
        if (!cancelled) setImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      })
      .catch(() => {
        if (!cancelled) setImage(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [text]);
  return image;
}
