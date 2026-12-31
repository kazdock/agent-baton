import { tr, backendText } from "../../../shared/i18n";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useObservation, type Axis, type Group, type Lane, type Observation, type Signal, type Turn } from "../hooks/useObservation";
import { providerStyle, type BatonGroup, type Inventory, type Session } from "../lib/board";

const axes: Record<Axis, [string, string, string]> = {
  stance: [tr("前提"), tr("再検討"), tr("受容")],
  convergence: [tr("広がり"), tr("発散"), tr("収束")],
  concreteness: [tr("粒度"), tr("抽象"), tr("具体")],
};
const signals: Record<Signal, [string, string]> = {
  topic: [tr("論点の固定"), tr("新たな視点を加えず、同じ前提や主張を扱い続けたか")],
  agreement: [tr("相互同調"), tr("互いの提案を検討せずに肯定し合ったか")],
  standoff: [tr("対立の固定"), tr("異なる案を比較し直さず、双方が自案を擁護し続けたか")],
  narrowing: [tr("選択肢の縮小"), tr("複数あった候補から、扱う案が絞られたか")],
};
const highlight = .65;
const actions: Record<string, [string, ReactNode]> = {
  提案: ["explore", "✦"], 再考: ["explore", "↺"],
  深掘り: ["build", "↘"], 整理: ["build", "≡"],
  反論: ["assert", "⇄"], 正当化: ["assert", "▪"],
  実行: ["work", "▶︎"], 反映: ["work", "↳"],
  検証: ["verify", <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round">
    <circle cx="6.5" cy="6.5" r="5"/><path d="M10 10l4.5 4.5"/>
  </svg>],
};

function actionLabel({action, secondary}: Turn) {
  return secondary ? tr("主：{0}　副：{1}", backendText(action ?? ""), backendText(secondary)) : action ? backendText(action) : tr("未判定");
}

function description(group: Group | null) {
  if (!group) return "";
  if (!group.scores) return group.insufficient ? tr("連携の観測不足") : tr("連携の判定なし");
  const highlights = Object.entries(group.scores).filter(([, p]) => p >= highlight)
    .sort((a,b) => b[1] - a[1]).map(([k]) => signals[k as Signal][0]);
  const label = highlights.length ? highlights.join("・") :
    Object.values(group.scores).every(p => p < .35) ? tr("目立つ傾向なし") : tr("傾向は不明瞭");
  return tr("転送{0}件 · {1}", group.count, label);
}

type Hover = { turn?: number; hover: (i?: number) => void };

const pitch = 108;
const rowHeight = 32;

