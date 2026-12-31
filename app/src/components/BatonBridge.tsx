import { advanceBridge, triggerArrival, type BridgeLink } from "../lib/bridgeMotion";
import { workspaceContentTop } from "../lib/workspaceViewport";
import { useEffect, useId, useRef, type RefObject } from "react";
import { edgeConnectsSession, edgeMatchesPair, providers, type BatonEdge, type Provider } from "../lib/board";

export interface BatonOrigin {
  groupId: string;
  column: number;
  id: string;
  edges?: BatonEdge[];
}

export interface TransferBridge {
  source: { provider: Provider; id: string; memberId?: string | null };
  target?: { provider: Provider; value: string; sessionId?: string | null; memberId?: string | null; dashed?: boolean };
  hover?: { provider: Provider; value: string; sessionId?: string | null; memberId?: string | null };
  lost?: boolean;
  edges?: BatonEdge[];
}

interface Props {
  containerRef: RefObject<HTMLDivElement | null>;
  boardRef: RefObject<HTMLDivElement | null>;
  origin?: BatonOrigin;
  transfer?: TransferBridge;
  layoutKey: string;
}

interface MaskRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function readInk(element: Element | null, fallback = "#4373b7") {
  if (!element) return fallback;
  const ink = getComputedStyle(element).getPropertyValue("--ink").trim();
  return ink || fallback;
}

function getColumnViewportBounds(column: Element, board: HTMLElement, bounds: DOMRect): { top: number; bottom: number } | null {
  const scroll = column.querySelector<HTMLElement>(".scroll");
  const heading = column.querySelector<HTMLElement>(".column-heading");
  if (!scroll || !heading) return null;
  const scrollStyle = getComputedStyle(scroll);
  const usesColumnScroll = scrollStyle.overflowY === "auto" || scrollStyle.overflowY === "scroll";
  const viewport = usesColumnScroll ? scroll.getBoundingClientRect() : board.getBoundingClientRect();
  const top = workspaceContentTop(column, Math.max(bounds.top, viewport.top, heading.getBoundingClientRect().bottom));
  const bottom = Math.min(bounds.bottom, viewport.bottom);
  return { top, bottom };
}

function isElementCenterVisible(element: HTMLElement, board: HTMLElement, bounds: DOMRect): boolean {
  const column = element.closest(".column");
  if (!column) return false;
  const vp = getColumnViewportBounds(column, board, bounds);
  if (!vp) return false;
  const rect = element.getBoundingClientRect();
  if (!rect.height) return false;
  const center = rect.top + rect.height / 2;
  return center >= vp.top && center < vp.bottom;
}

interface BoardEndpoint {
  rect: DOMRect;
  direction?: "↑" | "↓";
}

function boardEndpoint(card: HTMLElement, board: HTMLElement, bounds: DOMRect): BoardEndpoint | null {
  const column = card.closest(".column");
  const viewport = column && getColumnViewportBounds(column, board, bounds);
  const rect = card.getBoundingClientRect();
  if (!viewport || !rect.height || viewport.bottom <= viewport.top) return null;
  const center = rect.top + rect.height / 2;
  if (center >= viewport.top && center < viewport.bottom) return { rect };

  const above = center < viewport.top;
  const width = Math.min(rect.width, 96);
  const height = 22;
  return {
    rect: new DOMRect(rect.left + (rect.width - width) / 2,
      above ? viewport.top + 4 : viewport.bottom - height - 4, width, height),
    direction: above ? "↑" : "↓",
  };
}

function buildCurve(
  originRect: DOMRect,
  targetRect: DOMRect,
  wrapRect: DOMRect,
  originCol: number,
  targetCol: number,
  sameColIndex = 0,
) {
  if (originCol === targetCol) {
    const bowLeft = originCol === providers.length - 1;
    const x1 = (bowLeft ? originRect.left : originRect.right) - wrapRect.left;
    const y1 = originRect.top + originRect.height * 0.5 - wrapRect.top;
    const x2 = (bowLeft ? targetRect.left : targetRect.right) - wrapRect.left;
    const y2 = targetRect.top + targetRect.height * 0.5 - wrapRect.top;
    const bulge = (28 + sameColIndex * 14) * (bowLeft ? -1 : 1);
    const cx1 = x1 + bulge;
    const cy1 = y1;
    const cx2 = x2 + bulge;
    const cy2 = y2;
    return {
      d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
      x1, y1, x2, y2, cx1, cy1, cx2, cy2,
    };
  }

  const goingRight = targetCol > originCol;
  const x1 = (goingRight ? originRect.right : originRect.left) - wrapRect.left;
  const y1 = originRect.top + originRect.height * 0.5 - wrapRect.top;
  const x2 = (goingRight ? targetRect.left : targetRect.right) - wrapRect.left;
  const y2 = targetRect.top + targetRect.height * 0.5 - wrapRect.top;

  const spansColumns = Math.abs(targetCol - originCol) > 1;
  const dx = Math.abs(x2 - x1);
  const cOffset = Math.max(38, dx * (spansColumns ? 0.34 : 0.45));
  const sag = spansColumns ? (y1 < wrapRect.height * 0.45 ? 30 : -30) : 0;
  const cx1 = goingRight ? x1 + cOffset : x1 - cOffset;
  const cy1 = y1 + sag;
  const cx2 = goingRight ? x2 - cOffset : x2 + cOffset;
  const cy2 = y2 + sag;
  return {
    d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
    x1, y1, x2, y2, cx1, cy1, cx2, cy2,
  };
}

