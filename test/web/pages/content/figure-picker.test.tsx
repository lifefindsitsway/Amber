import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFigureSelection } from "../../../../src/web/pages/content/figure-picker.tsx";

function selection(ids: readonly string[], initial: "all" | "none") {
  return renderHook((props: { ids: readonly string[] }) => useFigureSelection(props.ids, initial), { initialProps: { ids } });
}

describe("useFigureSelection", () => {
  it("starts with none or all, and says which of the three states it is in", () => {
    const none = selection(["a", "b"], "none").result;
    expect(none.current.selected).toEqual([]);
    expect(none.current.state).toBe("none");
    const all = selection(["a", "b"], "all").result;
    expect(all.current.selected).toEqual(["a", "b"]);
    expect(all.current.state).toBe("all");
    act(() => all.current.toggle("a", false));
    expect(all.current.state).toBe("some");
    act(() => all.current.setAll(true));
    expect(all.current.state).toBe("all");
    act(() => all.current.setAll(false));
    expect(all.current.state).toBe("none");
  });

  it("selects all of a list still being read once it arrives, and only then", () => {
    const hook = selection([], "all");
    expect(hook.result.current.selected).toEqual([]);
    hook.rerender({ ids: ["a", "b"] });
    expect(hook.result.current.selected).toEqual(["a", "b"]);
    act(() => hook.result.current.setAll(false));
    hook.rerender({ ids: ["a", "b", "c"] });
    expect(hook.result.current.selected).toEqual([]);
  });

  it("takes a Shift range in either direction to the new state of the figure clicked", () => {
    const { result } = selection(["a", "b", "c", "d", "e"], "none");
    act(() => result.current.toggle("d", false));
    act(() => result.current.toggle("b", true));
    expect(result.current.selected).toEqual(["b", "c", "d"]);
    // `c` is selected, so a range to it deselects the range.
    act(() => result.current.toggle("e", false));
    act(() => result.current.toggle("c", true));
    expect(result.current.selected).toEqual(["b"]);
    // Without a figure toggled before, Shift toggles only the one clicked.
    act(() => result.current.setAll(false));
    act(() => result.current.toggle("e", true));
    expect(result.current.selected).toEqual(["e"]);
  });

  it("drops figures that leave the list, and keeps them out if they come back", () => {
    const hook = selection(["a", "b", "c"], "all");
    hook.rerender({ ids: ["a", "c"] });
    expect(hook.result.current.selected).toEqual(["a", "c"]);
    expect(hook.result.current.state).toBe("all");
    expect(hook.result.current.isSelected("b")).toBe(false);
    hook.rerender({ ids: ["a", "b", "c"] });
    expect(hook.result.current.selected).toEqual(["a", "c"]);
  });
});