function Timeline({lanes, selected, choose, turn, hover, viewport}: Hover & {
  lanes: Lane[]; selected?: Lane; choose?: (i: number) => void;
  viewport: React.RefObject<HTMLDivElement | null>;
}) {
  const rows: number[] = [];
  lanes.forEach((lane, row) => lane.turns.forEach(t => { rows[t.slot] = row; }));
  const width = rows.length * pitch;
  const [range, setRange] = useState({left: 0, size: 1});
  const drag = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const measure = () => setRange({left: el.scrollLeft / el.scrollWidth, size: el.clientWidth / el.scrollWidth});
    el.scrollLeft = el.scrollWidth;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [width, viewport]);
  const overflow = range.size < 1;
  return <div className="trend-timeline">
    <div>{lanes.map((lane, i) => {
      const title = lane.label + tr(" の推移を表示");
      return <div key={lane.memberId} className="trend-lane" style={{...providerStyle(lane.provider), height: rowHeight}}>
        {choose ? <button type="button" className="trend-name" aria-pressed={selected === lane}
          aria-label={title} title={title} onClick={() => choose(i)}><b>{lane.label}</b></button> :
          <span className="trend-name" title={lane.label}><b>{lane.label}</b></span>}
      </div>;
    })}</div>
    <div className="trend-track" ref={viewport} tabIndex={overflow ? 0 : undefined} aria-label={tr("回答の時系列")}
      data-past={range.left > 0 || undefined}
      onPointerDown={e => {
        if (!overflow || e.pointerType !== "mouse" || e.button !== 0) return;
        drag.current = e.clientX + e.currentTarget.scrollLeft;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (drag.current != null) e.currentTarget.scrollLeft = drag.current - e.clientX;
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <div style={{position:"relative", width, minWidth:"100%"}}>
        <svg className="trend-links" width="100%" height={rowHeight * lanes.length} aria-hidden="true">
          {lanes.map((lane, row) => lane.turns.map(t => t.fromSlots.map(from => {
            const x = (from + .5) * pitch, y = (rows[from] + .5) * rowHeight;
            const end = (t.slot + .5) * pitch, dest = (row + .5) * rowHeight;
            const bend = y + Math.sign(dest - y) * rowHeight / 2;
            return <path key={from + "-" + t.slot}
              d={`M${x} ${y} Q${x} ${bend} ${x+24} ${bend} H${end-24} Q${end} ${bend} ${end} ${dest}`}/>;
          })))}
        </svg>
        {lanes.map(lane => <div className="trend-turns" key={lane.memberId} style={{height:rowHeight}}>
          {!lane.turns.length && <small>{lane.unavailable ? tr("取得できません") : tr("回答待ち")}</small>}
          {lane.turns.map((t, i) => {
            const [category, symbol] = actions[t.action ?? ""] ?? ["other", ""];
            const secondary = t.secondary && actions[t.secondary];
            const label = `${t.slot + 1} · ${actionLabel(t)}　${t.human ? tr("自分の入力あり") : tr("転送のみ")}`;
            return <span key={t.slot} style={{left:t.slot * pitch, width:pitch}}>
              <span className="trend-break" aria-hidden="true">{t.human ? "┊" : "→"}</span>
              <span className="trend-action" data-category={category} title={label} role="img" aria-label={label}
                data-latest={t.slot === rows.length - 1 || undefined}
                data-highlight={selected === lane && turn === i || undefined}
                onMouseEnter={() => selected === lane && hover(i)} onMouseLeave={() => hover()}>
                {symbol && <span className="trend-symbol" aria-hidden="true">{symbol}</span>}{backendText(t.action || "—")}
                {secondary && <span className="trend-secondary" data-category={secondary[0]} aria-hidden="true">{secondary[1]}</span>}
              </span>
            </span>;
          })}
        </div>)}
      </div>
    </div>
    {overflow && <div className="trend-overview" aria-hidden="true" onPointerDown={e => {
      const box = e.currentTarget.getBoundingClientRect();
      viewport.current!.scrollLeft = (e.clientX - box.left) / box.width * width - viewport.current!.clientWidth / 2;
    }}>
      {rows.map((row, i) => <i key={i} style={providerStyle(lanes[row].provider)}/>)}
      <span style={{left:range.left * 100 + "%", width:range.size * 100 + "%"}}/>
    </div>}
  </div>;
}

function AxisChart({axis, turns, turn, hover}: Hover & {axis: Axis; turns: Turn[]}) {
  const [name, top, bottom] = axes[axis];
  const scores = turns.map(turn => turn.axes?.[axis]);
  const previous = scores.at(-2), current = scores.at(-1);
  const position = (value?: number) => value == null ? tr("未判定") :
    value < .4 ? top + tr("寄り") : value > .6 ? bottom + tr("寄り") : tr("中間");
  const change = current == null || previous == null ? position(current) :
    Math.abs(current - previous) < .05 ? tr("ほぼ同じ") :
      current < previous ? "↗ " + top + tr("側へ") : "↘ " + bottom + tr("側へ");
  const label = name + tr("（上が") + top + tr("、下が") + bottom + "） " +
    turns.map((t, i) => actionLabel(t) + "・" + position(scores[i])).join(" → ");
  // Jev's first criterion is the top of the chart. Time runs left to right.
  const points = scores.map((score, i) => score == null ? null : {
    x: (scores.length === 1 ? 50 : i * 100 / (scores.length - 1)) + "%",
    y: 6 + score * 36,
  });
  return <div className="trend-axis" role="img" aria-label={label + "　" + change} title={label}>
    <div className="trend-axis-head"><b>{name}</b><span>{change}</span></div>
    <div className="trend-plot">
      <span>{top}</span><span>{bottom}</span>
      <svg aria-hidden="true" width="100%" height="48" onMouseLeave={() => hover()} onMouseMove={event => {
        const box = event.currentTarget.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
        hover(Math.round(x * (turns.length - 1)));
      }}>
        <line className="trend-middle" x1="0" x2="100%" y1="24" y2="24"/>
        {points.map((point, i) => {
          const before = points[i - 1];
          return point && before && <line key={i} x1={before.x} y1={before.y} x2={point.x} y2={point.y}
            opacity={i === points.length - 1 ? 1 : .52}/>;
        })}
        {points.map((point, i) => {
          const age = points.length - 1 - i;
          return point && <circle key={i} cx={point.x} cy={point.y} opacity={age > 1 ? .62 : 1}
            r={age === 0 ? 3.6 : age === 1 ? 3 : 1.6} fill={age === 1 ? "var(--card)" : "currentColor"}/>;
        })}
        {turn != null && points[turn] && <circle cx={points[turn].x} cy={points[turn].y} r="6.5" fill="none"/>}
      </svg>
    </div>
  </div>;
}

function Details({lane, group, ...hover}: Hover & {lane: Lane; group: Group | null}) {
  const scores = group?.scores;
  return <div className="trend-details">
    {lane.turns.length > 0 && <div style={providerStyle(lane.provider)}>
      <div className="trend-caption">
        <strong>{lane.label}</strong> {tr("全")}{lane.turns.length}{tr("回答")}
        <small>{lane.turns.length > 1 && tr("○ 前回　")}{tr("● 今回")}</small>
        <small>{tr("┊ 入力あり　→ 転送のみ")}</small>
      </div>
      <div className="trend-pairs">{(hover.turn ?? lane.turns.length - 1) + 1}{tr("件目")}{"　"}
        {actionLabel(lane.turns[hover.turn ?? lane.turns.length - 1] ?? lane.turns.at(-1)!)}
      </div>
      <div className="trend-axes">
        {(Object.keys(axes) as Axis[]).map(axis => <AxisChart key={axis} axis={axis} turns={lane.turns} {...hover}/>)}
      </div>
    </div>}
    {scores ? <>
      <div>{tr("連携の推定")}　<small>{tr("直近の転送（最大4件）のうち回答済み")} {group.count} {tr("件")}</small></div>
      <div className="trend-signals">
        {(Object.keys(signals) as Signal[]).map(key =>
          <label key={key} title={signals[key][1]} data-high={scores[key] >= highlight || undefined}>
            {signals[key][0]}<meter min={0} max={1} value={scores[key]}/>
          </label>)}
      </div>
    </> : group?.insufficient && <small>{tr("連携の観測には、複数の話者と回答済みの転送が2件以上必要です。")}</small>}
  </div>;
}

interface Props {
  provider: string;
  session: Session;
  group?: BatonGroup;
  selectedId?: string;
  inventory: Inventory | null;
  composing: boolean;
  paused: boolean;
  stop: () => void;
}

export function DialogueTendencies({provider, session, group, selectedId, inventory, composing, paused, stop}: Props) {
  const {identity, data, retry} = useObservation(provider, session, group, inventory, paused);
  return <ObservationPanel key={identity} stop={stop} selectedId={selectedId} data={data} retry={retry} composing={composing}/>;
}

function ObservationPanel({data = {lanes: [], group: null, progress: true}, retry, composing, selectedId, stop}: {selectedId?: string; stop: () => void; data?: Observation; retry: () => void; composing: boolean}) {
  const [open, setOpen] = useState(() => localStorage.getItem("dialogue-details") === "true");
  const [manualLane, setManualLane] = useState<number>();
  const index = manualLane ?? (selectedId ? data.lanes.findIndex(lane => lane.memberId === selectedId) : 0);
  const [turn, hover] = useState<number>();
  useLayoutEffect(() => {
    setManualLane(undefined);
    hover(undefined);
  }, [selectedId]);
  const expanded = open && !composing && data.lanes.length > 0;
  const viewport = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = panel.current;
    if (!section) return;
    if (expanded) section.scrollIntoView({block: "nearest"});
    if (!composing) return;
    const inspector = section.parentElement!;
    const observer = new ResizeObserver(() => {
      const editor = inspector.querySelector("textarea:focus");
      editor?.scrollIntoView({block: "nearest"});
    });
    observer.observe(inspector);
    observer.observe(section);
    return () => observer.disconnect();
  }, [composing, expanded, index]);
  const selected = data.lanes[index];
  const turns = data.lanes.flatMap(l => l.turns);
  const summary = data.progress && !turns.length ? tr("読み込み中…") : data.progress ? tr("観測中… {0}/{1}", turns.filter(t => t.action).length, turns.length) : description(data.group);
  function trace(i?: number) {
    hover(i);
    const el = viewport.current;
    if (el && i != null && selected?.turns[i]) {
      const x = selected.turns[i].slot * pitch;
      if (x < el.scrollLeft || x + pitch > el.scrollLeft + el.clientWidth)
        el.scrollLeft = x + (pitch - el.clientWidth) / 2;
    }
  }
  function showDetails(value: boolean, lane?: number) {
    hover(undefined);
    setManualLane(lane);
    localStorage.setItem("dialogue-details", String(value));
    setOpen(value);
  }
  return <section ref={panel} className="tendencies" aria-label={tr("対話の傾向")} data-expanded={expanded || undefined}>
    <div className="trend-head">
      <strong>{tr("対話の傾向")}</strong>
      <span title={summary}>{summary}</span>
      {!composing && data.lanes.length > 0 && <button type="button" aria-expanded={expanded}
        onClick={() => showDetails(!open)}>{expanded ? tr("閉じる ▴") : tr("詳細 ▾")}</button>}
      <button type="button" aria-label={tr("対話の傾向を終了")} title={tr("分析を停止")} onClick={stop}>×</button>
    </div>
    {data.error && <div className="trend-error" role="status">{backendText(data.error)}
      <button type="button" onClick={retry}>{tr("再試行")}</button></div>}
    {!!data.lanes.length && <Timeline lanes={data.lanes} viewport={viewport} selected={expanded ? selected : undefined}
      turn={turn} hover={hover} choose={!composing && (data.lanes.length > 1 || !selected)
        ? i => showDetails(true, i) : undefined}/>}
    {expanded && !selected && !data.error && <small>{tr("選択中の会話は今回の観測に含まれていません。")}</small>}
    {expanded && selected && <Details lane={selected} group={data.group} turn={turn} hover={trace}/>}
  </section>;
}
