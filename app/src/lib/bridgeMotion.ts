export interface BridgeLink {
  path: SVGPathElement;
  tailPath: SVGPathElement;
  orb: SVGCircleElement;
  halo: SVGCircleElement;
  card: HTMLElement | null;
  len: number;
  lastCycle: number;
  phaseOffset: number;
  orbAlphaScale: number;
  haloAlphaScale: number;
  tailAlphaScale: number;
}

const CYCLE_MS = 1850;

export function triggerArrival(card: HTMLElement) {
  card.classList.remove("impact-flash");
  void card.offsetWidth;
  card.classList.add("impact-flash");
}

// Return true once per arrival so each layout can flash its own endpoint.
export function advanceBridge(link: BridgeLink, elapsedMs: number) {
  const elapsed = elapsedMs / CYCLE_MS + link.phaseOffset;
  const cycle = Math.floor(elapsed);
  const rawT = elapsed - cycle;
  const travelT = Math.min(1, rawT / 0.76);
  const eased = travelT < 0.5
    ? 4 * travelT * travelT * travelT
    : 1 - Math.pow(-2 * travelT + 2, 3) / 2;

  const headDist = link.len * eased;
  const pt = link.path.getPointAtLength(headDist);
  link.orb.setAttribute("cx", String(pt.x));
  link.orb.setAttribute("cy", String(pt.y));
  link.halo.setAttribute("cx", String(pt.x));
  link.halo.setAttribute("cy", String(pt.y));

  const orbAlpha = rawT > 0.86 ? Math.max(0, (1 - rawT) / 0.14) : 1;
  link.orb.setAttribute("opacity", String(orbAlpha * link.orbAlphaScale));
  link.halo.setAttribute("opacity", String(orbAlpha * link.haloAlphaScale));

  const tailSpan = Math.min(link.len * 0.26, 95);
  const tailStart = Math.max(0, headDist - tailSpan);
  const seg = Math.max(0, headDist - tailStart);
  link.tailPath.setAttribute("stroke-dasharray", `${seg} ${link.len * 2}`);
  link.tailPath.setAttribute("stroke-dashoffset", String(-tailStart));
  link.tailPath.setAttribute("opacity", String(orbAlpha * link.tailAlphaScale));

  if (rawT < 0.75 || link.lastCycle === cycle) return false;
  link.lastCycle = cycle;
  return true;
}
