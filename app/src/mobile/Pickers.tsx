import { tr, backendText } from "../../../shared/i18n";
import { useState } from "react";
import type { RouteOption } from "../../../shared/transfer-types";
import { matches, savePreference, suffix, targetCard, useBaton, type Card } from "./data";
import { Brand, Icon, Search, Sheet, SmallCard } from "./ui";

export function TargetPicker({
  options,
  choose,
  close,
  selected,
}: {
  options: RouteOption[];
  selected?: string;
  choose: (target: RouteOption) => void;
  close: () => void;
}) {
  const { board } = useBaton();
  const [term, setTerm] = useState("");
  const [provider, setProvider] = useState("");
  const list = options
    .filter((o) => !provider || o.provider === provider)
    .filter((o) => {
      const card = targetCard(board, o);
      return matches(term, o.provider, o.label, card?.title, card?.project, o.sessionId);
    });
  const recent = list
    .filter((o) => o.kind === "recent")
    .sort((a, b) => (targetCard(board, b)?.order ?? 0) - (targetCard(board, a)?.order ?? 0));
  const linked = list.filter((o) => o.kind === "linked" || o.kind === "return");
  const newOptions = list.filter((o) => o.kind === "new");
  const providers = Array.from(new Set(options.map((o) => o.provider)));
  return (
    <Sheet title={tr("宛先を選択")} close={close}>
      <Search value={term} change={setTerm} />
      <div className="chips">
        {["", ...providers].map((p) => (
          <button key={p} aria-pressed={p === provider} onClick={() => setProvider(p)}>
            {p || tr("すべて")}
          </button>
        ))}
      </div>
      <div className="options">
        {!!newOptions.length && (
          <div className="new-chats">
            {newOptions.map((o) => (
              <button key={o.value} onClick={() => choose(o)} aria-pressed={o.value === selected}>
                <Brand provider={o.provider} />
                <span>
                  <Icon name="plus" size={14} />
                  {tr("新規")}
                </span>
              </button>
            ))}
          </div>
        )}
        {(
          [
            [tr("連携中"), linked],
            [tr("既存の会話"), recent],
          ] as const
        ).map(
          ([name, choices]) =>
            choices.length > 0 && (
              <div key={name}>
                <h3>{name}</h3>
                {choices.map((o) => {
                  const card = targetCard(board, o);
                  return (
                    <button key={o.value} onClick={() => choose(o)} aria-pressed={o.value === selected}>
                      {card ? (
                        <SmallCard card={card} />
                      ) : (
                        <span className="small-card">
                          <Brand provider={o.provider} />
                          <strong>{o.kind === "new" ? backendText(o.label) : o.label}</strong>
                          <small>{o.sessionId ? suffix(o.sessionId) : tr("新規会話 · 確認中")}</small>
                        </span>
                      )}
                      <Icon name={o.value === selected ? "check" : "next"} size={17} />
                    </button>
                  );
                })}
              </div>
            ),
        )}
        {!list.length && <p className="empty">{tr("候補がありません。")}</p>}
      </div>
    </Sheet>
  );
}

export function SourcePicker({
  items,
  selected,
  change,
  close,
}: {
  items: Card[];
  selected: string[];
  change: (source: Card) => void;
  close: () => void;
}) {
  const [term, setTerm] = useState("");
  const choices = items.filter((c) => matches(term, c.provider, c.title, c.project, c.id));
  return (
    <Sheet title={tr("まとめて転送")} close={close}>
      <Search value={term} change={setTerm} />
      <div className="options">
        {choices.map((c) => {
          const checked = selected.includes(c.key);
          return (
            <button
              key={c.key}
              aria-pressed={checked}
              disabled={!checked && selected.length >= 24}
              onClick={() => change(c)}
            >
              <SmallCard card={c} />
              <Icon name={checked ? "check" : "plus"} />
            </button>
          );
        })}
        {!choices.length && <p className="empty">{tr("追加できる会話がありません。")}</p>}
      </div>
      <button className="primary" onClick={close}>
        {tr("送信元")} {selected.length} {tr("件で続ける")}
      </button>
    </Sheet>
  );
}

export const quickDefaults = [tr("レビューして"), tr("この方針で進めて"), tr("指摘を反映して"), tr("要点をまとめて")];
export function EditChips({
  current,
  done,
  close,
}: {
  current: string[];
  done: (values: string[]) => void;
  close: () => void;
}) {
  const [values, setValues] = useState(current);
  const { notify } = useBaton();
  return (
    <Sheet title={tr("クイック依頼を編集")} close={close}>
      <p className="subtle">{tr("ここに追加した文はこの端末に保存されます。機密情報は入れないでください。")}</p>
      <div className="options chip-editor">
        {values.map((text, i) => (
          <div className="row" key={i}>
            <input
              aria-label={tr("依頼 ") + (i + 1)}
              value={text}
              maxLength={90}
              onChange={(e) => setValues(values.map((v, j) => (i === j ? e.target.value : v)))}
            />
            <button
              className="icon"
              aria-label={tr("上へ移動")}
              disabled={!i}
              onClick={() => {
                const list = values.slice();
                [list[i - 1], list[i]] = [list[i], list[i - 1]];
                setValues(list);
              }}
            >
              <Icon name="down" />
            </button>
            <button className="icon" aria-label={tr("削除")} onClick={() => setValues(values.filter((_, j) => j !== i))}>
              <Icon name="trash" />
            </button>
          </div>
        ))}
        <button className="text" onClick={() => setValues([...values, ""])} disabled={values.length >= 15}>
          <Icon name="plus" />
          {tr("追加")}
        </button>
      </div>
      <div className="actions">
        <button className="text" onClick={() => setValues(quickDefaults)}>
          {tr("初期値に戻す")}
        </button>
        <button
          className="primary"
          onClick={() => {
            const cleaned = Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));
            if (!savePreference("quick", cleaned)) notify(tr("この端末に保存できませんでした。"));
            done(cleaned);
          }}
        >
          {tr("保存")}
        </button>
      </div>
    </Sheet>
  );
}
