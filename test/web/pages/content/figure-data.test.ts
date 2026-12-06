import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../../../src/web/api/client.ts";
import { ApiProvider, createQueryClient } from "../../../../src/web/api/context.tsx";
import { FIGURE_WIDTH_DEFAULT, FIGURE_WIDTH_MIN_RATIO } from "../../../../src/shared/defaults.ts";
import { FIGURE_WIDTH_PREF_KEY } from "../../../../src/shared/danmaku-prefs.ts";
import type { FigureDto, FigureListDto } from "../../../../src/shared/dto/figure.ts";
import { publishFiguresChanged } from "../../../../src/web/api/content-events.ts";
import { contentKeys } from "../../../../src/web/pages/content/content-data.ts";
import {
  inFigureOrder,
  inFiguresOrder,
  mergeFigure,
  parseFigureWidth,
  restorableTombstones,
  useFigureActions,
  rememberedFigureWidth,
  rememberFigureWidth,
} from "../../../../src/web/pages/content/figure-data.ts";

// Every broadcast to the other windows goes through this one function; wrapped to count them.
vi.mock("../../../../src/web/api/content-events.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/web/api/content-events.ts")>();
  return { ...actual, publishFiguresChanged: vi.fn(actual.publishFiguresChanged) };
});

function figure(id: string, overrides: Partial<FigureDto> = {}): FigureDto {
  return {
    id,
    contentId: "c1",
    source: "upload",
    placement: { displayMs: 0, anchor: null, sortKey: 0 },
    widthRatio: 0.7,
    image: { width: 2, height: 1, bytes: 10, sha256: "b".repeat(64) },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

afterEach(() => localStorage.clear());

describe("mergeFigure", () => {
  const list: FigureListDto = { items: [figure("a"), figure("b")], recentlyDeleted: [figure("old", { deletedAt: 5 })], limit: 100 };

  it("replaces a live figure with its newer version", () => {
    const next = mergeFigure(list, figure("a", { version: 2, caption: "新" }));
    expect(next.items.find((item) => item.id === "a")?.caption).toBe("新");
    expect(next.items).toHaveLength(2);
  });

  it("moves a deleted figure to the recently deleted ones, newest first, and back when restored", () => {
    const deleted = mergeFigure(list, figure("a", { version: 1, deletedAt: 9 }));
    expect(deleted.items.map((item) => item.id)).toEqual(["b"]);
    expect(deleted.recentlyDeleted.map((item) => item.id)).toEqual(["a", "old"]);
    const restored = mergeFigure(deleted, figure("a", { version: 1 }));
    expect(restored.items.map((item) => item.id).sort()).toEqual(["a", "b"]);
    expect(restored.recentlyDeleted.map((item) => item.id)).toEqual(["old"]);
  });

  it("ignores a version older than the cached one", () => {
    const newer = mergeFigure(list, figure("a", { version: 3, caption: "新" }));
    expect(mergeFigure(newer, figure("a", { version: 2, caption: "旧" }))).toBe(newer);
  });

  it("adds a figure it did not have", () => {
    expect(mergeFigure(list, figure("c")).items.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });
});

describe("remembered width", () => {
  it("accepts only widths a figure can have", () => {
    expect(parseFigureWidth("0.4")).toBe(0.4);
    expect(parseFigureWidth(String(FIGURE_WIDTH_MIN_RATIO))).toBe(FIGURE_WIDTH_MIN_RATIO);
    expect(parseFigureWidth("0.1")).toBeUndefined();
    expect(parseFigureWidth("1.5")).toBeUndefined();
    expect(parseFigureWidth("宽")).toBeUndefined();
    expect(parseFigureWidth("")).toBeUndefined();
    expect(parseFigureWidth(null)).toBeUndefined();
  });

  it("gives new figures the default until the user sets a width, then that width", () => {
    expect(rememberedFigureWidth()).toBe(FIGURE_WIDTH_DEFAULT);
    rememberFigureWidth(0.55);
    expect(localStorage.getItem(FIGURE_WIDTH_PREF_KEY)).toBe("0.55");
    expect(rememberedFigureWidth()).toBe(0.55);
    rememberFigureWidth(3);
    expect(rememberedFigureWidth()).toBe(0.55);
    localStorage.setItem(FIGURE_WIDTH_PREF_KEY, "garbage");
    expect(rememberedFigureWidth()).toBe(FIGURE_WIDTH_DEFAULT);
  });
});

describe("inFigureOrder", () => {
  it("runs a figure's changes one after another, a failure not stopping the next, other figures not waiting", async () => {
    const queue = { chains: new Map<string, Promise<unknown>>() };
    const log: string[] = [];
    let release: () => void = () => undefined;
    const first = inFigureOrder(queue, "a", () => new Promise<void>((resolve) => { log.push("a1"); release = resolve; }));
    const second = inFigureOrder(queue, "a", async () => { log.push("a2"); throw new Error("refused"); });
    const third = inFigureOrder(queue, "a", async () => { log.push("a3"); });
    await inFigureOrder(queue, "b", async () => { log.push("b1"); });
    expect(log).toEqual(["a1", "b1"]);
    release();
    await first;
    await expect(second).rejects.toThrow("refused");
    await third;
    expect(log).toEqual(["a1", "b1", "a2", "a3"]);
    await Promise.resolve();
    await Promise.resolve();
    expect(queue.chains.size).toBe(0);
  });
});

describe("useFigureActions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("queues the changes of one figure from every part of the page: a restore from the insert menu waits for the reading view's delete", async () => {
    const sent: string[] = [];
    const answers: Array<(body: unknown) => void> = [];
    vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
      sent.push(`${init.method ?? "GET"} ${String(input)}`);
      return new Promise<Response>((resolve) => answers.push((body) => resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }))));
    });
    const queryClient = createQueryClient();
    const wrapper = (props: { children: ReactNode }) => createElement(ApiProvider, { client: new ApiClient({ baseUrl: "" }, "local"), queryClient, children: props.children });
    // Two components of one page, each with its own hook.
    const reader = renderHook(() => useFigureActions("c1"), { wrapper }).result;
    const menu = renderHook(() => useFigureActions("c1"), { wrapper }).result;
    const removed = reader.current.remove("F");
    const restored = menu.current.restore("F");
    await waitFor(() => expect(sent).toEqual(["DELETE /api/figures/F"]));
    answers[0]?.(figure("F", { contentId: "c1", deletedAt: 9 }));
    expect((await removed).kind).toBe("saved");
    await waitFor(() => expect(sent).toEqual(["DELETE /api/figures/F", "POST /api/figures/F/restore"]));
    answers[1]?.(figure("F", { contentId: "c1" }));
    expect((await restored).kind).toBe("saved");
  });

  it("names its own last version in the next change, so two quick moves never conflict with each other", async () => {
    const bodies: unknown[] = [];
    let version = 1;
    vi.stubGlobal("fetch", async (_input: string, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      version += 1;
      return new Response(JSON.stringify(figure("F", { contentId: "c1", version })), { status: 200, headers: { "content-type": "application/json" } });
    });
    const queryClient = createQueryClient();
    const wrapper = (props: { children: ReactNode }) => createElement(ApiProvider, { client: new ApiClient({ baseUrl: "" }, "local"), queryClient, children: props.children });
    const actions = renderHook(() => useFigureActions("c1"), { wrapper }).result;
    // Both sent from what the screen showed: version 1.
    const first = actions.current.patch({ id: "F", version: 1 }, { widthRatio: 0.4 });
    const second = actions.current.patch({ id: "F", version: 1 }, { widthRatio: 1 });
    await Promise.all([first, second]);
    expect(bodies).toEqual([{ widthRatio: 0.4, version: 1 }, { widthRatio: 1, version: 2 }]);
  });
});

