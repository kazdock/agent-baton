import { backendText, tr, language } from "../../../shared/i18n";
import { TurnProgress } from "./TurnProgress";
import { providerStyle, adapterInfo } from "../lib/board";
import { workspaceContentTop } from "../lib/workspaceViewport";
import { DiagnosticCopy } from "./HarnessDiagnostic";
import { PermissionContext } from "../hooks/useDesktopPermission";
import { Fragment, type ReactElement, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RouteOption } from "../../../shared/transfer-types";
import { cardUpdatedAt, groupParticipants, describe, project, providers, relativeTime, sessionKey, summarizeGroupStatus, summary, unreadCountLabel, warning, type BatonGroup, type Inventory, type Provider, type ProviderInventory, type Selection, type Session } from "../lib/board";
import type { BatonOrigin } from "./BatonBridge";

interface AnchorState {
  role: "source" | "target";
  label: string;
  scrollTo: () => void;
}

interface Props {
  statusTime: number;
  columnIndex: number;
  provider: Provider;
  data?: ProviderInventory;
  onDismissDiagnostic: (report: NonNullable<ProviderInventory["diagnostics"]>[number]) => void;
  dates?: (string | null)[];
  headings: ReadonlyMap<number, string>;
  rows: (Session | null)[];
  groupsBySession: ReadonlyMap<string, BatonGroup>;
  onHoverCard: (card?: Selection) => void;
  activeOrigin?: BatonOrigin;
  directPartners?: ReadonlySet<string> | null;
  transferMode?: boolean;
  transferDisabled?: boolean;
  sourceProvider?: Provider;
  sourceLabel?: string;
  targetLabel?: string;
  newChatNotice?: string | null;
  topSlots?: RouteOption[];
  activeRouteValue?: string;
  optionBySessionId?: ReadonlyMap<string, RouteOption>;
  memberLabels?: ReadonlyMap<string, string>;
  onSelectOption?: (option: RouteOption) => void;
  onHoverOption?: (option?: RouteOption) => void;
  onCycleColumn?: () => void;
  searching: boolean;
  loading: boolean;
  actions?: ReactElement;
  openDrafts: (groupId: string) => void;
  selectedId?: string;
  openingId?: string;
  failedId?: string;
  extraSources?: string[];
  cursorValue?: string;
  sourceId?: string;
  targetId?: string;
  inventory?: Inventory;
  bindingMode?: boolean;
  eligible?: Set<string | null | undefined>;
  onSelect: (session: Session) => void;
  onOpen?: (session: Session) => void;
}

function WorkspaceBands({ headings, showLabel, children }: {
  headings: ReadonlyMap<number, string>;
  showLabel: boolean;
  children: ReactElement[];
}) {
  if (!headings.size) return <>{children}</>;
  const bands = [...headings];
  return <>{bands.map(([start, label], index) => (
    <div className="workspace-band" key={start}>
      <div className="band-heading">{showLabel && <h3 title={label}>{label}</h3>}</div>
      {children.slice(start, bands[index + 1]?.[0])}
    </div>
  ))}</>;
}

type HeadingProps = Pick<Props, "provider" | "columnIndex" | "data" | "statusTime" | "searching" |
  "onDismissDiagnostic" | "transferMode" | "transferDisabled" | "onCycleColumn">;

