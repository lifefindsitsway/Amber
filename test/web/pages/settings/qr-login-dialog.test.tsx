import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QR_POLL_INTERVAL_MS } from "../../../../src/shared/defaults.ts";
import { usePlatformAccounts } from "../../../../src/web/api/queries.ts";
import { useQrLogin } from "../../../../src/web/pages/settings/qr-login-dialog.tsx";
import { mockApi, renderApp } from "../../../fixtures/web/render.tsx";

const QR_URL = "https://example.test/qr?token=<placeholder>";
const TRUST = "Amber 不会看到你的账号密码，只保存登录后的凭证，可以随时移除。";
const LIST = { body: { accounts: [], methods: { hostLogin: [], browserCookies: [], qrLogin: ["bilibili"] } } };

/** A button that starts the QR login, plus the page's account list so a refresh can be seen. */
function Harness(props: { onConfirmed: () => void }) {
  const qr = useQrLogin(props.onConfirmed);
  usePlatformAccounts();
  return (
    <>
      <button type="button" onClick={qr.start} data-testid="start">
        start
      </button>
      {qr.dialog}
    </>
  );
}

/** Advances the faked clock and lets React and the mocked fetch settle. */
async function tick(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

function open(onConfirmed: () => void = () => undefined) {
  renderApp(<Harness onConfirmed={onConfirmed} />, { mode: "server" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fireEvent.click(screen.getByTestId("start"));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("QR login dialog", () => {
  it("names its source with the bilibili mark, says how to confirm and what Amber keeps", async () => {
    mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/bilibili/qr": { body: { attemptId: "a1", qrUrl: QR_URL, expiresAt: Date.now() + 180_000 } },
    });
    open();
    await tick(0);
    const dialog = screen.getByRole("dialog", { name: "Bilibili 官方登录二维码" });
    const mark = dialog.querySelector("h2 svg[data-platform-icon]");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    await tick(0);
    // The code keeps its size and its white ground in every theme.
    const image = within(dialog).getByTestId("qr-image");
    expect(image.className).toContain("size-48");
    expect(image.parentElement?.className).toContain("bg-white");
    expect(within(dialog).getByTestId("qr-instruction").textContent).toBe("打开哔哩哔哩 App 扫码，在手机上确认登录");
    // Under the code: how to confirm, the state, then what Amber keeps.
    const status = within(dialog).getByRole("status");
    expect(image.compareDocumentPosition(within(dialog).getByTestId("qr-instruction")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(dialog).getByTestId("login-trust").textContent).toBe(TRUST);
    expect(within(dialog).getByTestId("login-trust").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(status.textContent).toBe("等待扫码…");
    expect(dialog.textContent).not.toMatch(/绝对安全|官方合作/u);
  });

  it("shows the code, follows the scan and closes once confirmed", async () => {
    const statuses = ["pending", "scanned", "confirmed"];
    const onConfirmed = vi.fn();
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/bilibili/qr": { body: { attemptId: "a1", qrUrl: QR_URL, expiresAt: Date.now() + 180_000 } },
      "GET /api/platform-accounts/bilibili/qr/a1": () => ({ body: { status: statuses.shift() ?? "confirmed" } }),
    });
    open(onConfirmed);
    await tick(0);
    const dialog = screen.getByRole("dialog", { name: "Bilibili 官方登录二维码" });
    await tick(0);
    expect(within(dialog).getByTestId("qr-image").getAttribute("src")).toMatch(/^data:image\/svg\+xml/u);
    expect(within(dialog).getByRole("status").textContent).toBe("等待扫码…");
    // Nothing is polled before the first interval has passed.
    expect(calls.filter((call) => call.path.endsWith("/qr/a1"))).toHaveLength(0);

    await tick(QR_POLL_INTERVAL_MS);
    expect(within(dialog).getByRole("status").textContent).toBe("等待扫码…");
    await tick(QR_POLL_INTERVAL_MS);
    expect(within(dialog).getByRole("status").textContent).toBe("已扫码，请在手机上确认");
    expect(within(dialog).getByRole("status").getAttribute("data-state")).toBe("scanned");
    const listsBefore = calls.filter((call) => call.path === "/api/platform-accounts").length;
    await tick(QR_POLL_INTERVAL_MS);
    expect(screen.queryByRole("dialog")).toBeNull();
    await tick(0);
    expect(calls.filter((call) => call.path === "/api/platform-accounts").length).toBeGreaterThan(listsBefore);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it("offers a new code once the old one lapses and stops polling when closed", async () => {
    let attempts = 0;
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/bilibili/qr": () => {
        attempts += 1;
        return { body: { attemptId: `a${attempts}`, qrUrl: QR_URL, expiresAt: Date.now() + 180_000 } };
      },
      "GET /api/platform-accounts/bilibili/qr/a1": { body: { status: "expired" } },
      "GET /api/platform-accounts/bilibili/qr/a2": { body: { status: "pending" } },
    });
    open();
    await tick(0);
    await tick(QR_POLL_INTERVAL_MS);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("status").textContent).toBe("二维码已过期");
    expect(within(dialog).getByRole("status").getAttribute("data-state")).toBe("expired");
    // An expired code is not polled again.
    await tick(QR_POLL_INTERVAL_MS * 3);
    expect(calls.filter((call) => call.path.endsWith("/qr/a1"))).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "刷新二维码" }));
    await tick(0);
    await tick(QR_POLL_INTERVAL_MS);
    expect(calls.filter((call) => call.path.endsWith("/qr/a2"))).toHaveLength(1);
    expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toBe("等待扫码…");

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    await tick(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    await tick(QR_POLL_INTERVAL_MS * 5);
    expect(calls.filter((call) => call.path.endsWith("/qr/a2"))).toHaveLength(1);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  it("starts a fresh code each time it is opened, replacing the last one", async () => {
    let attempts = 0;
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/bilibili/qr": () => {
        attempts += 1;
        return { body: { attemptId: `a${attempts}`, qrUrl: `${QR_URL}${attempts}`, expiresAt: Date.now() + 180_000 } };
      },
      "GET /api/platform-accounts/bilibili/qr/a2": { body: { status: "pending" } },
    });
    open();
    await tick(0);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
    await tick(0);
    fireEvent.click(screen.getByTestId("start"));
    await tick(0);
    await tick(QR_POLL_INTERVAL_MS);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
    expect(calls.filter((call) => call.path.includes("/qr/a1"))).toHaveLength(0);
    expect(calls.filter((call) => call.path.endsWith("/qr/a2"))).toHaveLength(1);
  });

  it("treats a code past its expiry time as expired without asking the server", async () => {
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/bilibili/qr": { body: { attemptId: "a1", qrUrl: QR_URL, expiresAt: Date.now() - 1 } },
    });
    open();
    await tick(0);
    await tick(QR_POLL_INTERVAL_MS);
    expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toBe("二维码已过期");
    expect(calls.filter((call) => call.path.includes("/qr/"))).toHaveLength(0);
  });
});
