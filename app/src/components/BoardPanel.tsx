import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { workspaceContentTop } from "../lib/workspaceViewport";

interface Props {
  board: RefObject<HTMLDivElement | null>;
  mode: "transfer" | "details";
  hidden?: boolean;
  layoutKey: string;
  children: ReactNode;
}

const gap = 10;

// Work in viewport coordinates until the final conversion to board-wrap offsets.
export function BoardPanel({ board, mode, hidden, layoutKey, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = board.current;
    const panel = ref.current;
    if (!root || !panel || hidden) return;

    const content = panel.firstElementChild!;
    const endpoints = mode === "transfer"
      ? ["[data-origin], .card[data-source]", "[data-destination], .card[data-target], .transfer-slot[data-target]"]
      : ["[data-current], .card[aria-pressed=true]"];
    const anchors = root.querySelectorAll(".column-anchors-top, .column-anchors-bottom");
    const wrap = root.parentElement!;
    const place = () => {
      // Docking shrinks the board and may create offscreen anchors. Never use
      // that reduced viewport to decide whether the panel can float again.
      if (panel.hasAttribute("data-docked")) return;
      const bounds = root.getBoundingClientRect();
      let top = bounds.top;
      for (const column of root.querySelectorAll(".column")) {
        const heading = column.querySelector(".column-heading");
        if (heading) top = Math.max(top, workspaceContentTop(column, heading.getBoundingClientRect().bottom));
      }
      const groupHeadings = root.querySelector(".group-headings");
      if (groupHeadings) top = Math.max(top, groupHeadings.getBoundingClientRect().bottom);
      const bars = Array.from(anchors, bar => bar.getBoundingClientRect())
        .filter(rect => rect.height > 0 && rect.bottom > top && rect.top < bounds.bottom);
      const cards = endpoints.flatMap(selector => {
        const rect = root.querySelector(selector)?.getBoundingClientRect();
        return rect && rect.bottom > top && rect.top < bounds.bottom &&
          rect.right > bounds.left && rect.left < bounds.right ? [rect] : [];
      });
      // Before the destination is known, leave room for the other cards
      // in the first row. A grouped card can have an extra line of details.
      if (mode === "transfer" && !panel.style.width && cards.length === 1 && !root.querySelector(endpoints[1])) {
        for (const column of root.querySelectorAll(".column")) {
          const first = column.querySelector(".card")?.getBoundingClientRect();
          if (first && Math.abs(first.top - cards[0].top) < gap && first.bottom > cards[0].bottom) cards.push(first);
        }
      }
      const left = bounds.left + gap;
      const right = bounds.right - gap;
      const bottom = bounds.bottom - gap;
      top += gap;
      // Newly resolved routes and previews can trigger a resize. Keep a
      // usable editor in place unless a real endpoint now overlaps it.
      if (mode === "transfer" && panel.style.width) {
        const rect = panel.getBoundingClientRect();
        if (rect.left >= left && rect.right <= right && rect.top >= top && rect.bottom <= bottom
          && panel.scrollHeight <= panel.clientHeight + 1
          && ![...cards, ...bars].some(c => c.left < rect.right + gap && c.right > rect.left - gap
            && c.top < rect.bottom + gap && c.bottom > rect.top - gap)) return;
      }
      const preferred = Math.min(mode === "details" ? 740 : 620, right - left);
      const anchor = cards[0];
      const x = Math.max(left, Math.min(anchor?.left ?? left, right - preferred));
      const positions = [{ x, width: preferred }];
      // A narrower editor can fit alongside two vertically separated cards.
      for (const card of cards) {
        const start = card.right + gap;
        if (right - start >= 380) positions.push({ x: start, width: Math.min(preferred, right - start) });
        const width = Math.min(preferred, card.left - gap - left);
        if (width >= 380) positions.push({ x: card.left - gap - width, width });
      }
      let best = { x, y: top, width: preferred, height: 0 };
      outer: for (const position of positions) {
        panel.style.width = position.width + "px";
        const height = content.getBoundingClientRect().height + panel.offsetHeight - panel.clientHeight;
        const obstacles = [...cards, ...bars].filter(c => c.left < position.x + position.width + gap && c.right > position.x - gap);
        const starts = obstacles.map(c => c.bottom + gap);
        starts.push(top);
        for (const start of starts) {
          if (start < top || obstacles.some(c => start > c.top - gap && start < c.bottom + gap)) continue;
          const end = Math.min(bottom, ...obstacles.filter(c => c.top >= start).map(c => c.top - gap));
          const room = end - start;
          if (room <= best.height && room < height) continue;
          const y = start === top && anchor ? Math.max(start, Math.min(anchor.top, end) - height) : start;
          best = { ...position, y, height: room };
          if (room >= height) break outer;
        }
      }
      // If even a scrollable editor cannot fit, reserve space above the board.
      const dock = mode === "transfer" && best.height < 84;
      panel.toggleAttribute("data-docked", dock);
      Object.assign(panel.style, {
        width: dock ? "100%" : best.width + "px",
        left: best.x - bounds.left + "px",
        top: (best.height < 84 ? gap : best.y - bounds.top) + "px",
        maxHeight: dock ? "45%" : (best.height < 84 ? bounds.height - gap * 2 : best.height) + "px",
      });
    };
    const resetPlacement = () => {
      panel.removeAttribute("data-docked");
      place();
    };
    resetPlacement();
    const observer = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === wrap)) resetPlacement();
      else place();
    });
    observer.observe(wrap);
    observer.observe(content);
    for (const bar of anchors) observer.observe(bar);
    for (const selector of endpoints) {
      const card = root.querySelector(selector);
      if (card) observer.observe(card);
    }
    root.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", place, true);
    };
  }, [board, mode, hidden, layoutKey]);
  return <div ref={ref} className="board-panel" hidden={hidden}><div>{children}</div></div>;
}
