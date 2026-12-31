import { tr } from "../../../shared/i18n";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { adapterColor, providerStyle, type BatonEdge } from "../lib/board";
import { advanceBridge, triggerArrival, type BridgeLink } from "../lib/bridgeMotion";
import { keyOf, suffix, useBaton, type Card } from "./data";
import { Brand, Icon } from "./ui";

export type Node = {
  key: string;
  provider: string;
  title: string;
  id?: string;
  project?: string;
  label?: string;
  progress?: ReactNode;
  edge?: BatonEdge;
  select?: () => void;
  destination?: "empty" | "selected";
  controls?: ReactNode;
  remove?: () => void;
};
export function cardNode(card: Card): Node {
  return {
    key: card.key,
    provider: card.provider,
    title: card.title,
    id: card.id,
    project: card.project,
    label: card.status.label,
  };
}
function Endpoint({ node, center, flash }: { node: Node; center?: boolean; flash?: string }) {
  const { provider, select, edge, destination } = node;
  if (destination === "empty")
    return (
      <button className="node choose-target" type="button" disabled={!select} onClick={select} aria-haspopup="dialog">
        <Icon name="plus" size={23} />
        {tr("宛先を選択")}
      </button>
    );
  const waiting = edge && !(edge.latestConfirmed ?? edge.confirmed);
  const content = (
    <>
      <span className="row">
        <Brand provider={provider} />
        {node.remove && (
          <button
            type="button"
            className="icon remove-source"
            onClick={node.remove}
            aria-label={node.title + tr(" を送信元から外す")}
          >
            <Icon name="close" size={15} />
          </button>
        )}
        {select && !destination && <Icon name="next" size={16} />}
      </span>
      <strong className="truncate">{node.title}</strong>
      {node.id && (
        <span className="node-id">
          <span className="truncate">{node.project}</span>
          <code>{suffix(node.id)}</code>
        </span>
      )}
      {node.progress}
      {node.controls ?? (
        <span className={waiting ? "amber" : "node-label"}>
          {destination ? (
            <>
              {tr("宛先を変更")} <Icon name="down" size={15} />
            </>
          ) : waiting ? (
            tr("受領確認中")
          ) : (
            node.label
          )}
        </span>
      )}
    </>
  );
  const attrs = { className: "node " + (flash ?? ""), style: providerStyle(provider) };
  if (!select && !destination)
    return (
      <div {...attrs} data-center={center || undefined}>
        {content}
      </div>
    );
  return (
    <button
      type="button"
      {...attrs}
      data-target={destination || undefined}
      aria-haspopup={destination ? "dialog" : undefined}
      disabled={!select}
      onClick={select}
    >
      {content}
    </button>
  );
}
type Stroke = { d: string; tip: string; color: string; selected?: boolean; pending?: boolean; faint?: boolean };
type Wires = { lines: Stroke[]; dest?: HTMLElement };

function Wires({ lines, dest }: Wires) {
  const svg = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    if (!dest || !svg.current) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const links: BridgeLink[] = [];
    for (const group of svg.current.querySelectorAll("g[data-moving]")) {
      const [path, , tailPath, halo, orb] = Array.from(group.children) as [
        SVGPathElement,
        SVGPathElement,
        SVGPathElement,
        SVGCircleElement,
        SVGCircleElement,
      ];
      links.push({
        path,
        tailPath,
        halo,
        orb,
        len: path.getTotalLength(),
        card: dest,
        lastCycle: -1,
        phaseOffset: 0,
        orbAlphaScale: 1,
        haloAlphaScale: 0.25,
        tailAlphaScale: 0.94,
      });
    }
    let frame = 0,
      start = 0,
      visible = true;
    function tick(t: number) {
      let arrival = false;
      for (const link of links) if (advanceBridge(link, t - start)) arrival = true;
      if (arrival && dest) triggerArrival(dest);
      frame = requestAnimationFrame(tick);
    }
    function resume() {
      cancelAnimationFrame(frame);
      if (!links.length || document.hidden || motion.matches || !visible) return;
      start = performance.now();
      frame = requestAnimationFrame(tick);
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      resume();
    });
    observer.observe(svg.current);
    motion.addEventListener("change", resume);
    document.addEventListener("visibilitychange", resume);
    resume();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [lines, dest]);
  return (
    <svg className="wires" ref={svg} aria-hidden="true">
      {lines.map((s, i) => (
        <g key={i} data-moving={s.selected || undefined} stroke={s.color} opacity={s.faint ? 0.38 : 1}>
          <path
            d={s.d}
            fill="none"
            strokeWidth={s.selected ? 2.6 : 1.8}
            opacity={s.selected ? 0.78 : 0.7}
            strokeDasharray={s.pending ? "4 4" : undefined}
          />
          <path d={s.tip} fill={s.color} stroke="none" />
          {s.selected && (
            <>
              <path className="motion" fill="none" d={s.d} strokeWidth={3.5} opacity="0" />
              <circle className="motion" r={9} fill={s.color} opacity="0" />
              <circle className="motion" r={4} strokeWidth={1.3} stroke="var(--card)" fill={s.color} opacity="0" />
            </>
          )}
        </g>
      ))}
    </svg>
  );
}

