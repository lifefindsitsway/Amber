import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AppError } from "../../shared/errors.ts";
import { ApiError } from "../api/client.ts";
import { ErrorView } from "./error-view.tsx";
import { Button } from "../ui/button.tsx";
import { Modal } from "../ui/modal.tsx";

/**
 * Explicit confirmation before a destructive or paid action. The action's failure stays
 * in the dialog as an AppError so the user sees why nothing happened. `danger` gives the confirm
 * button the filled destructive look, reserved for this final step. `lockWhileBusy` keeps the
 * dialog open while the action runs (「取消」, Esc and a click outside do nothing), for an action
 * that cannot be called back once sent; `initialFocus: "cancel"` puts focus on 「取消」 at first,
 * so a stray Enter does not confirm an irreversible step. By default either button closes the
 * dialog at any time and focus goes to the first control.
 */
export function ConfirmDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown>;
  renderError?: (error: AppError) => ReactNode;
  lockWhileBusy?: boolean;
  initialFocus?: "cancel";
  testId?: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | undefined>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const locked = busy && props.lockWhileBusy === true;
  const close = (open: boolean): void => {
    if (!open && locked) return;
    if (!open) {
      setError(undefined);
    }
    props.onOpenChange(open);
  };
  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await props.onConfirm();
      props.onOpenChange(false);
    } catch (caught) {
      setError(appErrorOf(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={props.open}
      onOpenChange={close}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      {...(props.initialFocus === "cancel" ? { initialFocus: cancelButton } : {})}
      {...(props.testId === undefined ? {} : { testId: props.testId })}
      footer={
        <>
          <Button ref={cancelButton} disabled={locked} onClick={() => close(false)} data-testid="confirm-cancel">
            {t("common.action.cancel")}
          </Button>
          <Button variant={props.danger === true ? "danger-solid" : "primary"} loading={busy} onClick={() => void confirm()} data-testid="confirm-submit">
            {props.confirmLabel ?? t("common.action.confirm")}
          </Button>
        </>
      }
    >
      {error === undefined ? null : props.renderError?.(error) ?? <ErrorView error={error} />}
    </Modal>
  );
}

/** The AppError behind a failed call; anything else becomes a generic internal error. */
export function appErrorOf(error: unknown): AppError {
  if (error instanceof ApiError) {
    return error.error;
  }
  return { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" };
}
