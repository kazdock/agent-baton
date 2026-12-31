import { tr, backendText } from "../../../shared/i18n";
import { HarnessDoctor } from "./HarnessDoctor";
import { invoke } from "../lib/ipc";
import { useEffect, useRef, useState } from "react";
import { adapterColor, type Adapter } from "../lib/board";

export interface AdapterControls {
  rows: Adapter[];
  busy: boolean;
  error: string;
  apply: (rows?: Adapter[]) => void;
}

const labels: Record<string,string> = {
  diagnose: tr("連携診断"),
  revision: tr("更新確認"), resolve_many: tr("一括照会"), recent_sessions: tr("最近の会話"), receipt_candidates: tr("受領候補"),
  first_post_receipts: tr("初回投稿の照合"), latest_exchange: tr("直近のやり取り"),
  linked_title: tr("連携先照会"), prepare_composer: tr("入力先選択"), check_composer: tr("入力先確認"),
  recover_composer: tr("入力先再確認"), project_workspace: tr("プロジェクト照会"),
  list_sessions: tr("一覧"), resolve_session: tr("会話照会"), read_messages: tr("発言取得"), open_session: tr("会話を開く"),
  new_session: tr("新規作成"), foreground_session: tr("前面検出"), paste: tr("貼り付け"), unread: tr("未読"), archive: tr("アーカイブ"),
};

function Rows({ controls, compact = false }: { controls: AdapterControls; compact?: boolean }) {
  const { rows, busy, apply } = controls;
  const drag = useRef<string | null>(null);
  const list = compact ? rows.filter(a => a.state !== "disabled" && a.capabilities.includes("list_sessions")) : rows;
  function move(id: string, index: number) {
    if (busy || !list[index] || id === list[index].id) return;
    const next = [...list];
    const from = next.findIndex(a => a.id === id);
    if (from < 0) return;
    next.splice(index, 0, ...next.splice(from, 1));
    let n = 0;
    apply(rows.map(a => list.includes(a) ? next[n++] : a));
  }
  return <div className="adapter-list">
    {list.map((a, i) => {
      const canList = a.capabilities.includes("list_sessions");
      const change = (state: Adapter["state"]) => apply(rows.map(row => row === a ? {...a, state} : row));
      return <div className="adapter-row" key={a.id} onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); if (drag.current) move(drag.current, i); drag.current = null; }}>
        <div className="adapter-line">
          <span aria-hidden="true" draggable={!busy} className="grip" title={tr("ドラッグして移動")}
            onDragStart={e => { drag.current = a.id; e.dataTransfer.setData("text/plain", a.id); }}
            onDragEnd={() => drag.current = null}>⠿</span>
          <b style={{color: adapterColor(a.id)}}>{a.name}</b>
          {compact ? <input aria-label={a.name + tr(" 列を表示")} type="checkbox" disabled={busy} checked={a.state === "visible"}
            onChange={e => change(e.target.checked ? "visible" : "hidden")}/>
            : <select aria-label={a.name + tr(" の状態")} disabled={busy} value={a.state} onChange={e => change(e.target.value as Adapter["state"])}>
              {canList && <option value="visible">{tr("列を表示")}</option>}
              <option value="hidden">{canList ? tr("列を隠す") : tr("有効（一覧なし）")}</option>
              <option value="disabled">{tr("無効")}</option>
            </select>}
          <button disabled={busy || !i} aria-label={a.name + tr(" を上へ")} onClick={() => move(a.id, i-1)}>↑</button>
          <button disabled={busy || i === list.length-1} aria-label={a.name + tr(" を下へ")} onClick={() => move(a.id, i+1)}>↓</button>
        </div>
        {!compact && <><small>{a.directory ?? tr("組み込み")} · {a.capabilities.map(c => labels[c] ?? c).join("、")}</small>
          {a.diagnostics.map((d, n) => <p className="warning" key={n}>{labels[d.stage] ?? d.stage} · {backendText(d.message)}</p>)}</>}
      </div>;
    })}
    {!list.length && <p>{tr("表示できるハーネスがありません。")}</p>}
    {controls.error && <p role="alert" className="warning">{controls.error}</p>}
  </div>;
}

function AdapterSkill() {
  const [status, setStatus] = useState(tr("確認中…"));
  const [busy, setBusy] = useState(true);
  async function update(install: boolean) {
    setBusy(true);
    try {
      const result = await invoke<{ installed: boolean; links: Record<string, string> }>("adapter_skill", { install });
      const states = Object.values(result.links);
      setStatus(result.installed ? (install ? tr("登録しました") : tr("登録済み")) :
        states.includes("conflict") ? tr("同名の Skill があります") :
        states.every(s => s === "missing") ? tr("未登録") : tr("更新が必要です"));
    } catch (error) {
      setStatus(String(error));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void update(false); }, []);
  return <section>
    <p>{tr("Adapter 作成・保守 Skill（Codex・Claude・Antigravity）")}</p>
    <button disabled={busy} onClick={() => void update(true)}>{tr("Skill を登録・更新")}</button>{" "}
    <span role="status">{status}</span>
  </section>;
}

export function AdapterSettings({ controls }: { controls: AdapterControls }) {
  return <>
    <p>{tr("変更はすぐに保存されます。列を隠しても前面操作と受領照合は続きます。無効にすると連携を停止し、履歴は残ります。")}</p>
    <p>{tr("外部 Adapter は利用者の権限で動きます。内容を確認してから有効にしてください。")}</p>
    <HarnessDoctor disabled={controls.busy}/>
    <button disabled={controls.busy} onClick={() => controls.apply()}>{tr("再スキャン")}</button>
    <Rows controls={controls}/>
    <AdapterSkill/>
  </>;
}

export function ColumnMenu({ controls, settings }: { controls: AdapterControls; settings: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const list = controls.rows.filter(a => a.state !== "disabled" && a.capabilities.includes("list_sessions"));
  return <div ref={root} className="column-menu" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget) && e.relatedTarget) setOpen(false);
  }} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } }}>
    <button title={tr("表示中の列数 / 一覧に対応する有効なハーネス数")} aria-expanded={open} onClick={() => setOpen(!open)}>{tr("列")} {list.filter(a => a.state === "visible").length}/{list.length} ▾</button>
    {open && <div className="column-popup">
      <Rows controls={controls} compact/>
      <button onClick={() => { setOpen(false); settings(); }}>{tr("ハーネスの設定")}</button>
    </div>}
  </div>;
}
