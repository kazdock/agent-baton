import { useId, useLayoutEffect, useRef } from "react";
import { advanceBridge, triggerArrival, type BridgeLink } from "../lib/bridgeMotion";
import type { Provider } from "../lib/board";

export interface FlowSourceSpec {
  key: string;
  provider: Provider;
  sessionId: string;
  isCenter: boolean;
  onRightMap: boolean;
}

export interface FlowTargetSpec {
  key: string;
  provider: Provider;
  value: string;
  sessionId?: string | null;
  memberId?: string | null;
  onRightMap: boolean;
  isSlot: boolean;
  dashed: boolean;
}

interface Props {
  transferKey: number;
  hydrated: boolean;
  loadingOptions: boolean;
  sources: FlowSourceSpec[];
  target?: FlowTargetSpec;
  layoutKey: string;
}

interface ResolvedEndpoint {
  el: HTMLElement;
  rect: DOMRect;
  pane: "left" | "right";
  isSlot?: boolean;
  card: HTMLElement | null;
}

interface EdgeAnimState {
  bornAt: number;
  settled: boolean;
  lastCycle: number;
  steadyStartAt: number;
}

interface AnimTracker {
  transferKey: number;
  openingTargetKey: string | null | undefined;
  baselineCaptured: boolean;
  lastTargetKey: string | null;
  edges: Map<string, EdgeAnimState>;
}