function connect(
  a: DOMRect,
  b: DOMRect,
  box: DOMRect,
  horizontal: boolean,
  reverse: boolean,
  both: boolean,
  spread = 0,
): Pick<Stroke, "d" | "tip"> {
  const offset = both ? (reverse ? 7 : -7) : 0;
  const point = (r: DOMRect, first: boolean) => {
    if (horizontal) return [first ? r.right - box.left : r.left - box.left, r.top - box.top + r.height / 2 + offset];
    return [
      r.left - box.left + r.width / 2 + offset + (first ? spread : 0),
      first ? r.bottom - box.top : r.top - box.top,
    ];
  };
  const [a1, b1] = [point(a, true), point(b, false)];
  const [[x, y], [endX, endY]] = reverse ? [b1, a1] : [a1, b1];
  const dir = reverse ? -1 : 1;
  const dx = horizontal ? dir : 0,
    dy = horizontal ? 0 : dir;
  const cx = (x + endX) / 2,
    cy = (y + endY) / 2;
  const tip = `M${endX - dx} ${endY - dy} l${-dx * 7 + dy * 4} ${-dy * 7 + dx * 4} l${-dy * 8} ${-dx * 8} Z`;
  const d = `M${x} ${y} C${horizontal ? cx : x} ${horizontal ? y : cy} ${horizontal ? cx : endX} ${horizontal ? endY : cy} ${endX - dx * 6} ${endY - dy * 6}`;
  return { d, tip };
}

export function Flow({ sources, peers, center }: { sources: Node[]; peers: Node[]; center?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { receipt } = useBaton();
  const [draw, setDraw] = useState<Wires>({ lines: [] });
  const horizontal = sources.length === 1 && peers.length === 1;
  const layout = JSON.stringify([
    center,
    sources.map((n) => n.key),
    peers.map((n) => [n.key, n.destination, !!n.select, n.edge]),
  ]);
  useLayoutEffect(() => {
    const el = ref.current!;
    const from = Array.from(el.querySelectorAll<HTMLElement>(".sources .node"));
    const to = Array.from(el.querySelectorAll<HTMLElement>(".peers .node"));
    const active = to.find((_, i) => peers[i].destination === "selected");
    function draw() {
      const box = el.getBoundingClientRect();
      const lines: Stroke[] = [];
      for (let i = 0; i < to.length; i++) {
        const peer = peers[i];
        if (peer.destination === "empty") {
          from.forEach((n) =>
            lines.push({
              ...connect(n.getBoundingClientRect(), to[i].getBoundingClientRect(), box, horizontal, false, false),
              color: "var(--muted)",
              faint: true,
              pending: true,
            }),
          );
          continue;
        }
        if (peer.destination || !peer.edge) continue;
        const edge = peer.edge;
        const a = from[0].getBoundingClientRect(),
          b = to[i].getBoundingClientRect();
        const reverse = edge.toMemberId === center;
        const spread = Math.max(
          -a.width * 0.34,
          Math.min(a.width * 0.34, (b.left + b.width / 2 - a.left - a.width / 2) * 0.26),
        );
        if (edge.both)
          lines.push({
            ...connect(a, b, box, horizontal, !reverse, true, spread),
            color: adapterColor(edge.toProvider),
            faint: true,
          });
        lines.push({
          ...connect(a, b, box, horizontal, reverse, !!edge.both, spread),
          color: adapterColor(edge.fromProvider),
          pending: !(edge.latestConfirmed ?? edge.confirmed),
          faint: !!active,
        });
      }
      if (active)
        from.forEach((n, i) =>
          lines.push({
            ...connect(n.getBoundingClientRect(), active.getBoundingClientRect(), box, horizontal, false, false),
            color: adapterColor(sources[i].provider),
            selected: true,
          }),
        );
      setDraw({ lines, dest: active });
    }
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    for (const card of [...from, ...to]) observer.observe(card);
    el.addEventListener("scroll", draw, true);
    draw();
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", draw, true);
    };
  }, [layout, horizontal]);
  function flash(n: Node) {
    return receipt && keyOf(receipt) === n.key && Date.now() - receipt.time < 2200 ? "receipt-flash" : undefined;
  }
  return (
    <div ref={ref} className={"flow" + (horizontal ? " horizontal" : "") + (!peers.length ? " single" : "")}>
      <Wires {...draw} />
      <div className="sources rail">
        {sources.map((n, i) => (
          <Endpoint key={n.key} node={n} center={!i} flash={flash(n)} />
        ))}
      </div>
      {!!peers.length && (
        <div className="peers rail">
          {peers.map((n) => (
            <Endpoint key={n.key} node={n} flash={flash(n)} />
          ))}
        </div>
      )}
    </div>
  );
}