function makeArrowMarker(defs: SVGDefsElement, id: string, color: string) {
  const marker = document.createElementNS(SVG_NS, "marker");
  marker.setAttribute("id", id);
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "7.5");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "6");
  marker.setAttribute("markerHeight", "6");
  marker.setAttribute("orient", "auto-start-reverse");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M 1 1.5 L 8.5 5 L 1 8.5 z");
  path.setAttribute("fill", color);
  marker.appendChild(path);
  defs.appendChild(marker);
}

function makeEdgeArrowMarker(
  defs: SVGDefsElement,
  id: string,
  color: string,
  size: number,
  opacity: number,
) {
  const marker = document.createElementNS(SVG_NS, "marker");
  marker.setAttribute("id", id);
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "8.5");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerUnits", "userSpaceOnUse");
  marker.setAttribute("markerWidth", String(size));
  marker.setAttribute("markerHeight", String(size));
  marker.setAttribute("orient", "auto");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M 1 1.5 L 9 5 L 1 8.5 L 2.8 5 z");
  path.setAttribute("fill", color);
  path.setAttribute("fill-opacity", String(opacity));
  marker.appendChild(path);
  defs.appendChild(marker);
}

function edgesSignature(edges: BatonEdge[] | undefined): string {
  if (edges === undefined) return "legacy";
  return edges
    .map(e => `${e.fromMemberId}:${e.fromProvider}:${e.fromId ?? ""}>${e.toMemberId}:${e.toProvider}:${e.toId ?? ""}:${e.confirmed ? 1 : 0}`)
    .join("|");
}