export function ProviderHeading({ provider, columnIndex, data, statusTime, searching, count,
  onDismissDiagnostic, transferMode, transferDisabled, onCycleColumn, heading }: HeadingProps & {
    count: number;
    heading?: React.Ref<HTMLDivElement>;
  }) {
  const total = data?.sessions.length ?? 0;
  const counts = summary(data?.sessions ?? [], statusTime);
  const unreadLabel = unreadCountLabel(provider, counts, total);
  const denied = useContext(PermissionContext)?.status?.trusted === false;
  const reports = data?.diagnostics ?? [];
  const warnings = new Set(data?.warnings?.filter(code => {
    if (code.endsWith("_sidebar_unrecognized") && reports.some(r => r.stage.endsWith(".sidebar_row"))) return false;
    return !denied || !adapterInfo(provider)?.sidebar || !code.endsWith("_unread_unavailable");
  }).map(code => warning(provider, code)).filter(message => message !== null));
  if (data?.error) warnings.add(tr("一覧を取得できませんでした（{0}）", backendText(data.error)));
  const time = (ms: number) => {
    const date = new Date(ms);
    const clock = date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
    return date.toDateString() === new Date().toDateString() ? clock : `${date.toLocaleDateString(language)} ${clock}`;
  };
  const summaryChips = [
    counts.error > 0 && { tone: "error", text: tr("エラー {0}", counts.error) },
    counts.attention > 0 && { tone: "attention", text: tr("要確認 {0}", counts.attention) },
    counts.running > 0 && { tone: "running", text: tr("稼働 {0}", counts.running) },
    counts.reply > 0 && { tone: "reply", text: tr("返答あり {0}", counts.reply) },
  ].filter((item): item is { tone: string; text: string } => Boolean(item));

  return <div className="column-heading" ref={heading} style={providerStyle(provider)}>
      <div className="column-heading-label">
        <h2 className="pill">{adapterInfo(provider)?.name ?? provider}</h2>
        <div className="column-warning-slot">
          {(warnings.size > 0 || reports.length > 0) && <details className="column-warning" onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }} onKeyDown={event => {
            if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey || !event.currentTarget.open) return;
            event.stopPropagation();
            event.currentTarget.querySelector("summary")?.focus({ preventScroll: true });
            event.currentTarget.open = false;
          }}>
            <summary aria-label={reports.length ? tr("{0} の連携に関する警告", provider) : tr("{0} の一覧取得に関する警告", provider)} title={tr("警告の詳細")}
              onClick={event => event.currentTarget.focus({ preventScroll: true })}>!</summary>
            <ul className="column-warning-panel" tabIndex={0}>
              {reports.map(report => <li className="column-diagnostic" key={report.feature}>
                <span>{backendText(report.message)}</span>
                <small>{tr("初回")} {time(report.firstSeenAtMs)} {tr("· 最終")} {time(report.lastSeenAtMs)}（{report.count}{tr("回） · 次回成功時またはアプリ更新時に消えます")}</small>
                <DiagnosticCopy report={JSON.stringify(report, null, 2)} onDismiss={() => onDismissDiagnostic(report)}/>
              </li>)}
              {[...warnings].map(message => <li key={message}>{message}</li>)}
            </ul>
          </details>}
        </div>
      </div>
      {transferMode ? (
        <div className="column-summary">
          <small className="column-count">{searching && count + "/"}{total}{tr("件")}</small>
          {columnIndex < 9 && <button
            type="button"
            className="col-shortcut-btn"
            disabled={transferDisabled || !onCycleColumn}
            title={tr("{0} 列の宛先を切り替え（⌘{1}）", provider, columnIndex + 1)}
            onClick={onCycleColumn}
          ><kbd>⌘{columnIndex + 1}</kbd></button>}
        </div>
      ) : data && !data.error && <div className="column-summary">
        <small className="column-count">{searching && count + "/"}{total}{tr("件")}</small>
        {summaryChips.map(chip => <span key={chip.tone} className={"summary-chip " + chip.tone}>{chip.text}</span>)}
        {unreadLabel && <small title={adapterInfo(provider)?.starred && counts.unreadKnown < total
          ? tr("Code タブのサイドバーで会話名と未読状態を確認できた件数です。") : undefined} className={counts.unread ? "summary-chip unread" : "column-count"}>{unreadLabel}</small>}
      </div>}
    </div>;
}