describe("inFiguresOrder", () => {
  it("waits for every single change already in line for any of its figures, and makes later ones of any of them wait for it", async () => {
    const queue = { chains: new Map<string, Promise<unknown>>() };
    const log: string[] = [];
    const gates = new Map<string, () => void>();
    const gated = (name: string) => () =>
      new Promise<void>((resolve) => {
        log.push(name);
        gates.set(name, resolve);
      });
    const a1 = inFigureOrder(queue, "a", gated("a1"));
    const b1 = inFigureOrder(queue, "b", gated("b1"));
    const batch = inFiguresOrder(queue, ["a", "b", "c"], gated("batch"));
    const a2 = inFigureOrder(queue, "a", gated("a2"));
    const c2 = inFigureOrder(queue, "c", gated("c2"));
    const d1 = inFigureOrder(queue, "d", gated("d1"));
    await settle();
    // `d` has nothing to do with the batch; `a2` and `c2` wait behind it.
    expect(log).toEqual(["a1", "b1", "d1"]);
    gates.get("a1")?.();
    await settle();
    expect(log).toEqual(["a1", "b1", "d1"]);
    gates.get("b1")?.();
    await settle();
    expect(log).toEqual(["a1", "b1", "d1", "batch"]);
    gates.get("batch")?.();
    await settle();
    expect(log).toEqual(["a1", "b1", "d1", "batch", "a2", "c2"]);
    for (const name of ["a2", "c2", "d1"]) gates.get(name)?.();
    await Promise.all([a1, b1, batch, a2, c2, d1]);
    await settle();
    expect(queue.chains.size).toBe(0);
  });

  it("never deadlocks: overlapping batches run in the order they were made, a failure lets the next go, repeated ids count once", async () => {
    const queue = { chains: new Map<string, Promise<unknown>>() };
    const log: string[] = [];
    const first = inFiguresOrder(queue, ["a", "b"], async () => {
      log.push("ab");
      throw new Error("refused");
    });
    const second = inFiguresOrder(queue, ["b", "c", "c"], async () => {
      log.push("bc");
    });
    const third = inFiguresOrder(queue, ["c", "a"], async () => {
      log.push("ca");
    });
    const single = inFigureOrder(queue, "a", async () => {
      log.push("a");
    });
    await expect(first).rejects.toThrow("refused");
    await Promise.all([second, third, single]);
    expect(log).toEqual(["ab", "bc", "ca", "a"]);
    await settle();
    expect(queue.chains.size).toBe(0);
  });
});

