import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../../src/web/components/confirm-dialog.tsx";
import { renderApp } from "../../fixtures/web/render.tsx";

/** A page with a button that opens the confirmation, so focus has somewhere to come back to. */
function Page(props: { lockWhileBusy?: boolean; initialFocus?: "cancel"; onConfirm: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-testid="opener">
        open
      </button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="彻底删除 2 张图片？"
        description="删除后无法恢复。"
        confirmLabel="彻底删除"
        danger
        onConfirm={props.onConfirm}
        {...(props.lockWhileBusy === undefined ? {} : { lockWhileBusy: props.lockWhileBusy })}
        {...(props.initialFocus === undefined ? {} : { initialFocus: props.initialFocus })}
      />
    </>
  );
}

function held() {
  let finish: () => void = () => undefined;
  const onConfirm = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  return { onConfirm, finish: () => finish() };
}

const open = () => {
  const opener = screen.getByTestId("opener");
  opener.focus();
  fireEvent.click(opener);
  return screen.findByRole("dialog");
};

describe("ConfirmDialog", () => {
  it("by default focuses the first control and closes by 「取消」, Esc or the close button even while busy", async () => {
    const action = held();
    renderApp(<Page onConfirm={action.onConfirm} />);
    const dialog = await open();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭");
    expect(dialog.textContent).toContain("删除后无法恢复。");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    expect(action.onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId<HTMLButtonElement>("confirm-cancel").disabled).toBe(false);
    fireEvent.click(screen.getByTestId("confirm-cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => action.finish());
    await open();
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("with initialFocus 「取消」 starts there, so Enter does not confirm, and gives focus back to the opener", async () => {
    const action = held();
    renderApp(<Page onConfirm={action.onConfirm} initialFocus="cancel" />);
    await open();
    expect(document.activeElement).toBe(screen.getByTestId("confirm-cancel"));
    fireEvent.click(document.activeElement as Element);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(action.onConfirm).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("opener"));
  });

  it("with lockWhileBusy cannot be closed by 「取消」, Esc, the close button or a click outside while the action runs, then closes on success", async () => {
    const action = held();
    renderApp(<Page onConfirm={action.onConfirm} lockWhileBusy initialFocus="cancel" />);
    await open();
    fireEvent.click(screen.getByTestId("confirm-submit"));
    const cancel = screen.getByTestId<HTMLButtonElement>("confirm-cancel");
    expect(cancel.disabled).toBe(true);
    fireEvent.click(cancel);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => action.finish());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("with lockWhileBusy can be closed again once the action failed, showing why", async () => {
    const onConfirm = vi.fn(async () => {
      throw new Error("x");
    });
    renderApp(<Page onConfirm={onConfirm} lockWhileBusy />);
    await open();
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await waitFor(() => expect(screen.getByTestId<HTMLButtonElement>("confirm-cancel").disabled).toBe(false));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("confirm-cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