interface ActiveRenderLink {
  anim: EdgeAnimState;
  bridge: BridgeLink;
  tipCap: SVGCircleElement;
  dashed: boolean;
  arrowUrl: string;
  sidebarMirrorRow: HTMLElement | null;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const TARGET_INK = "#2da677";
const GROW_MS = 520;
const BEAT_MS = 160;

function readInk(el: Element | null, fallback = "var(--accent)"): string {
  if (!el) return fallback;
  return getComputedStyle(el).getPropertyValue("--ink").trim() || fallback;
}

function clampRightEndpoint(el: HTMLElement, inspectorRect: DOMRect): DOMRect | null {
  const rect = el.getBoundingClientRect();
  if (!rect.height || !rect.width) return null;
  const flowGraph = el.closest<HTMLElement>(".flow-graph");
  if (flowGraph) {
    const graphRect = flowGraph.getBoundingClientRect();
    if (graphRect.bottom <= inspectorRect.top + 8 || graphRect.top >= inspectorRect.bottom - 8) return null;
  }
  const side = el.closest<HTMLElement>(".flow-side");
  if (side) {
    const sideRect = side.getBoundingClientRect();
    const minY = Math.max(inspectorRect.top + 4, sideRect.top + 4);
    const maxY = Math.min(inspectorRect.bottom - 4, sideRect.bottom - 4);
    if (maxY <= minY) return null;
    const cy = rect.top + rect.height / 2;
    if (cy < minY) return new DOMRect(rect.left, minY - 4, rect.width, 8);
    if (cy > maxY) return new DOMRect(rect.left, maxY - 4, rect.width, 8);
  } else {
    const cy = rect.top + rect.height / 2;
    if (cy < inspectorRect.top || cy > inspectorRect.bottom) return null;
  }
  return rect;
}

function resolveSidebarEndpoint(
  board: HTMLElement,
  role: "source" | "target",
  endpointKey: string,
  provider: Provider,
  sessionId?: string | null,
  routeValue?: string,
): ResolvedEndpoint | null {
  const anchor = board.querySelector<HTMLElement>(
    `.session-stream .offscreen-anchor[data-anchor-role="${role}"][data-anchor-key="${CSS.escape(endpointKey)}"]`,
  );
  if (anchor) {
    const aRect = anchor.getBoundingClientRect();
    if (aRect.height > 0 && aRect.width > 0) {
      return { el: anchor, rect: aRect, pane: "left", card: anchor };
    }
  }
  const scroll = board.querySelector<HTMLElement>(".stream-scroll");
  if (!scroll) return null;
  const row = sessionId
    ? scroll.querySelector<HTMLElement>(
        `.stream-row[data-provider="${CSS.escape(provider)}"][data-id="${CSS.escape(sessionId)}"]`,
      )
    : routeValue
    ? scroll.querySelector<HTMLElement>(`.stream-row[data-route-value="${CSS.escape(routeValue)}"]`)
    : null;
  if (!row) return null;
  const r = row.getBoundingClientRect();
  const vp = scroll.getBoundingClientRect();
  if (!r.height || vp.bottom <= vp.top) return null;
  const cy = r.top + r.height / 2;
  if (cy < vp.top + 4) {
    return { el: row, rect: new DOMRect(r.left, vp.top + 2, r.width, 12), pane: "left", card: null };
  }
  if (cy > vp.bottom - 4) {
    return { el: row, rect: new DOMRect(r.left, vp.bottom - 14, r.width, 12), pane: "left", card: null };
  }
  return { el: row, rect: r, pane: "left", card: row };
}

function buildRoute(
  fromEp: ResolvedEndpoint,
  toEp: ResolvedEndpoint,
  box: DOMRect,
  centerRect: DOMRect | null,
  extraY: number | undefined,
  leftArcIndex: number,
) {
  const a = fromEp.rect;
  const b = toEp.rect;

  // Right pane -> Left sidebar
  if (fromEp.pane === "right" && toEp.pane === "left") {
    const x1 = a.left - box.left;
    const y1 = a.top + a.height * 0.5 - box.top;
    const x2 = b.right - box.left;
    const y2 = b.top + b.height * 0.5 - box.top;
    const dx = Math.max(56, Math.abs(x1 - x2) * 0.52);
    return {
      d: `M ${x1} ${y1} C ${x1 - dx} ${y1}, ${x2 + dx} ${y2}, ${x2} ${y2}`,
      x1, y1, x2, y2,
    };
  }

  // Left sidebar -> Right pane
  if (fromEp.pane === "left" && toEp.pane === "right") {
    const x1 = a.right - box.left;
    const y1 = a.top + a.height * 0.5 - box.top;
    const x2 = b.left - box.left;
    const y2 = b.top + b.height * 0.5 - box.top;
    const dx = Math.max(56, Math.abs(x2 - x1) * 0.5);
    return {
      d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
      x1, y1, x2, y2,
    };
  }

  // Left sidebar -> Left sidebar (generous sweeping direct arc)
  if (fromEp.pane === "left" && toEp.pane === "left") {
    const x1 = a.right - box.left;
    const y1 = a.top + a.height * 0.5 - box.top;
    const x2 = b.right - box.left;
    const y2 = b.top + b.height * 0.5 - box.top;
    const span = Math.abs(y2 - y1);
    const maxBulge = Math.max(64, box.width - Math.max(x1, x2) - 20);
    const bulge = Math.min(maxBulge, Math.min(200, Math.max(92, span * 0.6)) + leftArcIndex * 24);
    return {
      d: `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`,
      x1, y1, x2, y2,
    };
  }

  // Right pane -> Right pane (internal FlowGraph routing)
  const ax = a.left + a.width / 2 - box.left;
  const ay = a.top + a.height / 2 - box.top;
  const bx = b.left + b.width / 2 - box.left;
  const by = b.top + b.height / 2 - box.top;

  if (extraY !== undefined && (fromEp.isSlot || toEp.isSlot)) {
    const fromBelow = a.top >= extraY - 2;
    const toBelow = b.top >= extraY - 2;
    if (fromBelow || toBelow) {
      const via = extraY - box.top - 7;
      const y1 = (fromBelow ? a.top : a.bottom) - box.top;
      const y2 = (toBelow ? b.top : b.bottom) - box.top;
      return {
        d: `M ${ax} ${y1} C ${ax} ${via}, ${ax} ${via}, ${(ax + bx) / 2} ${via} S ${bx} ${via}, ${bx} ${y2}`,
        x1: ax, y1, x2: bx, y2,
      };
    }
  }

  const cx = centerRect ? centerRect.left + centerRect.width / 2 - box.left : (ax + bx) / 2;
  if (Math.abs(ax - bx) < 4) {
    const sign = ax < cx ? 1 : -1;
    const edge = ax + sign * (a.width / 2);
    const endEdge = bx + sign * (b.width / 2);
    const turn = edge + sign * 26;
    return {
      d: `M ${edge} ${ay} C ${turn} ${ay}, ${turn} ${by}, ${endEdge} ${by}`,
      x1: edge, y1: ay, x2: endEdge, y2: by,
    };
  }

  const dir = bx > ax ? 1 : -1;
  const x1 = ax + dir * (a.width / 2);
  const x2 = bx - dir * (b.width / 2);
  if (centerRect && Math.min(ax, bx) < cx - 2 && Math.max(ax, bx) > cx + 2) {
    const top = centerRect.top - box.top - 9;
    return {
      d: `M ${x1} ${ay} C ${x1 + dir * 24} ${ay}, ${x1 + dir * 12} ${top}, ${x1 + dir * 36} ${top} H ${x2 - dir * 36} C ${x2 - dir * 12} ${top}, ${x2 - dir * 24} ${by}, ${x2} ${by}`,
      x1, y1: ay, x2, y2: by,
    };
  }

  return {
    d: `M ${x1} ${ay} C ${(x1 + x2) / 2} ${ay}, ${(x1 + x2) / 2} ${by}, ${x2} ${by}`,
    x1, y1: ay, x2, y2: by,
  };
}

function applySettledWire(link: ActiveRenderLink) {
  const { path } = link.bridge;
  if (link.dashed) path.setAttribute("stroke-dasharray", "6 5");
  else path.removeAttribute("stroke-dasharray");
  path.removeAttribute("stroke-dashoffset");
  path.setAttribute("stroke-opacity", link.dashed ? "0.78" : "0.58");
  path.setAttribute("marker-end", link.arrowUrl);
  link.tipCap.setAttribute("opacity", "0");
}

function makeEdgeAnim(now: number, settled: boolean): EdgeAnimState {
  return { bornAt: settled ? 0 : now, settled, lastCycle: -1, steadyStartAt: now };
}

function syncTracker(
  tracker: AnimTracker,
  transferKey: number,
  hydrated: boolean,
  loadingOptions: boolean,
  sources: FlowSourceSpec[],
  targetKey: string | null,
) {
  const now = performance.now();
  if (tracker.transferKey !== transferKey) {
    tracker.transferKey = transferKey;
    tracker.openingTargetKey = targetKey;
    tracker.baselineCaptured = false;
    tracker.lastTargetKey = targetKey;
    tracker.edges.clear();
  }

  const resetAll = (settled: boolean) => {
    tracker.lastTargetKey = targetKey;
    tracker.edges.clear();
    if (targetKey) {
      for (const src of sources) tracker.edges.set(`${src.key}->${targetKey}`, makeEdgeAnim(now, settled));
    }
  };

  if (!tracker.baselineCaptured) {
    const earlyUserChoice = !hydrated
      && tracker.openingTargetKey !== undefined
      && targetKey !== null
      && targetKey !== tracker.openingTargetKey;
    if (earlyUserChoice) {
      tracker.baselineCaptured = true;
      resetAll(false);
    } else if (hydrated && (!loadingOptions || targetKey !== null)) {
      tracker.baselineCaptured = true;
      resetAll(true);
    } else {
      tracker.lastTargetKey = targetKey;
      if (targetKey) {
        for (const src of sources) {
          const edgeKey = `${src.key}->${targetKey}`;
          if (!tracker.edges.has(edgeKey)) tracker.edges.set(edgeKey, makeEdgeAnim(now, true));
        }
      }
    }
    return;
  }

  if (!targetKey) {
    tracker.lastTargetKey = null;
    tracker.edges.clear();
  } else if (targetKey !== tracker.lastTargetKey) {
    resetAll(false);
  } else {
    const activeKeys = new Set(sources.map(src => `${src.key}->${targetKey}`));
    for (const key of [...tracker.edges.keys()]) {
      if (!activeKeys.has(key)) tracker.edges.delete(key);
    }
    for (const src of sources) {
      const edgeKey = `${src.key}->${targetKey}`;
      if (!tracker.edges.has(edgeKey)) tracker.edges.set(edgeKey, makeEdgeAnim(now, false));
    }
  }
}

function flashArrivalTargets(link: ActiveRenderLink) {
  if (link.bridge.card) triggerArrival(link.bridge.card);
  if (link.sidebarMirrorRow && link.sidebarMirrorRow !== link.bridge.card) {
    triggerArrival(link.sidebarMirrorRow);
  }
}

export function FlowMotion({ transferKey, hydrated, loadingOptions, sources, target, layoutKey }: Props) {
  const idPrefix = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const trackerRef = useRef<AnimTracker>({
    transferKey: -1,
    openingTargetKey: undefined,
    baselineCaptured: false,
    lastTargetKey: null,
    edges: new Map(),
  });

  useLayoutEffect(() => {
    syncTracker(trackerRef.current, transferKey, hydrated, loadingOptions, sources, target?.key ?? null);

    const svg = svgRef.current;
    const board = svg?.parentElement;
    if (!svg || !board) return;

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    const activeLinks: ActiveRenderLink[] = [];

    function stepLinks(now: number): boolean {
      let needsNextFrame = false;
      for (const item of activeLinks) {
        const { anim, bridge, tipCap } = item;
        if (!anim.settled) {
          const age = now - anim.bornAt;
          if (age < GROW_MS) {
            needsNextFrame = true;
            const t = Math.max(0, Math.min(1, age / GROW_MS));
            const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            const curDist = bridge.len * eased;

            bridge.path.removeAttribute("marker-end");
            bridge.path.setAttribute("stroke-dasharray", `${curDist} ${bridge.len * 2}`);
            bridge.path.setAttribute("stroke-dashoffset", "0");
            bridge.path.setAttribute("stroke-opacity", "0.92");

            const pt = bridge.path.getPointAtLength(curDist);
            tipCap.setAttribute("cx", String(pt.x));
            tipCap.setAttribute("cy", String(pt.y));
            tipCap.setAttribute("opacity", "1");

            bridge.orb.setAttribute("opacity", "0");
            bridge.halo.setAttribute("opacity", "0");
            bridge.tailPath.setAttribute("opacity", "0");
            continue;
          }
          anim.settled = true;
          anim.steadyStartAt = now + BEAT_MS;
          anim.lastCycle = -1;
          applySettledWire(item);
          flashArrivalTargets(item);
        }

        needsNextFrame = true;
        if (now < anim.steadyStartAt) {
          bridge.orb.setAttribute("opacity", "0");
          bridge.halo.setAttribute("opacity", "0");
          bridge.tailPath.setAttribute("opacity", "0");
          continue;
        }

        bridge.lastCycle = anim.lastCycle;
        const arrived = advanceBridge(bridge, now - anim.steadyStartAt);
        anim.lastCycle = bridge.lastCycle;
        if (arrived) flashArrivalTargets(item);
      }
      return needsNextFrame;
    }

    function tick(now: number) {
      frame = stepLinks(now) ? requestAnimationFrame(tick) : 0;
    }

    const observer = new ResizeObserver(draw);
    const observedEndpoints = new Set<Element>();

    function syncObservedEndpoints(next: Set<Element>) {
      for (const el of observedEndpoints) {
        if (!next.has(el)) {
          observer.unobserve(el);
          observedEndpoints.delete(el);
        }
      }
      for (const el of next) {
        if (!observedEndpoints.has(el)) {
          observedEndpoints.add(el);
          observer.observe(el);
        }
      }
    }

    function draw() {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      activeLinks.length = 0;
      svg!.replaceChildren();
      if (svg!.style.width) {
        svg!.style.width = "";
        svg!.style.height = "";
      }
      if (!target || !sources.length || document.hidden) {
        syncObservedEndpoints(new Set());
        return;
      }

      if (board!.scrollWidth > board!.clientWidth || board!.scrollHeight > board!.clientHeight) {
        svg!.style.width = `${board!.scrollWidth}px`;
        svg!.style.height = `${board!.scrollHeight}px`;
      }
      const box = svg!.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;

      const inspector = board!.querySelector<HTMLElement>(".session-inspector");
      const inspectorRect = inspector?.getBoundingClientRect() ?? box;

      // Resolve Target Endpoint
      let targetEp: ResolvedEndpoint | null = null;
      if (target.isSlot) {
        const slotEl = board!.querySelector<HTMLElement>(
          `.flow-extras .flow-slot[data-route-value="${CSS.escape(target.value)}"]`,
        );
        const rect = slotEl && clampRightEndpoint(slotEl, inspectorRect);
        if (slotEl && rect) targetEp = { el: slotEl, rect, pane: "right", isSlot: true, card: slotEl };
      } else if (target.onRightMap) {
        const peerEl =
          board!.querySelector<HTMLElement>(`.flow-side .flow-node[data-route-value="${CSS.escape(target.value)}"]`)
          ?? (target.memberId
            ? board!.querySelector<HTMLElement>(`.flow-side .flow-node[data-member-id="${CSS.escape(target.memberId)}"]`)
            : null)
          ?? (target.sessionId
            ? board!.querySelector<HTMLElement>(
                `.flow-side .flow-node[data-provider="${CSS.escape(target.provider)}"][data-session-id="${CSS.escape(target.sessionId)}"]`,
              )
            : null);
        const rect = peerEl && clampRightEndpoint(peerEl, inspectorRect);
        if (peerEl && rect) targetEp = { el: peerEl, rect, pane: "right", card: peerEl };
      } else {
        const targetAnchorKey = `${target.provider}:${target.sessionId ?? target.value}`;
        targetEp = resolveSidebarEndpoint(board!, "target", targetAnchorKey, target.provider, target.sessionId, target.value);
      }
      if (!targetEp) return;

      const centerEl = board!.querySelector<HTMLElement>(".flow-center");
      const centerRect = centerEl ? centerEl.getBoundingClientRect() : null;
      const extraY = board!.querySelector<HTMLElement>(".flow-extras")?.getBoundingClientRect().top;
      const sidebarMirrorRow = targetEp.pane === "right"
        ? board!.querySelector<HTMLElement>(".stream-scroll .stream-row[data-target=true]")
        : null;

      const defs = document.createElementNS(SVG_NS, "defs");
      const layer = document.createElementNS(SVG_NS, "g");
      // Attach to the live SVG upfront so path.getTotalLength() never runs on a detached node.
      svg!.append(defs, layer);

      const nextEndpoints = new Set<Element>();
      const trackEndpoint = (el: Element | null) => {
        if (el) nextEndpoints.add(el);
      };
      trackEndpoint(targetEp.el);
      trackEndpoint(centerEl);

      const arrowId = `${idPrefix}-arrow-target`;
      const marker = document.createElementNS(SVG_NS, "marker");
      marker.setAttribute("id", arrowId);
      marker.setAttribute("viewBox", "0 0 10 10");
      marker.setAttribute("refX", "8.2");
      marker.setAttribute("refY", "5");
      marker.setAttribute("markerUnits", "userSpaceOnUse");
      marker.setAttribute("markerWidth", "9.5");
      marker.setAttribute("markerHeight", "9.5");
      marker.setAttribute("orient", "auto");
      const markerPath = document.createElementNS(SVG_NS, "path");
      markerPath.setAttribute("d", "M 1 1.5 L 9 5 L 1 8.5 L 2.8 5 z");
      markerPath.setAttribute("fill", TARGET_INK);
      markerPath.setAttribute("fill-opacity", "0.95");
      marker.appendChild(markerPath);
      defs.appendChild(marker);
      const arrowUrl = `url(#${arrowId})`;

      let leftToLeftCount = 0;
      const reducedMotion = motion.matches;

      sources.forEach((src, idx) => {
        let srcEp: ResolvedEndpoint | null = null;
        if (src.isCenter) {
          const rect = centerEl && clampRightEndpoint(centerEl, inspectorRect);
          if (centerEl && rect) srcEp = { el: centerEl, rect, pane: "right", card: centerEl };
        } else if (src.onRightMap) {
          const peerEl = board!.querySelector<HTMLElement>(
            `.flow-side .flow-node[data-provider="${CSS.escape(src.provider)}"][data-session-id="${CSS.escape(src.sessionId)}"]`,
          );
          const rect = peerEl && clampRightEndpoint(peerEl, inspectorRect);
          if (peerEl && rect) srcEp = { el: peerEl, rect, pane: "right", card: peerEl };
        } else {
          srcEp = resolveSidebarEndpoint(board!, "source", src.key, src.provider, src.sessionId);
        }
        if (!srcEp || srcEp.el === targetEp!.el) return;
        trackEndpoint(srcEp.el);

        const arcIdx = srcEp.pane === "left" && targetEp!.pane === "left" ? leftToLeftCount++ : 0;
        const curve = buildRoute(srcEp, targetEp!, box, centerRect, extraY, arcIdx);
        const srcInk = readInk(srcEp.el);

        const gradId = `${idPrefix}-grad-${idx}`;
        const grad = document.createElementNS(SVG_NS, "linearGradient");
        grad.setAttribute("id", gradId);
        grad.setAttribute("gradientUnits", "userSpaceOnUse");
        grad.setAttribute("x1", String(curve.x1));
        grad.setAttribute("y1", String(curve.y1));
        grad.setAttribute("x2", String(curve.x2));
        grad.setAttribute("y2", String(curve.y2));
        const stop1 = document.createElementNS(SVG_NS, "stop");
        stop1.setAttribute("offset", "0%");
        stop1.setAttribute("stop-color", srcInk);
        const stop2 = document.createElementNS(SVG_NS, "stop");
        stop2.setAttribute("offset", "100%");
        stop2.setAttribute("stop-color", TARGET_INK);
        grad.append(stop1, stop2);
        defs.appendChild(grad);

        const group = document.createElementNS(SVG_NS, "g");

        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("d", curve.d);
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", `url(#${gradId})`);
        path.setAttribute("stroke-width", "2.4");
        path.setAttribute("stroke-linecap", "round");
        group.appendChild(path);

        const startDot = document.createElementNS(SVG_NS, "circle");
        startDot.setAttribute("cx", String(curve.x1));
        startDot.setAttribute("cy", String(curve.y1));
        startDot.setAttribute("r", "3.3");
        startDot.setAttribute("fill", srcInk);
        startDot.setAttribute("stroke", "var(--card)");
        startDot.setAttribute("stroke-width", "1.5");
        group.appendChild(startDot);

        const tipCap = document.createElementNS(SVG_NS, "circle");
        tipCap.setAttribute("r", "3.1");
        tipCap.setAttribute("fill", TARGET_INK);
        tipCap.setAttribute("opacity", "0");
        group.appendChild(tipCap);

        const tailPath = document.createElementNS(SVG_NS, "path");
        tailPath.setAttribute("d", curve.d);
        tailPath.setAttribute("fill", "none");
        tailPath.setAttribute("stroke", `url(#${gradId})`);
        tailPath.setAttribute("stroke-width", "3.4");
        tailPath.setAttribute("stroke-linecap", "round");
        tailPath.setAttribute("opacity", "0");
        group.appendChild(tailPath);

        const halo = document.createElementNS(SVG_NS, "circle");
        halo.setAttribute("r", "8.5");
        halo.setAttribute("fill", TARGET_INK);
        halo.setAttribute("opacity", "0");
        group.appendChild(halo);

        const orb = document.createElementNS(SVG_NS, "circle");
        orb.setAttribute("r", "4.2");
        orb.setAttribute("fill", "#ffffff");
        orb.setAttribute("stroke", TARGET_INK);
        orb.setAttribute("stroke-width", "2.2");
        orb.setAttribute("opacity", "0");
        group.appendChild(orb);

        layer.appendChild(group);

        const edgeKey = `${src.key}->${target.key}`;
        let anim = trackerRef.current.edges.get(edgeKey);
        if (!anim) {
          const tNow = performance.now();
          anim = { bornAt: tNow, settled: true, lastCycle: -1, steadyStartAt: tNow };
          trackerRef.current.edges.set(edgeKey, anim);
        }

        const renderLink: ActiveRenderLink = {
          anim,
          tipCap,
          dashed: target.dashed,
          arrowUrl,
          sidebarMirrorRow,
          bridge: {
            path,
            tailPath,
            halo,
            orb,
            len: path.getTotalLength(),
            card: targetEp!.card,
            lastCycle: anim.lastCycle,
            phaseOffset: idx * 0.18,
            orbAlphaScale: 1,
            haloAlphaScale: 0.3,
            tailAlphaScale: 0.88,
          },
        };

        if (reducedMotion) {
          anim.settled = true;
          applySettledWire(renderLink);
          return;
        }
        if (anim.settled) {
          applySettledWire(renderLink);
        }
        activeLinks.push(renderLink);
      });

      syncObservedEndpoints(nextEndpoints);
      if (activeLinks.length > 0 && stepLinks(performance.now())) {
        frame = requestAnimationFrame(tick);
      }
    }

    observer.observe(board);
    for (const child of board.querySelectorAll(
      ".session-stream, .group-headings, .fold-bar, .stream-scroll, .session-inspector, .inspector-head, .flow-graph, .flow-stage",
    )) {
      observer.observe(child);
    }
    board.addEventListener("scroll", draw, true);
    window.addEventListener("resize", draw);
    motion.addEventListener("change", draw);
    document.addEventListener("visibilitychange", draw);
    draw();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      board.removeEventListener("scroll", draw, true);
      window.removeEventListener("resize", draw);
      motion.removeEventListener("change", draw);
      document.removeEventListener("visibilitychange", draw);
    };
  }, [transferKey, hydrated, loadingOptions, layoutKey]);

  return <svg className="flow-motion" ref={svgRef} aria-hidden="true"/>;
}