export function BatonBridge({ containerRef, boardRef, origin, transfer, layoutKey }: Props) {
  const idPrefix = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const originEdgesRef = useRef(origin?.edges);
  const transferEdgesRef = useRef(transfer?.edges);
  originEdgesRef.current = origin?.edges;
  transferEdgesRef.current = transfer?.edges;
  const originEdgesKey = edgesSignature(origin?.edges);
  const transferEdgesKey = edgesSignature(transfer?.edges);

  useEffect(() => {
    const svg = svgRef.current;
    const container = containerRef.current;
    const board = boardRef.current;
    if (!svg || !container || !board) return;

    let rafId: number | null = null;
    let scheduleId: number | null = null;

    function stopLoop() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    }

    function clearSvg() {
      stopLoop();
      svg?.replaceChildren();
      board?.querySelectorAll(".impact-flash").forEach(el => el.classList.remove("impact-flash"));
    }

    function draw() {
      clearSvg();
      if (!svg || !container || !board || document.hidden) return;
      if (!origin && !transfer) return;

      const wrapRect = container.getBoundingClientRect();
      if (wrapRect.width <= 0 || wrapRect.height <= 0) return;

      const defs = document.createElementNS(SVG_NS, "defs");
      const layer = document.createElementNS(SVG_NS, "g");
      const links: BridgeLink[] = [];
      let minLinkY = Infinity;
      let maxLinkY = -Infinity;
      let hasAnyPath = false;

      const trackY = (curve: ReturnType<typeof buildCurve>) => {
        minLinkY = Math.min(minLinkY, curve.y1, curve.y2, curve.cy1, curve.cy2) - 14;
        maxLinkY = Math.max(maxLinkY, curve.y1, curve.y2, curve.cy1, curve.cy2) + 14;
      };

      const makeGrad = (id: string, curve: ReturnType<typeof buildCurve>, color1: string, color2: string) => {
        const grad = document.createElementNS(SVG_NS, "linearGradient");
        grad.setAttribute("id", id);
        grad.setAttribute("gradientUnits", "userSpaceOnUse");
        grad.setAttribute("x1", String(curve.x1));
        grad.setAttribute("y1", String(curve.y1));
        grad.setAttribute("x2", String(curve.x2));
        grad.setAttribute("y2", String(curve.y2));
        const stop1 = document.createElementNS(SVG_NS, "stop");
        stop1.setAttribute("offset", "0%");
        stop1.setAttribute("stop-color", color1);
        const stop2 = document.createElementNS(SVG_NS, "stop");
        stop2.setAttribute("offset", "100%");
        stop2.setAttribute("stop-color", color2);
        grad.append(stop1, stop2);
        defs.appendChild(grad);
      };

      if (transfer) {
        const srcCol = providers.indexOf(transfer.source.provider);
        const srcCard = board.querySelector<HTMLElement>(
          `.card[data-provider="${CSS.escape(transfer.source.provider)}"][data-id="${CSS.escape(transfer.source.id)}"]`,
        );
        const srcAnchor = board.querySelector<HTMLElement>(
          `.offscreen-anchor[data-anchor-role="source"][data-provider="${CSS.escape(transfer.source.provider)}"]`,
        );
        const srcVisible = srcCard && isElementCenterVisible(srcCard, board, wrapRect);
        const srcEl = srcVisible ? srcCard : srcAnchor;
        if (!srcEl) return;

        const srcRect = srcEl.getBoundingClientRect();
        const srcInk = readInk(srcEl);
        const targetInk = "#2da677";
        const arrowTargetId = `${idPrefix}-arrow-target`;
        const arrowHoverId = `${idPrefix}-arrow-hover`;
        makeArrowMarker(defs, arrowTargetId, targetInk);
        makeArrowMarker(defs, arrowHoverId, srcInk);

        // Layer 1: Existing linked group members (direct message edges)
        const sameColGroupCounts = new Map<number, number>();
        const nextSameColGroupIdx = (col: number) => {
          const next = (sameColGroupCounts.get(col) ?? 0) + 1;
          sameColGroupCounts.set(col, next);
          return next;
        };
        const transferEdges = transferEdgesRef.current;
        if (transferEdges !== undefined) {
          const resolveEdgeEndpoint = (provider: Provider, sessionId: string | undefined, memberId: string): HTMLElement | null => {
            if (
              provider === transfer.source.provider
              && ((sessionId && sessionId === transfer.source.id)
                || (transfer.source.memberId && memberId === transfer.source.memberId))
            ) {
              return srcEl;
            }
            if (sessionId) {
              const cardEl = board.querySelector<HTMLElement>(
                `.card[data-provider="${CSS.escape(provider)}"][data-id="${CSS.escape(sessionId)}"]`,
              );
              if (cardEl && isElementCenterVisible(cardEl, board, wrapRect)) return cardEl;
            }
            const slotEl = board.querySelector<HTMLElement>(
              `.transfer-slot[data-group-slot="true"][data-member-id="${CSS.escape(memberId)}"]`,
            );
            if (slotEl && isElementCenterVisible(slotEl, board, wrapRect)) return slotEl;
            return null;
          };

          transferEdges.forEach((edge, idx) => {
            if (
              transfer.target
              && edgeMatchesPair(
                edge,
                { provider: transfer.source.provider, id: transfer.source.id, memberId: transfer.source.memberId },
                { provider: transfer.target.provider, id: transfer.target.sessionId, memberId: transfer.target.memberId },
              )
            ) {
              return;
            }
            const fromEl = resolveEdgeEndpoint(edge.fromProvider, edge.fromId, edge.fromMemberId);
            const toEl = resolveEdgeEndpoint(edge.toProvider, edge.toId, edge.toMemberId);
            if (!fromEl || !toEl || fromEl === toEl) return;

            const fromCol = providers.indexOf(edge.fromProvider);
            const toCol = providers.indexOf(edge.toProvider);
            if (fromCol < 0 || toCol < 0) return;
            const fromRect = fromEl.getBoundingClientRect();
            const toRect = toEl.getBoundingClientRect();
            const fromInk = readInk(fromEl);
            const toInk = readInk(toEl);
            const curve = buildCurve(
              fromRect,
              toRect,
              wrapRect,
              fromCol,
              toCol,
              fromCol === toCol ? nextSameColGroupIdx(fromCol) : 0,
            );
            trackY(curve);
            const gradId = `${idPrefix}-tgrp-${idx}`;
            const arrowId = `${idPrefix}-tgrp-arrow-${idx}`;
            makeGrad(gradId, curve, fromInk, toInk);
            makeEdgeArrowMarker(defs, arrowId, toInk, 8, 0.45);

            const path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("d", curve.d);
            path.setAttribute("class", "bridge-edge");
            path.setAttribute("stroke", `url(#${gradId})`);
            path.setAttribute("stroke-width", "1.25");
            path.setAttribute("stroke-opacity", "0.34");
            path.setAttribute("marker-end", `url(#${arrowId})`);
            if (!edge.confirmed || fromEl.classList.contains("transfer-slot") || toEl.classList.contains("transfer-slot")) {
              path.setAttribute("stroke-dasharray", "4 4");
            }
            layer.appendChild(path);
            hasAnyPath = true;
          });
        } else {
          const groupPartners = [
            ...board.querySelectorAll<HTMLElement>('.card[data-role="true"]:not([data-source="true"]):not([data-target="true"])'),
            ...board.querySelectorAll<HTMLElement>('.transfer-slot[data-group-slot="true"]:not([data-target="true"])'),
          ];
          groupPartners.forEach((pEl, idx) => {
            if (!isElementCenterVisible(pEl, board, wrapRect)) return;
            const pCol = Number(pEl.dataset.col);
            if (!Number.isFinite(pCol)) return;
            const pRect = pEl.getBoundingClientRect();
            const pInk = readInk(pEl);
            const curve = buildCurve(srcRect, pRect, wrapRect, srcCol, pCol, pCol === srcCol ? nextSameColGroupIdx(srcCol) : 0);
            trackY(curve);
            const gradId = `${idPrefix}-tgrp-${idx}`;
            makeGrad(gradId, curve, srcInk, pInk);

            const path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("d", curve.d);
            path.setAttribute("class", "bridge-micro");
            path.setAttribute("stroke", `url(#${gradId})`);
            path.setAttribute("stroke-opacity", "0.38");
            if (pEl.classList.contains("transfer-slot")) {
              path.setAttribute("stroke-dasharray", "4 4");
            }
            layer.appendChild(path);

            const dot = document.createElementNS(SVG_NS, "circle");
            dot.setAttribute("cx", String(curve.x2));
            dot.setAttribute("cy", String(curve.y2));
            dot.setAttribute("r", "2.8");
            dot.setAttribute("fill", pInk);
            dot.setAttribute("opacity", "0.65");
            layer.appendChild(dot);
            hasAnyPath = true;
          });
        }

        // Layer 2: Broken dangling wire when restored draft target is lost
        if (transfer.lost && !transfer.target) {
          const bowLeft = srcCol === providers.length - 1;
          const x1 = (bowLeft ? srcRect.left : srcRect.right) - wrapRect.left;
          const y1 = srcRect.top + srcRect.height * 0.5 - wrapRect.top;
          const x2 = x1 + (bowLeft ? -52 : 52);
          const y2 = y1 - 16;
          minLinkY = Math.min(minLinkY, y1, y2) - 16;
          maxLinkY = Math.max(maxLinkY, y1, y2) + 16;

          const errColor = getComputedStyle(document.documentElement).getPropertyValue("--status-error").trim() || "#c62828";
          const broken = document.createElementNS(SVG_NS, "path");
          broken.setAttribute("d", `M ${x1} ${y1} Q ${x1 + (bowLeft ? -24 : 24)} ${y1 - 2}, ${x2} ${y2}`);
          broken.setAttribute("fill", "none");
          broken.setAttribute("stroke", errColor);
          broken.setAttribute("stroke-width", "2.2");
          broken.setAttribute("stroke-dasharray", "5 5");
          broken.setAttribute("class", "bridge-broken");
          layer.appendChild(broken);

          const badge = document.createElementNS(SVG_NS, "circle");
          badge.setAttribute("cx", String(x2));
          badge.setAttribute("cy", String(y2));
          badge.setAttribute("r", "10");
          badge.setAttribute("fill", errColor);
          layer.appendChild(badge);

          const label = document.createElementNS(SVG_NS, "text");
          label.setAttribute("x", String(x2));
          label.setAttribute("y", String(y2 + 4));
          label.setAttribute("text-anchor", "middle");
          label.setAttribute("fill", "#ffffff");
          label.setAttribute("font-size", "12");
          label.setAttribute("font-weight", "700");
          label.textContent = "?";
          layer.appendChild(label);
          hasAnyPath = true;
        }

        const findTargetElement = (spec: { provider: Provider; value: string; sessionId?: string | null }, allowAnchor: boolean) => {
          const slotEl = board.querySelector<HTMLElement>(
            `.transfer-slot[data-route-value="${CSS.escape(spec.value)}"]`,
          );
          if (slotEl && isElementCenterVisible(slotEl, board, wrapRect)) return { el: slotEl, card: slotEl };
          if (spec.sessionId) {
            const cardEl = board.querySelector<HTMLElement>(
              `.card[data-provider="${CSS.escape(spec.provider)}"][data-id="${CSS.escape(spec.sessionId)}"]`,
            );
            if (cardEl && isElementCenterVisible(cardEl, board, wrapRect)) return { el: cardEl, card: cardEl };
          }
          if (allowAnchor) {
            const anchorEl = board.querySelector<HTMLElement>(
              `.offscreen-anchor[data-anchor-role="target"][data-provider="${CSS.escape(spec.provider)}"]`,
            );
            if (anchorEl) return { el: anchorEl, card: null };
          }
          return null;
        };

        // Layer 3: Hover preview wire (dashed, does not change selected target)
        if (transfer.hover && transfer.hover.value !== transfer.target?.value) {
          const foundHover = findTargetElement(transfer.hover, false);
          if (foundHover) {
            const hCol = providers.indexOf(transfer.hover.provider);
            const curve = buildCurve(
              srcRect,
              foundHover.el.getBoundingClientRect(),
              wrapRect,
              srcCol,
              hCol,
              hCol === srcCol ? (sameColGroupCounts.get(srcCol) ?? 0) + 2 : 0,
            );
            trackY(curve);
            const hPath = document.createElementNS(SVG_NS, "path");
            hPath.setAttribute("d", curve.d);
            hPath.setAttribute("fill", "none");
            hPath.setAttribute("stroke", srcInk);
            hPath.setAttribute("stroke-width", "1.75");
            hPath.setAttribute("stroke-dasharray", "5 5");
            hPath.setAttribute("opacity", "0.58");
            hPath.setAttribute("marker-end", `url(#${arrowHoverId})`);
            layer.appendChild(hPath);
            hasAnyPath = true;
          }
        }

        // Layer 4: Primary active transfer target wire with animated orb
        if (transfer.target) {
          const foundTarget = findTargetElement(transfer.target, true);
          if (foundTarget) {
            const dstCol = providers.indexOf(transfer.target.provider);
            board.querySelectorAll<HTMLElement>('.card[data-source="true"]').forEach(extra => {
              if (extra === srcCard || !isElementCenterVisible(extra, board, wrapRect)) return;
              const curve = buildCurve(extra.getBoundingClientRect(), foundTarget.el.getBoundingClientRect(),
                wrapRect, Number(extra.dataset.col), dstCol, 1);
              trackY(curve);
              const path = document.createElementNS(SVG_NS, "path");
              path.setAttribute("d", curve.d);
              path.setAttribute("fill", "none");
              path.setAttribute("stroke", readInk(extra));
              path.setAttribute("stroke-width", "2");
              path.setAttribute("opacity", "0.7");
              path.setAttribute("marker-end", `url(#${arrowTargetId})`);
              layer.appendChild(path);
            });
            const curve = buildCurve(srcRect, foundTarget.el.getBoundingClientRect(), wrapRect, srcCol, dstCol, 0);
            trackY(curve);
            const gradId = `${idPrefix}-active-grad`;
            makeGrad(gradId, curve, srcInk, targetInk);

            const group = document.createElementNS(SVG_NS, "g");
            const path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("d", curve.d);
            path.setAttribute("fill", "none");
            path.setAttribute("stroke", `url(#${gradId})`);
            path.setAttribute("stroke-width", "2.4");
            path.setAttribute("opacity", transfer.target.dashed ? "0.78" : "0.48");
            if (transfer.target.dashed) path.setAttribute("stroke-dasharray", "6 5");
            path.setAttribute("marker-end", `url(#${arrowTargetId})`);
            group.appendChild(path);

            const startDot = document.createElementNS(SVG_NS, "circle");
            startDot.setAttribute("cx", String(curve.x1));
            startDot.setAttribute("cy", String(curve.y1));
            startDot.setAttribute("r", "3.4");
            startDot.setAttribute("fill", srcInk);
            startDot.setAttribute("stroke", "var(--card)");
            startDot.setAttribute("stroke-width", "1.5");
            group.appendChild(startDot);

            const tailPath = document.createElementNS(SVG_NS, "path");
            tailPath.setAttribute("d", curve.d);
            tailPath.setAttribute("fill", "none");
            tailPath.setAttribute("stroke", `url(#${gradId})`);
            tailPath.setAttribute("stroke-width", "3.4");
            tailPath.setAttribute("stroke-linecap", "round");
            group.appendChild(tailPath);

            const halo = document.createElementNS(SVG_NS, "circle");
            halo.setAttribute("r", "8.5");
            halo.setAttribute("fill", targetInk);
            halo.setAttribute("opacity", "0.3");
            group.appendChild(halo);

            const orb = document.createElementNS(SVG_NS, "circle");
            orb.setAttribute("r", "4.2");
            orb.setAttribute("fill", "#ffffff");
            orb.setAttribute("stroke", targetInk);
            orb.setAttribute("stroke-width", "2.2");
            group.appendChild(orb);

            layer.appendChild(group);
            links.push({
              path,
              tailPath,
              orb,
              halo,
              card: foundTarget.card,
              len: 0,
              lastCycle: -1,
              phaseOffset: 0,
              orbAlphaScale: 1,
              haloAlphaScale: 0.3,
              tailAlphaScale: 0.85,
            });
            hasAnyPath = true;
          }
        }
      } else if (origin) {
        const originProvider: Provider | undefined = providers[origin.column];
        if (!originProvider) return;

        const markers = document.createElementNS(SVG_NS, "g");
        const marked = new Set<string>();
        const markEndpoint = (endpoint: BoardEndpoint, provider: Provider, ink: string) => {
          if (!endpoint.direction) return;
          const label = `${endpoint.direction} ${provider}`;
          if (marked.has(label)) return;
          marked.add(label);
          const marker = document.createElementNS(SVG_NS, "foreignObject");
          marker.setAttribute("x", String(endpoint.rect.left - wrapRect.left));
          marker.setAttribute("y", String(endpoint.rect.top - wrapRect.top));
          marker.setAttribute("width", String(endpoint.rect.width));
          marker.setAttribute("height", String(endpoint.rect.height));
          const pill = document.createElement("div");
          pill.className = "bridge-boundary-label";
          pill.style.color = ink;
          pill.textContent = label;
          marker.appendChild(pill);
          markers.appendChild(marker);
        };

        const originEdges = originEdgesRef.current;
        if (originEdges !== undefined) {
          interface DrawableEdge {
            edge: BatonEdge;
            fromCard: HTMLElement;
            toCard: HTMLElement;
            fromCol: number;
            toCol: number;
            from: BoardEndpoint;
            to: BoardEndpoint;
            isDirect: boolean;
          }

          const drawable: DrawableEdge[] = [];
          for (const edge of originEdges) {
            if (!edge.fromId || !edge.toId) continue;
            const fromCol = providers.indexOf(edge.fromProvider);
            const toCol = providers.indexOf(edge.toProvider);
            if (fromCol < 0 || toCol < 0) continue;
            const fromCard = board.querySelector<HTMLElement>(
              `.card[data-provider="${CSS.escape(edge.fromProvider)}"][data-id="${CSS.escape(edge.fromId)}"]`,
            );
            const toCard = board.querySelector<HTMLElement>(
              `.card[data-provider="${CSS.escape(edge.toProvider)}"][data-id="${CSS.escape(edge.toId)}"]`,
            );
            if (!fromCard || !toCard || fromCard === toCard) continue;
            const from = boardEndpoint(fromCard, board, wrapRect);
            const to = boardEndpoint(toCard, board, wrapRect);
            if (!from || !to || (from.direction && to.direction)) continue;
            drawable.push({
              edge,
              fromCard,
              toCard,
              from,
              to,
              fromCol,
              toCol,
              isDirect: edgeConnectsSession(edge, originProvider, origin.id),
            });
          }

          if (!drawable.length) return;

          // Draw indirect edges first so edges connected to the active session render on top.
          drawable.sort((a, b) => Number(a.isDirect) - Number(b.isDirect));

          const sameColCounts = new Map<number, number>();
          drawable.forEach((item, idx) => {
            const { edge, fromCard, toCard, fromCol, toCol, from, to, isDirect } = item;
            const fromInk = readInk(fromCard);
            const toInk = readInk(toCard);

            markEndpoint(from, edge.fromProvider, fromInk);
            markEndpoint(to, edge.toProvider, toInk);

            let sameColIdx = 0;
            if (fromCol === toCol) {
              sameColIdx = sameColCounts.get(fromCol) ?? 0;
              sameColCounts.set(fromCol, sameColIdx + 1);
            }

            const curve = buildCurve(from.rect, to.rect, wrapRect, fromCol, toCol, sameColIdx);
            trackY(curve);

            const gradId = `${idPrefix}-grad-${idx}`;
            const arrowId = `${idPrefix}-arrow-${idx}`;
            makeGrad(gradId, curve, fromInk, toInk);
            makeEdgeArrowMarker(
              defs,
              arrowId,
              toInk,
              isDirect ? 10.5 : 8.5,
              isDirect ? 0.85 : 0.45,
            );

            const group = document.createElementNS(SVG_NS, "g");
            const path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("d", curve.d);
            path.setAttribute("class", isDirect ? "bridge-edge bridge-edge-direct" : "bridge-edge bridge-edge-indirect");
            path.setAttribute("stroke", `url(#${gradId})`);
            path.setAttribute("stroke-width", isDirect ? "1.9" : "1.15");
            path.setAttribute("stroke-opacity", isDirect ? "0.56" : "0.24");
            path.setAttribute("marker-end", `url(#${arrowId})`);
            if (!edge.confirmed) {
              path.setAttribute("stroke-dasharray", isDirect ? "5 4" : "4 4");
            }
            group.appendChild(path);

            const startDot = document.createElementNS(SVG_NS, "circle");
            startDot.setAttribute("cx", String(curve.x1));
            startDot.setAttribute("cy", String(curve.y1));
            startDot.setAttribute("r", isDirect ? "3.1" : "2.2");
            startDot.setAttribute("fill", fromInk);
            startDot.setAttribute("stroke", "var(--card)");
            startDot.setAttribute("stroke-width", isDirect ? "1.5" : "1.1");
            startDot.setAttribute("opacity", isDirect ? "0.95" : "0.55");
            group.appendChild(startDot);

            const tailPath = document.createElementNS(SVG_NS, "path");
            tailPath.setAttribute("d", curve.d);
            tailPath.setAttribute("fill", "none");
            tailPath.setAttribute("stroke", `url(#${gradId})`);
            tailPath.setAttribute("stroke-width", isDirect ? "3.3" : "2");
            tailPath.setAttribute("stroke-linecap", "round");
            group.appendChild(tailPath);

            const halo = document.createElementNS(SVG_NS, "circle");
            halo.setAttribute("r", isDirect ? "8.8" : "6.2");
            halo.setAttribute("fill", toInk);
            halo.setAttribute("opacity", isDirect ? "0.34" : "0.2");
            group.appendChild(halo);

            const orb = document.createElementNS(SVG_NS, "circle");
            orb.setAttribute("r", isDirect ? "4.3" : "3.1");
            orb.setAttribute("fill", "#ffffff");
            orb.setAttribute("stroke", toInk);
            orb.setAttribute("stroke-width", isDirect ? "2.2" : "1.7");
            group.appendChild(orb);

            layer.appendChild(group);
            links.push({
              path,
              tailPath,
              orb,
              halo,
              card: isDirect ? toCard : null,
              len: 0,
              lastCycle: -1,
              phaseOffset: idx * 0.16,
              orbAlphaScale: isDirect ? 1 : 0.72,
              haloAlphaScale: isDirect ? 0.34 : 0.2,
              tailAlphaScale: isDirect ? 0.88 : 0.5,
            });
            hasAnyPath = true;
          });
        } else {
          const originCard = board.querySelector<HTMLElement>(
            `.card[data-provider="${CSS.escape(originProvider)}"][data-id="${CSS.escape(origin.id)}"]`,
          );
          const partnerCards = [...board.querySelectorAll<HTMLElement>('.card[data-partner="true"]')];
          if (!originCard || !partnerCards.length) return;
          const source = boardEndpoint(originCard, board, wrapRect);
          if (!source) return;
          const originInk = readInk(originCard);
          let sameColIdx = 0;

          partnerCards.forEach((pCard, idx) => {
            const partner = boardEndpoint(pCard, board, wrapRect);
            if (!partner || (source.direction && partner.direction)) return;
            const pCol = Number(pCard.dataset.col);
            if (!Number.isFinite(pCol)) return;
            const pInk = readInk(pCard);

            markEndpoint(source, originProvider, originInk);
            markEndpoint(partner, providers[pCol], pInk);

            const curve = buildCurve(source.rect, partner.rect, wrapRect, origin.column, pCol, pCol === origin.column ? sameColIdx++ : 0);
            trackY(curve);

            const gradId = `${idPrefix}-grad-${idx}`;
            makeGrad(gradId, curve, originInk, pInk);

            const group = document.createElementNS(SVG_NS, "g");
            const path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("d", curve.d);
            path.setAttribute("class", "bridge-micro");
            path.setAttribute("stroke", `url(#${gradId})`);
            group.appendChild(path);

            const startDot = document.createElementNS(SVG_NS, "circle");
            startDot.setAttribute("cx", String(curve.x1));
            startDot.setAttribute("cy", String(curve.y1));
            startDot.setAttribute("r", "3");
            startDot.setAttribute("fill", originInk);
            startDot.setAttribute("stroke", "var(--card)");
            startDot.setAttribute("stroke-width", "1.5");
            group.appendChild(startDot);

            const endDot = document.createElementNS(SVG_NS, "circle");
            endDot.setAttribute("cx", String(curve.x2));
            endDot.setAttribute("cy", String(curve.y2));
            endDot.setAttribute("r", "3.2");
            endDot.setAttribute("fill", pInk);
            endDot.setAttribute("stroke", "var(--card)");
            endDot.setAttribute("stroke-width", "1.5");
            group.appendChild(endDot);

            const tailPath = document.createElementNS(SVG_NS, "path");
            tailPath.setAttribute("d", curve.d);
            tailPath.setAttribute("fill", "none");
            tailPath.setAttribute("stroke", `url(#${gradId})`);
            tailPath.setAttribute("stroke-width", "3");
            tailPath.setAttribute("stroke-linecap", "round");
            group.appendChild(tailPath);

            const halo = document.createElementNS(SVG_NS, "circle");
            halo.setAttribute("r", "8.5");
            halo.setAttribute("fill", pInk);
            halo.setAttribute("opacity", "0.32");
            group.appendChild(halo);

            const orb = document.createElementNS(SVG_NS, "circle");
            orb.setAttribute("r", "4.1");
            orb.setAttribute("fill", "#ffffff");
            orb.setAttribute("stroke", pInk);
            orb.setAttribute("stroke-width", "2.2");
            group.appendChild(orb);

            layer.appendChild(group);
            links.push({
              path,
              tailPath,
              orb,
              halo,
              card: pCard,
              len: 0,
              lastCycle: -1,
              phaseOffset: idx * 0.16,
              orbAlphaScale: 1,
              haloAlphaScale: 0.3,
              tailAlphaScale: 0.85,
            });
            hasAnyPath = true;
          });
        }
        layer.appendChild(markers);
      }

      if (!hasAnyPath) return;

      // Clip lines behind sticky column headings while allowing off-screen anchors to stay unmasked
      const occlusions: MaskRect[] = [];
      for (const element of board.querySelectorAll(".column-heading, .band-heading")) {
        const rect = element.getBoundingClientRect();
        if (!rect.height || rect.bottom < wrapRect.top + minLinkY || rect.top > wrapRect.top + maxLinkY) continue;
        occlusions.push({
          x: rect.left - wrapRect.left - 2,
          y: rect.top - wrapRect.top - 2,
          width: rect.width + 4,
          height: rect.height + 4,
        });
      }

      if (occlusions.length > 0) {
        const maskId = `${idPrefix}-mask`;
        const mask = document.createElementNS(SVG_NS, "mask");
        mask.setAttribute("id", maskId);
        mask.setAttribute("maskUnits", "userSpaceOnUse");
        mask.setAttribute("x", "0");
        mask.setAttribute("y", "0");
        mask.setAttribute("width", String(wrapRect.width));
        mask.setAttribute("height", String(wrapRect.height));

        const maskBg = document.createElementNS(SVG_NS, "rect");
        maskBg.setAttribute("x", "0");
        maskBg.setAttribute("y", "0");
        maskBg.setAttribute("width", String(wrapRect.width));
        maskBg.setAttribute("height", String(wrapRect.height));
        maskBg.setAttribute("fill", "white");
        mask.appendChild(maskBg);

        for (const rect of occlusions) {
          const hole = document.createElementNS(SVG_NS, "rect");
          hole.setAttribute("x", String(rect.x));
          hole.setAttribute("y", String(rect.y));
          hole.setAttribute("width", String(rect.width));
          hole.setAttribute("height", String(rect.height));
          hole.setAttribute("fill", "black");
          mask.appendChild(hole);
        }
        defs.appendChild(mask);
        layer.setAttribute("mask", `url(#${maskId})`);
      }

      svg.append(defs, layer);

      if (!links.length) return;
      for (const link of links) {
        link.len = link.path.getTotalLength();
      }

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reducedMotion || !document.hasFocus()) {
        for (const link of links) {
          const pt = link.path.getPointAtLength(link.len * 0.5);
          link.orb.setAttribute("cx", String(pt.x));
          link.orb.setAttribute("cy", String(pt.y));
          link.orb.setAttribute("opacity", String(link.orbAlphaScale));
          link.halo.setAttribute("cx", String(pt.x));
          link.halo.setAttribute("cy", String(pt.y));
          link.halo.setAttribute("opacity", String(link.haloAlphaScale));
          link.tailPath.setAttribute("opacity", "0");
        }
        return;
      }

      const startTime = performance.now();

      function tick(now: number) {
        if (document.hidden) {
          stopLoop();
          return;
        }
        for (const link of links) {
          if (advanceBridge(link, now - startTime)) {
            if (link.card) {
              const currentWrap = container!.getBoundingClientRect();
              if (isElementCenterVisible(link.card, board!, currentWrap)) {
                triggerArrival(link.card);
              }
            }
          }
        }
        rafId = requestAnimationFrame(tick);
      }

      rafId = requestAnimationFrame(tick);
    }

    function schedule() {
      if (scheduleId !== null) cancelAnimationFrame(scheduleId);
      scheduleId = requestAnimationFrame(() => {
        scheduleId = null;
        draw();
      });
    }

    schedule();

    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(container);
    board.querySelectorAll(".scroll, .column-heading, .column-notices, .column-anchors-top, .column-anchors-bottom")
      .forEach(element => resizeObserver.observe(element));

    const onScroll = () => schedule();
    board.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("blur", schedule);

    const onVisibility = () => {
      if (document.hidden) clearSvg();
      else schedule();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const colorQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    colorQuery.addEventListener("change", schedule);
    motionQuery.addEventListener("change", schedule);

    return () => {
      if (scheduleId !== null) cancelAnimationFrame(scheduleId);
      clearSvg();
      resizeObserver.disconnect();
      board.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("focus", schedule);
      window.removeEventListener("blur", schedule);
      document.removeEventListener("visibilitychange", onVisibility);
      colorQuery.removeEventListener("change", schedule);
      motionQuery.removeEventListener("change", schedule);
    };
  }, [
    containerRef,
    boardRef,
    idPrefix,
    origin?.groupId,
    origin?.column,
    origin?.id,
    originEdgesKey,
    transfer?.source.provider,
    transfer?.source.id,
    transfer?.source.memberId,
    transfer?.target?.provider,
    transfer?.target?.value,
    transfer?.target?.sessionId,
    transfer?.target?.memberId,
    transfer?.target?.dashed,
    transfer?.hover?.provider,
    transfer?.hover?.value,
    transfer?.hover?.sessionId,
    transfer?.hover?.memberId,
    transfer?.lost,
    transferEdgesKey,
    layoutKey,
  ]);

  return <svg ref={svgRef} className="bridge-svg" aria-hidden="true" />;
}
