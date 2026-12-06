import { ImageOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { FigureDto } from "../../../shared/dto/figure.ts";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Spinner } from "../../ui/feedback.tsx";
import { useFigureImage } from "./use-figure-image.ts";

/**
 * Picking figures out of a list: the image of each (loaded as it scrolls near), a selection
 * with a three-state 「全选」 and Shift ranges, and a grid of cards. The download dialog and
 * the recently deleted dialog share them.
 */

/**
 * A figure's image in a box of the caller's size: `cover` fills it (small list thumbnails),
 * `contain` shows the whole image on the sunken ground (cards). Loaded while near the visible
 * part of `root` (see `useNearView`); a failed load shows a placeholder.
 */
export function FigureThumbnail(props: { figure: FigureDto; className: string; fit?: "cover" | "contain"; root?: Element | null; iconSize?: number }) {
  const { t } = useTranslation();
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const image = useFigureImage(props.figure, element, undefined, props.root);
  const iconSize = props.iconSize ?? 14;
  return (
    <span
      ref={setElement}
      aria-hidden="true"
      title={image.state.status === "failed" ? t("figures.picker.thumbnailFailed") : undefined}
      className={`flex items-center justify-center overflow-hidden bg-sunken text-muted ${props.className}`}
      data-testid="figure-thumbnail"
      data-status={image.state.status}
    >
      {image.state.status === "loaded" ? (
        <img src={image.state.url} alt="" draggable={false} className={`size-full ${props.fit === "contain" ? "object-contain" : "object-cover"}`} />
      ) : image.state.status === "loading" ? (
        <Spinner size={Math.max(12, iconSize - 2)} />
      ) : (
        <ImageOff size={iconSize} />
      )}
    </span>
  );
}

/** How much of a list is selected, for a three-state 「全选」. */
export type SelectionState = "none" | "some" | "all";

export interface FigureSelection {
  /** The selected ids, in list order; ids no longer in the list are never among them. */
  selected: string[];
  state: SelectionState;
  isSelected(id: string): boolean;
  /**
   * Toggles one figure. With `range` (Shift held) every figure from the one toggled last to
   * this one takes this one's new state, as in a file list.
   */
  toggle(id: string, range: boolean): void;
  /** Selects every figure, or none. */
  setAll(on: boolean): void;
}

/**
 * The selection of a list of figure ids, starting with all or none of them. Ids that leave the
 * list (deleted, purged elsewhere) leave the selection with them, so a later action never names
 * a figure the user can no longer see.
 */
export function useFigureSelection(ids: readonly string[], initial: "all" | "none"): FigureSelection {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(initial === "all" ? ids : []));
  const anchor = useRef<string | undefined>(undefined);
  const selected = useMemo(() => ids.filter((id) => chosen.has(id)), [ids, chosen]);
  const state: SelectionState = selected.length === 0 ? "none" : selected.length === ids.length ? "all" : "some";
  const latestIds = useRef(ids);
  latestIds.current = ids;
  // A list still being read when the picker opened: starting with all means all of it once it arrives.
  const seeded = useRef(ids.length > 0);
  useEffect(() => {
    if (seeded.current || ids.length === 0) return;
    seeded.current = true;
    if (initial === "all") setChosen(new Set(ids));
  }, [ids, initial]);
  // Figures gone from the list are forgotten, so one that comes back later is not chosen by itself.
  useEffect(() => {
    const present = new Set(ids);
    setChosen((current) => {
      const kept = [...current].filter((id) => present.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [ids]);

  const toggle = useCallback((id: string, range: boolean) => {
    // Read now: the update below runs later, after the anchor has moved on to this figure.
    const previous = anchor.current;
    anchor.current = id;
    setChosen((current) => {
      const list = latestIds.current;
      const on = !current.has(id);
      const next = new Set(current);
      const from = previous === undefined ? -1 : list.indexOf(previous);
      const to = list.indexOf(id);
      if (range && from !== -1 && to !== -1) {
        for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1) {
          const each = list[index] as string;
          if (on) next.add(each);
          else next.delete(each);
        }
      } else if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const setAll = useCallback((on: boolean) => {
    setChosen(new Set(on ? latestIds.current : []));
    anchor.current = undefined;
  }, []);
  const isSelected = useCallback((id: string) => chosen.has(id), [chosen]);
  return { selected, state, isSelected, toggle, setAll };
}

/** The three-state 「全选」: checked when all are, mixed when some are; choosing it selects all unless all already are. */
export function SelectAllCheckbox(props: { selection: FigureSelection; disabled?: boolean; testId?: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const { selection } = props;
  return (
    <Checkbox
      checked={selection.state === "all"}
      indeterminate={selection.state === "some"}
      disabled={props.disabled === true}
      onChange={() => selection.setAll(selection.state !== "all")}
      data-testid={props.testId ?? "figure-picker-all"}
    >
      {props.children ?? t("figures.picker.selectAll")}
    </Checkbox>
  );
}

/** Whether Shift was held for a change of a check box: the change comes from a click, whose event says so. */
export function shiftOf(event: { nativeEvent: Event }): boolean {
  return (event.nativeEvent as Partial<MouseEvent>).shiftKey === true;
}

/**
 * Figures as a grid of cards (four across when there is room, three or two when narrow): the
 * whole image on the sunken ground, a check box at its top left, the figure's name below. A
 * click anywhere on a card toggles it, Shift+click a range; the check boxes are the keyboard's
 * way (Tab, Space). A selected card is outlined in the accent colour.
 */
export function FigurePickerGrid(props: { figures: readonly FigureDto[]; selection: FigureSelection; name: (figure: FigureDto) => string; root: Element | null; disabled?: boolean; testId?: string }) {
  const { t } = useTranslation();
  const { selection } = props;
  const disabled = props.disabled === true;
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" data-testid={props.testId ?? "figure-picker-grid"}>
      {props.figures.map((figure) => {
        const name = props.name(figure);
        const on = selection.isSelected(figure.id);
        return (
          <li key={figure.id} className="min-w-0">
            <div
              className={`flex cursor-pointer flex-col gap-1.5 rounded-md border p-1.5 transition-colors duration-150 select-none motion-reduce:transition-none has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent ${
                on ? "border-accent ring-1 ring-accent" : "border-line hover:bg-sunken"
              } ${disabled ? "pointer-events-none opacity-60" : ""}`}
              onClick={(event) => {
                if (!disabled) selection.toggle(figure.id, event.shiftKey);
              }}
              data-testid="figure-picker-card"
              data-figure-id={figure.id}
              data-selected={on ? "true" : "false"}
            >
              <span className="relative block aspect-video overflow-hidden rounded">
                <FigureThumbnail figure={figure} className="size-full" fit="contain" root={props.root} iconSize={20} />
                <span className="absolute top-1.5 left-1.5 flex rounded bg-surface p-0.5 shadow-sm">
                  <Checkbox
                    checked={on}
                    disabled={disabled}
                    aria-label={t("figures.picker.select", { name })}
                    // The card's own click would toggle it a second time.
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => selection.toggle(figure.id, shiftOf(event))}
                    data-testid="figure-picker-check"
                  />
                </span>
              </span>
              <span className="truncate px-0.5 text-xs" title={name}>
                {name}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