export function SessionColumn({
  statusTime,
  columnIndex,
  provider,
  data,
  onDismissDiagnostic,
  rows,
  dates = [],
  headings,
  searching,
  loading,
  onHoverCard,
  activeOrigin,
  directPartners,
  groupsBySession,
  transferMode,
  transferDisabled,
  sourceProvider,
  sourceLabel,
  targetLabel,
  newChatNotice,
  topSlots,
  activeRouteValue,
  optionBySessionId,
  memberLabels,
  onSelectOption,
  onHoverOption,
  onCycleColumn,
  selectedId, actions, openDrafts,
  openingId,
  failedId,
  sourceId, extraSources, cursorValue,
  targetId,
  inventory,
  bindingMode,
  eligible,
  onSelect,
  onOpen,
}: Props) {
  const columnRef = useRef<HTMLElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const topAnchorRow = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [anchors, setAnchors] = useState<{ top: AnchorState[]; bottom: AnchorState[] }>({ top: [], bottom: [] });

  useLayoutEffect(() => {
    const element = heading.current!;
    const anchorRow = topAnchorRow.current!;
    const update = () => {
      const style = columnRef.current!.style;
      style.setProperty("--heading-height", element.offsetHeight + "px");
      style.setProperty("--top-anchor-height", anchorRow.offsetHeight + "px");
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(anchorRow);
    return () => observer.disconnect();
  }, []);

  // Scroll target into view when switching destination (prioritize target over source so same-column switching scrolls properly)
  useEffect(() => {
    const container = list.current;
    if (!container) return;
    if (transferMode && activeRouteValue) {
      const slot = container.querySelector<HTMLElement>(`.transfer-slot[data-route-value="${CSS.escape(activeRouteValue)}"]`);
      if (slot) {
        slot.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    const id = targetId ?? sourceId;
    if (id) container.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [transferMode, activeRouteValue, targetId, sourceId]);

  const topSlotsKey = topSlots?.map(o => o.value).join("|") ?? "";

  // Compute off-screen sticky anchor pills for source/target in this column during transfer mode
  useEffect(() => {
    if (!transferMode || (!sourceId && !targetId && !activeRouteValue)) {
      setAnchors(prev => (prev.top.length || prev.bottom.length ? { top: [], bottom: [] } : prev));
      return;
    }
    const columnEl = columnRef.current;
    const scrollEl = list.current;
    const headingEl = heading.current;
    if (!columnEl || !scrollEl || !headingEl) return;
    const boardEl = columnEl.closest<HTMLElement>(".board");

    let rafId: number | null = null;
    const compute = () => {
      const scrollStyle = getComputedStyle(scrollEl);
      const usesColumnScroll = scrollStyle.overflowY === "auto" || scrollStyle.overflowY === "scroll";
      const viewport = usesColumnScroll ? scrollEl.getBoundingClientRect() : (boardEl?.getBoundingClientRect() ?? scrollEl.getBoundingClientRect());
      const topEdge = workspaceContentTop(columnEl, Math.max(viewport.top, headingEl.getBoundingClientRect().bottom));
      const bottomEdge = viewport.bottom;

      const topList: AnchorState[] = [];
      const bottomList: AnchorState[] = [];

      const checkElement = (el: HTMLElement | null, role: "source" | "target", label: string) => {
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (!rect.height) return;
        const center = rect.top + rect.height / 2;
        const entry: AnchorState = {
          role,
          label,
          scrollTo: () => el.scrollIntoView({ block: "center", behavior: "smooth" }),
        };
        if (center < topEdge + 4) topList.push(entry);
        else if (center > bottomEdge - 4) bottomList.push(entry);
      };

      if (sourceId) {
        const srcEl = scrollEl.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(sourceId)}"]`);
        checkElement(srcEl, "source", sourceLabel || tr("送信元 · {0}", provider));
      }
      const targetSlotEl = activeRouteValue
        ? scrollEl.querySelector<HTMLElement>(`.transfer-slot[data-route-value="${CSS.escape(activeRouteValue)}"]`)
        : null;
      const targetCardEl = !targetSlotEl && targetId
        ? scrollEl.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(targetId)}"]`)
        : null;
      const targetEl = targetSlotEl ?? targetCardEl;
      if (targetEl) {
        checkElement(targetEl, "target", targetLabel || tr("送信先 · {0}", provider));
      }

      setAnchors(prev => {
        const same = (a: AnchorState[], b: AnchorState[]) =>
          a.length === b.length && a.every((x, i) => x.role === b[i].role && x.label === b[i].label);
        if (same(prev.top, topList) && same(prev.bottom, bottomList)) return prev;
        return { top: topList, bottom: bottomList };
      });
    };

    const schedule = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        compute();
      });
    };

    schedule();
    scrollEl.addEventListener("scroll", schedule, { passive: true });
    boardEl?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(scrollEl);
    if (boardEl) observer.observe(boardEl);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scrollEl.removeEventListener("scroll", schedule);
      boardEl?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
    };
  }, [transferMode, sourceId, targetId, activeRouteValue, sourceLabel, targetLabel, provider, rows, topSlotsKey]);

  // Status and group details depend on the inventory and clock. Reuse them
  // while the user is typing or moving between destinations.
  const cards = useMemo(() => rows.map(s => {
    if (!s) return null;
    const state = describe(s, statusTime);
    const activeStatus = state.tone !== "idle" && state.tone !== "unknown";
    const statusTitle = [state.detail ?? state.label, state.sideDetail, state.alsoUnread && tr("未読"), state.originLabel].filter(Boolean).join(" · ");
    const group = groupsBySession.get(s.id);
    const member = group?.members.find(m => m.provider === provider && m.id === s.id);
    const participants = group ? groupParticipants(group) : [];
    const sameProvider = participants.filter(m => m.provider === provider);
    const shortLabel = sameProvider.length > 1
      ? sameProvider.find(m => "id" in m && m.id === s.id)?.shortLabel : undefined;
    const groupStatus = group ? summarizeGroupStatus(group, inventory) : null;
    const status = activeStatus ? (
      <span className={"status-badge " + state.tone} title={statusTitle}>
        <i aria-hidden="true" className={"status-glyph " + state.tone + (state.pulsing ? " pulsing" : "")}/>
        <span>{state.label}</span>
        {state.alsoUnread && <i className="also-unread-dot" title={tr("未読")} aria-label={tr("未読")}/>}
      </span>
    ) : (
      <span className={"status-quiet " + state.tone} title={statusTitle}>{state.label}</span>
    );
    const title = <span className="card-title">{s.title || tr("（無題）")}</span>;
    return { session: s, group, groupStatus, member, shortLabel, tone: activeStatus ? state.tone : undefined,
      title, time: relativeTime(cardUpdatedAt(s)), status };
  }), [rows, statusTime, groupsBySession, provider, inventory]);

  const count = rows.filter(Boolean).length;
  const isSameProviderAsSource = transferMode && sourceProvider === provider;
  const hasNewSlot = !!topSlots?.some(s => s.kind === "new");

  return <section ref={columnRef} style={providerStyle(provider)} className={"column " + (adapterInfo(provider)?.directory ? "external" : provider)} aria-label={provider}>
    <ProviderHeading heading={heading} count={count} {...{provider, columnIndex, data, statusTime, searching,
      onDismissDiagnostic, transferMode, transferDisabled, onCycleColumn}}/>
    <div className="column-notices">
      {data && !data.error && !count && <p className="empty">{searching ? tr("該当なし") : tr("セッションはありません")}</p>}
    </div>
    <div className="column-anchors-top" ref={topAnchorRow}>
      {anchors.top.map(anchor => (
        <button
          key={anchor.role}
          type="button"
          className="offscreen-anchor"
          data-anchor-role={anchor.role}
          data-provider={provider}
          onClick={anchor.scrollTo}
        >
          <span className="anchor-text">↑ {anchor.label}</span>
          <small>{tr("戻る")}</small>
        </button>
      ))}
    </div>
    <div className="scroll" ref={list}>
      {loading && <div aria-label={tr("読み込み中")}>{[0, 1, 2].map(i => <div key={i} className="skeleton"/>)}</div>}

      {transferMode && (sourceLabel || topSlots?.length || newChatNotice || adapterInfo(provider)?.projectWorkspace) ? (
        <div className="transfer-slots">
          {topSlots?.map(option => {
            const isTarget = activeRouteValue === option.value;
            const isPendingSlot = option.kind === "linked" && !!option.pending;
            const slotTitle = option.kind === "new"
              ? `＋ ${isSameProviderAsSource ? tr("{0} で別の{1}", provider, option.label) : tr("{0} で{1}", provider, option.label)}`
              : option.label;
            const slotSubtitle = option.kind === "new"
              ? (isSameProviderAsSource ? tr("同じアプリの別セッションとして追加") : tr("新しい会話を作成して追加"))
              : tr("この下書きの宛先を再利用");
            return (
              <button
                key={option.value}
                type="button"
                className="transfer-slot"
                data-route-value={option.value} data-picker-cursor={cursorValue===option.value || undefined}
                data-member-id={option.memberId ?? undefined}
                data-provider={provider}
                data-col={columnIndex}
                data-target={isTarget || undefined}
                data-group-slot={isPendingSlot || undefined}
                disabled={transferDisabled}
                onMouseEnter={() => !transferDisabled && onHoverOption?.(option)}
                onMouseLeave={() => onHoverOption?.(undefined)}
                onClick={() => onSelectOption?.(option)}
              >
                <span className="card-line">
                  <span className="card-title">{slotTitle}</span>
                  {isTarget && <b className="endpoint-badge target">{option.kind === "new" ? tr("送信先（新規）") : tr("送信先")}</b>}
                </span>
                <span className="card-line card-meta">
                  <span className="project">{slotSubtitle}</span>
                </span>
              </button>
            );
          })}
          {newChatNotice && !hasNewSlot && (
            <small className="slot-notice" title={backendText(newChatNotice)}>{backendText(newChatNotice)}</small>
          )}
        </div>
      ) : null}

      <WorkspaceBands headings={headings} showLabel={provider === providers[0]}>
      {cards.map((card, index) => {
        if (!card) return <div key={"slot-" + index} className="empty-slot" aria-hidden="true"/>;
        const { session: s, group, groupStatus, tone, status, title, time, member, shortLabel } = card;
        const activeMember = !!group && !!activeOrigin && group.id === activeOrigin.groupId;
        const isOrigin = activeMember && activeOrigin.column === columnIndex && activeOrigin.id === s.id;
        const isPartner = !transferMode && !!activeOrigin && !isOrigin
          && (directPartners != null ? directPartners.has(sessionKey(provider, s.id)) : true);
        const notchOnLeft = activeOrigin && (activeOrigin.column < columnIndex ||
          (activeOrigin.column === columnIndex && columnIndex === providers.length - 1));
        const partnerSide = isPartner ? (notchOnLeft ? "left" : "right") : undefined;
        const action = s.id === openingId ? tr("開いています…") : s.id === failedId ? tr("開けませんでした") : undefined;
        const isSource = s.id === sourceId || extraSources?.includes(s.id);
        const cardOption = optionBySessionId?.get(s.id);
        const linkedSelection = cardOption?.kind === "linked";
        const isTarget = transferMode
          ? (cardOption ? activeRouteValue === cardOption.value : s.id === targetId)
          : s.id === targetId;
        const targetLabel = cardOption?.joinGroupNumber
          ? tr("送信先（#{0} へ合流）", cardOption.joinGroupNumber)
          : linkedSelection ? tr("送信先") : tr("送信先（追加）");
        const endpoint = isSource ? tr("送信元") : isTarget ? targetLabel : undefined;
        const memberTag = memberLabels?.get(s.id) ?? shortLabel;
        const pastedPendingCount = groupStatus?.pastedPendingCount ?? 0;
        const isDisabled = eligible ? !eligible.has(s.id) : false;
        const isBindCandidate = !!(bindingMode && !isDisabled);
        const isDimmed = !!(transferMode && !isDisabled && !isSource && !isTarget && !linkedSelection);
        const cardEndpoint = endpoint ?? (isBindCandidate ? tr("紐付け先") : undefined);

        const canReview = !eligible && !!group?.unconfirmed?.length;
        const badges = groupStatus && <>
          {groupStatus.unpastedPendingCount > 0 && <span className="group-pill error">{tr("貼付未確認")} {groupStatus.unpastedPendingCount}</span>}
          {pastedPendingCount > 0 && <span className="group-pill attention">{tr("未紐付け")} {pastedPendingCount}</span>}
          {groupStatus.existingUnconfirmed.length > 0 && <span className="group-pill attention">{tr("未確認")} {groupStatus.existingUnconfirmed.length}</span>}
        </>;
        return <Fragment key={s.id}>
        {dates[index] && <h3 className="update-heading">{dates[index]}</h3>}
        <div className="card-row">
        <button
          type="button"
          className="card"
          data-id={s.id}
          data-route-value={cardOption?.value} data-picker-cursor={!!cursorValue && cursorValue===cardOption?.value || undefined}
          data-provider={provider}
          data-col={columnIndex}
          data-status={tone}
          data-linked={group ? true : undefined}
          data-role={linkedSelection || undefined}
          data-source={isSource || undefined}
          data-dimmed={isDimmed || undefined}
          data-baton-member={activeMember || undefined}
          data-partner={isPartner || undefined}
          data-side={partnerSide}
          onMouseEnter={() => {
            if (transferMode) {
              if (!isDisabled && cardOption) onHoverOption?.(cardOption);
            } else if (!eligible) {
              onHoverCard(group ? { column: columnIndex, id: s.id } : undefined);
            }
          }}
          onMouseLeave={() => {
            if (transferMode) onHoverOption?.(undefined);
            else onHoverCard(undefined);
          }}
          data-target={isTarget || isBindCandidate || undefined}
          data-bind-candidate={isBindCandidate || undefined}
          disabled={isDisabled}
          aria-pressed={eligible ? isSource : s.id === selectedId}
          tabIndex={transferMode ? -1 : (isBindCandidate || s.id === selectedId) ? 0 : -1}
          aria-busy={s.id === openingId}
          onClick={event => {
            if (onOpen) event.currentTarget.focus({ preventScroll: true });
            onSelect(s);
          }}
          onDoubleClick={() => onOpen?.(s)}
          onKeyDown={event => {
            if (!onOpen || event.key !== "Enter" || event.metaKey || event.ctrlKey || event.altKey ||
                event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat) onOpen(s);
          }}>
          <span className="arrival-ring" aria-hidden="true"/>
          <span className="edge-notch" aria-hidden="true"/>
          <span className="card-line">
            {s.pinned && <span className="pin-mark" role="img" aria-label={adapterInfo(provider)?.starred ? tr("スター付き") : tr("ピン留め")}>{adapterInfo(provider)?.starred ? "★" : "📌"}</span>}
            {memberTag && <span className="member-tag">{memberTag}</span>}
            {title}
            <small className="time">{member?.latestInGroup && <b>{tr("★最新")} </b>}{time}</small>
          </span>
          <span className="card-line card-meta">
            {status}
            <span className="project">{action || project(s)}</span>
            {cardEndpoint && <b className={"endpoint-badge " + (isSource ? "source" : "target")}>{cardEndpoint}</b>}
          </span>
        </button>
          {group && groupStatus && <span className="card-line card-group" title={group.title}>
            <b>{tr("連携")}</b>
            <span className="participants" aria-label={[
              ...groupStatus.activeMembers.map(({ member }) => member.shortLabel ?? member.provider),
              groupStatus.unpastedPendingCount > 0 ? tr("貼付未確認 {0}", groupStatus.unpastedPendingCount) : null,
              pastedPendingCount > 0 ? tr("未紐付け {0}", pastedPendingCount) : null,
              groupStatus.existingUnconfirmed.length > 0 ? tr("未確認 {0}", groupStatus.existingUnconfirmed.length) : null,
              groupStatus.archivedMembers.length > 0 ? tr("アーカイブ {0}", groupStatus.archivedMembers.length) : null,
              groupStatus.offlistMembers.length > 0 ? tr("一覧外 {0}", groupStatus.offlistMembers.length) : null,
            ].filter(Boolean).join("・")}>
              {groupStatus.activeMembers.map(({ member }) => <i key={member.memberId ?? (member.provider + member.id)}
                className="agent-dot" style={providerStyle(member.provider)} title={member.shortLabel ?? member.provider}/>)}
              {canReview ? <button type="button" className="review-drafts" title={tr("未確認の転送を確認")}
                tabIndex={selectedId === s.id ? 0 : -1} onClick={() => openDrafts(group.id)}>{badges}</button> : badges}
              {groupStatus.archivedMembers.length > 0 && <span className="group-pill muted">{tr("アーカイブ")} {groupStatus.archivedMembers.length}</span>}
              {groupStatus.offlistMembers.length > 0 && <span className="group-pill muted">{tr("一覧外")} {groupStatus.offlistMembers.length}</span>}
            </span>
            <TurnProgress member={member}/>
            <span className="partner-pill" aria-hidden={!isPartner || undefined}><i className="pill-dot" aria-hidden="true"/>{tr("連携先")}</span>
          </span>}
        {selectedId === s.id && actions}
        </div></Fragment>;
      })}
      </WorkspaceBands>
    </div>
    <div className="column-anchors-bottom">
      {anchors.bottom.map(anchor => (
        <button
          key={anchor.role}
          type="button"
          className="offscreen-anchor"
          data-anchor-role={anchor.role}
          data-provider={provider}
          onClick={anchor.scrollTo}
        >
          <span className="anchor-text">↓ {anchor.label}</span>
          <small>{tr("戻る")}</small>
        </button>
      ))}
    </div>
  </section>;
}
