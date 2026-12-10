import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { NetworkSection } from "../../../../src/web/pages/settings/network-section.tsx";
import { mockApi, renderApp } from "../../../fixtures/web/render.tsx";

describe("NetworkSection", () => {
  it("says the server's own firewall still decides, replaces the allowlist and shows a rejected entry", async () => {
    const { calls } = mockApi({
      "GET /api/admin/network-allowlist": { body: { origins: ["http://10.0.0.5:8080"] } },
      "PUT /api/admin/network-allowlist": {
        status: 400,
        body: { error: { class: "invalid_request", code: "invalid_request.allowlist_entry", retryDisposition: "never", userMessage: "白名单条目须为精确的 scheme://host[:port]" } },
      },
    });
    renderApp(<NetworkSection />, { mode: "server" });
    const box = (await screen.findByLabelText(/允许的 origin/)) as HTMLTextAreaElement;
    expect(box.value).toBe("http://10.0.0.5:8080");
    expect(screen.getByText(/实际能否访问还取决于服务器的防火墙与网络策略。$/u)).toBeTruthy();
    fireEvent.change(box, { target: { value: "http://10.0.0.5:8080\n\n  http://10.*  \n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("白名单条目须为精确的 scheme://host[:port]")).toBeTruthy();
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ origins: ["http://10.0.0.5:8080", "http://10.*"] });
  });

  it("shows the saved count after a successful save", async () => {
    mockApi({
      "GET /api/admin/network-allowlist": { body: { origins: [] } },
      "PUT /api/admin/network-allowlist": (call) => ({ body: { origins: (call.body as { origins: string[] }).origins } }),
    });
    renderApp(<NetworkSection />, { mode: "server" });
    const box = (await screen.findByLabelText(/允许的 origin/)) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "https://relay.example:8443" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已保存 1 条")).toBeTruthy();
  });
});
