import { screen } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import { LegacyAdminRedirect } from "../../src/web/app.tsx";
import { renderApp } from "../fixtures/web/render.tsx";

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}${location.hash}`}</p>;
}

function Legacy() {
  return (
    <Routes>
      <Route path="admin" element={<LegacyAdminRedirect />} />
      <Route path="admin/:section" element={<LegacyAdminRedirect />} />
      <Route path="*" element={<Where />} />
    </Routes>
  );
}

describe("former administration addresses", () => {
  it("lead to the settings section that took each over, and to the storage section otherwise", async () => {
    const cases: Array<[string, string]> = [
      ["/admin", "/settings/storage"],
      ["/admin/users", "/settings/storage"],
      ["/admin/storage", "/settings/storage"],
      ["/admin/instance", "/settings/storage#concurrency"],
      ["/admin/instance#concurrency", "/settings/storage#concurrency"],
      ["/admin/network", "/settings/network"],
      ["/admin/credentials", "/settings/credentials"],
      ["/admin/constructor", "/settings/storage"],
      ["/admin/nope", "/settings/storage"],
    ];
    for (const [from, to] of cases) {
      const { unmount } = renderApp(<Legacy />, { route: from });
      expect((await screen.findByTestId("where")).textContent, from).toBe(to);
      unmount();
    }
  });
});
