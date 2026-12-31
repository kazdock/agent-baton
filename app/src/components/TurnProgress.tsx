import { tr } from "../../../shared/i18n";
import { adapterInfo, type Member } from "../lib/board";
import "./TurnProgress.css";

export function TurnProgress({ member, latest = false, compact = false }: {
  member?: Member;
  latest?: boolean;
  compact?: boolean;
}) {
  if (!member) return null;
  const progress = member.progress;
  const newest = latest && member.latestInGroup;
  if (!progress) return newest ? <strong className="turn-progress">{tr("★最新")}</strong> : null;
  const count = progress?.turns ?? 0;
  const adapter = adapterInfo(member.provider);
  const unknown = adapter && !adapter.capabilities.includes("read_messages") ? tr("履歴非対応") : tr("進行未確認");
  const label = progress.state === "unknown" ? unknown : count ? tr("連携後に独自に進んだターン数 +{0}", count)
    : progress.state === "handed_off" ? tr("引継済") : tr("同期済");
  return <span className="turn-progress" title={label}>
    {newest && <strong>{tr("★最新")}</strong>}
    <span className={count ? "turn-scale" : "turn-note"} aria-label={label}>
      {count > 0 && !compact && <span aria-hidden="true">{"•".repeat(Math.min(count, 5))}</span>}
      {count ? `+${count}` : progress.state === "unknown" && compact ? "—" : label}
    </span>
  </span>;
}