async function settle(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
}

describe("restorableTombstones", () => {
  const list: FigureListDto = { items: [figure("live")], recentlyDeleted: [figure("gone", { deletedAt: 5 })], limit: 100 };

  it("drops the 「已删除 · 撤销」 of figures the list no longer has, keeping the same map when nothing changes", () => {
    const tombstones = new Map([
      ["gone", figure("gone")],
      ["purged", figure("purged")],
    ]);
    expect([...restorableTombstones(tombstones, list).keys()]).toEqual(["gone"]);
    const kept = new Map([["live", figure("live")]]);
    expect(restorableTombstones(kept, list)).toBe(kept);
    expect(restorableTombstones(tombstones, undefined)).toBe(tombstones);
  });
});

describe("useFigureActions: batches over the recently deleted", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(publishFiguresChanged).mockClear();
  });

  function setup(answer: (method: string, path: string, body: unknown) => Response | Promise<Response>) {
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
      const call = { method: init.method ?? "GET", path: String(input), body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
      sent.push(call);
      return Promise.resolve(answer(call.method, call.path, call.body));
    });
    const queryClient = createQueryClient();
    queryClient.setQueryData<FigureListDto>(contentKeys.figures("c1"), {
      items: [],
      recentlyDeleted: [figure("A", { deletedAt: 9, version: 2 }), figure("B", { deletedAt: 8, version: 5 }), figure("C", { deletedAt: 7 })],
      limit: 100,
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = (props: { children: ReactNode }) => createElement(ApiProvider, { client: new ApiClient({ baseUrl: "" }, "local"), queryClient, children: props.children });
    const actions = renderHook(() => useFigureActions("c1"), { wrapper }).result;
    return { sent, queryClient, invalidate, actions };
  }
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const refusal = (status: number, code: string, klass: string) => new Response(JSON.stringify({ error: { class: klass, code, retryDisposition: "never", userMessage: "" } }), { status, headers: { "content-type": "application/json" } });

  it("purges with the versions confirmed, even after this page changed a figure since, and says how each one went", async () => {
    const { sent, queryClient, actions } = setup((method) =>
      method === "POST" ? ok({ purgedIds: ["A"], liveIds: ["B"], changedIds: [], missingIds: ["C"] }) : ok({ items: [], recentlyDeleted: [], limit: 100 }),
    );
    const result = await actions.current.purgeMany([
      { id: "A", version: 2 },
      { id: "B", version: 5 },
      { id: "C", version: 1 },
    ]);
    expect(result).toEqual({ kind: "done", done: ["A"], live: ["B"], changed: [], missing: ["C"], failed: [] });
    expect(sent[0]).toEqual({ method: "POST", path: "/api/contents/c1/figures/purge", body: { figures: [{ id: "A", version: 2 }, { id: "B", version: 5 }, { id: "C", version: 1 }] } });
    // Gone from the cached list at once; the others wait for the list read again.
    expect(queryClient.getQueryData<FigureListDto>(contentKeys.figures("c1"))?.recentlyDeleted.map((item) => item.id)).toEqual(["B"]);
    expect(publishFiguresChanged).toHaveBeenCalledTimes(1);
  });

  it("waits for a restore of one of its figures already in line, and a single change after it waits for the batch", async () => {
    let releaseRestore: () => void = () => undefined;
    const order: string[] = [];
    const { actions } = setup((method, path) => {
      order.push(`${method} ${path}`);
      if (path.endsWith("/A/restore")) return new Promise<Response>((resolve) => (releaseRestore = () => resolve(ok(figure("A", { version: 2 })))));
      if (path.endsWith("/purge")) return ok({ purgedIds: ["B"], liveIds: ["A"], changedIds: [], missingIds: [] });
      return ok(figure("A", { version: 2, deletedAt: 20 }));
    });
    const restore = actions.current.restore("A");
    const purge = actions.current.purgeMany([
      { id: "A", version: 2 },
      { id: "B", version: 5 },
    ]);
    const remove = actions.current.remove("A");
    await waitFor(() => expect(order).toEqual(["POST /api/figures/A/restore"]));
    releaseRestore();
    await Promise.all([restore, purge, remove]);
    expect(order.filter((call) => !call.startsWith("GET"))).toEqual(["POST /api/figures/A/restore", "POST /api/contents/c1/figures/purge", "DELETE /api/figures/A"]);
  });

  it("still reads the list once and tells the other windows once when the outcome is unknown", async () => {
    const { actions } = setup((method) => (method === "POST" ? Promise.reject(new TypeError("network down")) : ok({ items: [], recentlyDeleted: [], limit: 100 })));
    const result = await actions.current.purgeMany([{ id: "A", version: 2 }]);
    expect(result.kind).toBe("failed");
    expect(publishFiguresChanged).toHaveBeenCalledTimes(1);
  });

  it("tells no one after a refusal that changed nothing, but reads the list again when figures turned out changed or gone", async () => {
    const refused = setup((method) => (method === "POST" ? refusal(404, "not_found", "not_found") : ok({ items: [], recentlyDeleted: [], limit: 100 })));
    expect((await refused.actions.current.purgeMany([{ id: "A", version: 2 }])).kind).toBe("failed");
    expect(publishFiguresChanged).not.toHaveBeenCalled();
    const stale = setup((method) => (method === "POST" ? ok({ purgedIds: [], liveIds: [], changedIds: ["A"], missingIds: [] }) : ok({ items: [], recentlyDeleted: [], limit: 100 })));
    await stale.actions.current.purgeMany([{ id: "A", version: 2 }]);
    expect(publishFiguresChanged).not.toHaveBeenCalled();
    expect(stale.invalidate).toHaveBeenCalledWith({ queryKey: contentKeys.figures("c1") });
  });

  it("restores one after another with the version confirmed, sorts each outcome and, after partial success, reads and tells once", async () => {
    const { sent, queryClient, actions } = setup((method, path) => {
      if (method !== "POST") return ok({ items: [], recentlyDeleted: [], limit: 100 });
      if (path.endsWith("/A/restore")) return ok(figure("A", { version: 2 }));
      if (path.endsWith("/B/restore")) return new Response(JSON.stringify({ error: { class: "conflict", code: "conflict.figure_changed", retryDisposition: "never", userMessage: "", details: { currentVersion: 6 } } }), { status: 409 });
      if (path.endsWith("/C/restore")) return refusal(404, "not_found.figure_purged", "not_found");
      return Promise.reject(new TypeError("network down"));
    });
    const result = await actions.current.restoreMany([
      { id: "A", version: 2 },
      { id: "B", version: 5 },
      { id: "C", version: 1 },
      { id: "D", version: 3 },
    ]);
    expect(result).toEqual({ kind: "done", done: ["A"], live: [], changed: ["B"], missing: ["C"], failed: ["D"] });
    expect(sent.filter((call) => call.method === "POST").map((call) => [call.path, call.body])).toEqual([
      ["/api/figures/A/restore", { version: 2 }],
      ["/api/figures/B/restore", { version: 5 }],
      ["/api/figures/C/restore", { version: 1 }],
      ["/api/figures/D/restore", { version: 3 }],
    ]);
    expect(queryClient.getQueryData<FigureListDto>(contentKeys.figures("c1"))?.items.map((item) => item.id)).toEqual(["A"]);
    expect(publishFiguresChanged).toHaveBeenCalledTimes(1);
  });

  it("the restore of one figure without a version sends no body, as before", async () => {
    const { sent, actions } = setup(() => ok(figure("A", { version: 2 })));
    await actions.current.restore("A");
    expect(sent[0]).toEqual({ method: "POST", path: "/api/figures/A/restore", body: undefined });
  });
});
