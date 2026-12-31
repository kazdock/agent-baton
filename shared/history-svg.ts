import { tr } from "./i18n";
import type {
  ActivityEvent,
  HistoryData,
  HistoryEvent,
  Provider,
  ParticipantLane,
} from "../shared/history-types";

export type Appearance = "light" | "dark";
export type RenderHistoryOptions = {
  summarizing?: boolean;
};

type Palette = {
  canvas: string;
  canvasBorder: string;
  headerBg: string;
  headerBorder: string;
  lifeline: string;
  text: string;
  muted: string;
  cardBg: string;
  cardBorder: string;
  pillBg: string;
  pillBorder: string;
  warning: string;
  warningBg: string;
  warningBorder: string;
  providers: Record<
    Provider,
    { accent: string; softBg: string; softBorder: string }
  >;
};

function providerTheme(palette: Palette, id: Provider) {
  if (Object.hasOwn(palette.providers, id)) return palette.providers[id];
  return { accent: palette.muted, softBg: palette.cardBg, softBorder: palette.cardBorder };
}

const PALETTES: Record<Appearance, Palette> = {
  dark: {
    canvas: "#141417",
    canvasBorder: "#2A2A32",
    headerBg: "#1E1E24",
    headerBorder: "#32323D",
    lifeline: "#343440",
    text: "#F4F4F6",
    muted: "#9A9AA8",
    cardBg: "#1D1D23",
    cardBorder: "#30303B",
    pillBg: "#1A1A20",
    pillBorder: "#32323E",
    warning: "#FBBF24",
    warningBg: "#2B2414",
    warningBorder: "#78571B",
    providers: {
      Antigravity: {
        accent: "#818CF8",
        softBg: "#1E2036",
        softBorder: "#444B8C",
      },
      Codex: {
        accent: "#34D399",
        softBg: "#142923",
        softBorder: "#246B55",
      },
      Claude: {
        accent: "#FB923C",
        softBg: "#2C1E15",
        softBorder: "#7C4521",
      },
    },
  },
  light: {
    canvas: "#FAFAFC",
    canvasBorder: "#E2E4EC",
    headerBg: "#FFFFFF",
    headerBorder: "#D6D9E4",
    lifeline: "#D4D7E2",
    text: "#18181F",
    muted: "#646778",
    cardBg: "#FFFFFF",
    cardBorder: "#D9DCE7",
    pillBg: "#FFFFFF",
    pillBorder: "#D4D7E3",
    warning: "#B45309",
    warningBg: "#FEF3C7",
    warningBorder: "#F59E0B",
    providers: {
      Antigravity: {
        accent: "#4F46E5",
        softBg: "#EEF2FF",
        softBorder: "#A5B4FC",
      },
      Codex: {
        accent: "#059669",
        softBg: "#ECFDF5",
        softBorder: "#6EE7B7",
      },
      Claude: {
        accent: "#D97706",
        softBg: "#FFF7ED",
        softBorder: "#FDBA74",
      },
    },
  },
};

const FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', sans-serif";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function charUnits(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    code >= 0x1f000
  ) {
    return 1.85;
  }
  if (char === " " || char === "i" || char === "l" || char === "I" || char === "." || char === ",") {
    return 0.65;
  }
  return 1.0;
}

export function textUnits(value: string): number {
  let units = 0;
  for (const ch of value) units += charUnits(ch);
  return units;
}

export function wrapText(
  text: string,
  maxUnits: number,
  maxLines: number,
): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  const chars = Array.from(normalized);
  const lines: string[] = [];
  let current = "";
  let units = 0;
  let index = 0;

  while (index < chars.length) {
    const ch = chars[index];
    const w = charUnits(ch);
    if (current && units + w > maxUnits) {
      if (lines.length === maxLines - 1) {
        let trimmed = current.trimEnd();
        while (trimmed && textUnits(trimmed) + 1.85 > maxUnits) {
          trimmed = Array.from(trimmed).slice(0, -1).join("").trimEnd();
        }
        lines.push(`${trimmed}…`);
        return lines;
      }
      lines.push(current.trimEnd());
      current = ch === " " ? "" : ch;
      units = ch === " " ? 0 : w;
    } else {
      current += ch;
      units += w;
    }
    index += 1;
  }
  if (current.trim()) lines.push(current.trimEnd());
  return lines;
}

export function eventLabel(
  event: HistoryEvent,
  summaries: Record<string, string>,
  options: RenderHistoryOptions = {},
): string {
  const fresh = summaries[event.id] || event.summary;
  if (fresh) return fresh.trim();
  if (
    options.summarizing &&
    event.kind === "activity" &&
    event.phase === "pending" &&
    event.staleSummary
  ) {
    return event.staleSummary.trim();
  }
  return event.fallback.trim();
}

function historyLanes(history: HistoryData) {
  const lanes: ParticipantLane[] = [...history.participantLanes ?? []];
  const byId = new Map(lanes.map((lane, i) => [lane.memberId, i]));
  const byProvider = new Map<Provider, number>();
  lanes.forEach((lane, i) => {
    if (!byProvider.has(lane.provider)) byProvider.set(lane.provider, i);
  });
  function ensureLane(provider: Provider, id?: string, label?: string) {
    const known = id ? byId.get(id) : byProvider.get(provider);
    if (known !== undefined) return;
    const ordinal = lanes.filter(lane => lane.provider === provider).length + 1;
    const i = lanes.length;
    lanes.push({ provider, memberId: id ?? provider, shortLabel: label || (ordinal === 1 ? provider : `${provider} #${ordinal}`),
      ordinal, sessionId: null });
    if (id) byId.set(id, i);
    if (!byProvider.has(provider)) byProvider.set(provider, i);
  }
  if (!lanes.length && !history.events.some(event => event.kind === "activity"
    ? event.memberId : event.senderId || event.recipientId)) {
    for (const provider of history.participants) ensureLane(provider);
  }
  for (const event of history.events) {
    if (event.kind === "activity") ensureLane(event.provider, event.memberId, event.memberLabel);
    else {
      ensureLane(event.sender, event.senderId, event.senderLabel);
      ensureLane(event.recipient, event.recipientId, event.recipientLabel);
    }
  }
  for (const provider of history.participants) ensureLane(provider);
  if (!lanes.length) ensureLane("—");
  function index(provider: Provider, id?: string) {
    return (id ? byId.get(id) : undefined) ?? byProvider.get(provider)!;
  }
  return { lanes, index };
}

function laneSubtitle(lane: ParticipantLane) {
  return lane.pending ? tr("会話未確定") : lane.title || "";
}

function laneGeometry(count: number, width: number): { xs: number[]; boxW: number } {
  if (count <= 1) return { xs: [width / 2], boxW: 360 };
  if (count === 2) return { xs: [176, 504], boxW: 268 };
  return { xs: Array.from({ length: count }, (_, i) => 118 + i * 222), boxW: 204 };
}

function drawParticipantHeader(
  lane: ParticipantLane,
  cx: number,
  y: number,
  width: number,
  palette: Palette,
): string {
  const x = cx - width / 2;
  const theme = providerTheme(palette, lane.provider);
  const subtitle = laneSubtitle(lane);
  const maxUnits = (width - 16) / 7.2;
  const label = wrapText(lane.shortLabel, maxUnits, 1)[0] ?? lane.provider;
  const secondary = wrapText(subtitle, maxUnits, 1)[0];
  return [
    `<g><title>${escapeXml([lane.shortLabel, subtitle].filter(Boolean).join(" · "))}</title>`,
    `<rect x="${x}" y="${y}" width="${width}" height="44" rx="9" fill="${palette.headerBg}" stroke="${palette.headerBorder}" stroke-width="1.2"${lane.pending ? ' stroke-dasharray="4 3"' : ""}/>`,
    `<rect x="${x + 12}" y="${y}" width="${width - 24}" height="3" rx="1.5" fill="${theme.accent}"/>`,
    `<text x="${cx}" y="${y + (secondary ? 19 : 27)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="13" font-weight="600" fill="${palette.text}">${escapeXml(label)}</text>`,
    secondary ? `<text x="${cx}" y="${y + 35}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="11" fill="${palette.muted}">${escapeXml(secondary)}</text>` : "",
    `</g>`,
  ].join("");
}

function drawActivityCard(
  event: ActivityEvent,
  cx: number,
  y: number,
  boxW: number,
  summaries: Record<string, string>,
  palette: Palette,
  summarizing: boolean,
): { svg: string; boxH: number } {
  const theme = providerTheme(palette, event.provider);
  const isPending = event.phase === "pending";
  const isUpdating = Boolean(
    isPending &&
      summarizing &&
      !(summaries[event.id] || event.summary) &&
      event.excerpt.trim(),
  );
  const label = eventLabel(event, summaries, { summarizing });
  const maxUnits = (boxW - 28) / 6.7;
  const lines = wrapText(label, maxUnits, 3);
  const lineH = 17;
  const badgeH = isPending ? 18 : 0;
  const turnMetaH = !isPending && event.turns > 1 ? 13 : 0;
  const boxH = Math.max(38, 18 + badgeH + lines.length * lineH + turnMetaH);
  const x = cx - boxW / 2;
  const fill = isPending ? theme.softBg : palette.cardBg;
  const stroke = isPending ? theme.softBorder : palette.cardBorder;
  const dash = isPending ? ' stroke-dasharray="4 3"' : "";
  const textOpacity = isUpdating ? ' fill-opacity="0.72"' : "";

  const parts: string[] = [
    `<g>`,
    `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.2"${dash}/>`,
    `<rect x="${x + 1}" y="${y + 6}" width="3.5" height="${boxH - 12}" rx="1.75" fill="${theme.accent}"/>`,
  ];

  let textStartY = y + 22;
  if (isPending) {
    const stateText = isUpdating
      ? event.staleSummary
        ? tr("未転送 · 要約を更新中…")
        : tr("未転送 · 要約中…")
      : event.waitingReply
        ? tr("未転送 · 返答待ち")
        : tr("未転送 · 進行中");
    const metaRight = event.turns > 0 ? tr("{0}発言", event.turns) : "";
    parts.push(
      `<text x="${x + 13}" y="${y + 16}" font-family="${FONT_FAMILY}" font-size="10" font-weight="600" fill="${theme.accent}">${escapeXml(stateText)}</text>`,
    );
    if (metaRight) {
      parts.push(
        `<text x="${x + boxW - 10}" y="${y + 16}" text-anchor="end" font-family="${FONT_FAMILY}" font-size="10" fill="${palette.muted}">${escapeXml(metaRight)}</text>`,
      );
    }
    textStartY = y + 34;
  }

  lines.forEach((line, lineIdx) => {
    parts.push(
      `<text x="${x + 13}" y="${textStartY + lineIdx * lineH}" font-family="${FONT_FAMILY}" font-size="12" fill="${palette.text}"${textOpacity}>${escapeXml(line)}</text>`,
    );
  });

  if (!isPending && event.turns > 1) {
    const turnTag = tr("{0}発言", event.turns);
    parts.push(
      `<text x="${x + boxW - 9}" y="${y + boxH - 6}" text-anchor="end" font-family="${FONT_FAMILY}" font-size="9.5" fill="${palette.muted}">${escapeXml(turnTag)}</text>`,
    );
  }

  parts.push(`</g>`);
  return { svg: parts.join(""), boxH };
}

function drawNoticeBanner(
  notice: string,
  y: number,
  width: number,
  palette: Palette,
): { svg: string; height: number } {
  const padX = 24;
  const bannerW = width - padX * 2;
  const maxUnits = (bannerW - 26) / 6.6;
  const lines = wrapText(`⚠ ${notice}`, maxUnits, 2);
  const lineH = 16;
  const height = Math.max(32, 14 + lines.length * lineH);
  const parts: string[] = [
    `<g>`,
    `<rect x="${padX}" y="${y}" width="${bannerW}" height="${height}" rx="8" fill="${palette.warningBg}" stroke="${palette.warningBorder}" stroke-width="1"/>`,
  ];
  lines.forEach((line, idx) => {
    parts.push(
      `<text x="${padX + 12}" y="${y + 20 + idx * lineH}" font-family="${FONT_FAMILY}" font-size="11.5" fill="${palette.warning}">${escapeXml(line)}</text>`,
    );
  });
  parts.push(`</g>`);
  return { svg: parts.join(""), height };
}

export function renderHistorySvg(
  history: HistoryData,
  summaries: Record<string, string>,
  appearance: Appearance,
  options: RenderHistoryOptions = {},
): string {
  const palette = PALETTES[appearance];
  const summarizing = Boolean(options.summarizing);
  const { lanes, index } = historyLanes(history);
  const width = 680 + Math.max(0, lanes.length - 3) * 222;
  const padTop = 18;
  const padBottom = 18;
  const headerH = 44;
  const { xs, boxW } = laneGeometry(lanes.length, width);
  const headerW = Math.min(164, boxW - 10);

  let y = padTop + headerH + 18;
  const bodyParts: string[] = [];
  let transferNo = 0;

  if (history.events.length === 0) {
    const emptyY = y + 28;
    bodyParts.push(
      `<text x="${width / 2}" y="${emptyY}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="13" fill="${palette.muted}">${tr("転送履歴はまだありません")}</text>`,
    );
    y = emptyY + 34;
  }

  for (let i = 0; i < history.events.length; ) {
    const event = history.events[i];
    if (event.kind === "activity" && event.phase === "pending") {
      const rowEvents: ActivityEvent[] = [];
      const seen = new Set<number>();
      while (i < history.events.length) {
        const candidate = history.events[i];
        if (
          candidate.kind !== "activity" ||
          candidate.phase !== "pending" ||
          seen.has(index(candidate.provider, candidate.memberId))
        ) {
          break;
        }
        seen.add(index(candidate.provider, candidate.memberId));
        rowEvents.push(candidate);
        i += 1;
      }
      let maxH = 0;
      for (const item of rowEvents) {
        const idx = index(item.provider, item.memberId);
        const { svg, boxH } = drawActivityCard(
          item,
          xs[idx],
          y,
          boxW,
          summaries,
          palette,
          summarizing,
        );
        bodyParts.push(svg);
        if (boxH > maxH) maxH = boxH;
      }
      y += maxH + 14;
    } else if (event.kind === "activity") {
      const idx = index(event.provider, event.memberId);
      const { svg, boxH } = drawActivityCard(
        event,
        xs[idx],
        y,
        boxW,
        summaries,
        palette,
        summarizing,
      );
      bodyParts.push(svg);
      y += boxH + 14;
      i += 1;
    } else {
      transferNo += 1;
      const fromIdx = index(event.sender, event.senderId);
      const toIdx = index(event.recipient, event.recipientId);
      const x1 = xs[fromIdx];
      const x2 = xs[toIdx];
      const span = Math.abs(x2 - x1);
      const midX = (x1 + x2) / 2;
      const senderTheme = providerTheme(palette, event.sender);

      const dismissed = event.receiptStatus === "dismissed";
      const statusBits: string[] = [];
      if (dismissed) {
        statusBits.push(tr("追跡終了"));
      } else if (!event.confirmed) {
        statusBits.push(event.pasted ? tr("貼り付け済み") : tr("未確認"));
      }
      if (event.scope === "latest") {
        statusBits.push(tr("直近のみ"));
      }

      const rawLabel = eventLabel(event, summaries);
      const prefix = `#${transferNo} `;
      const pillMaxW = Math.max(150, Math.min(span - 18, 360));
      const maxUnits = (pillMaxW - 22) / 6.7;
      const lines = wrapText(prefix + rawLabel, maxUnits, 2);
      const lineH = 16;
      const statusH = statusBits.length > 0 ? 14 : 0;
      const longestUnits = Math.max(
        ...lines.map((l) => textUnits(l)),
        statusBits.length > 0 ? textUnits(statusBits.join(" · ")) * 0.85 : 0,
      );
      const pillW = Math.min(
        pillMaxW,
        Math.max(88, Math.ceil(longestUnits * 6.9) + 22),
      );
      const pillH = 12 + lines.length * lineH + statusH;
      const pillX = midX - pillW / 2;
      const pillY = y;
      const arrowY = pillY + pillH + 10;

      const arrowColor = !dismissed && !event.pasted ? palette.warning : senderTheme.accent;
      const arrowDash = event.confirmed
        ? ""
        : dismissed || event.pasted
          ? ' stroke-dasharray="6 4"'
          : ' stroke-dasharray="3 3"';

      const parts: string[] = [
        `<g>`,
        `<rect x="${pillX.toFixed(1)}" y="${pillY}" width="${pillW.toFixed(1)}" height="${pillH}" rx="7" fill="${!dismissed && !event.pasted ? palette.warningBg : palette.pillBg}" stroke="${!dismissed && !event.pasted ? palette.warning : palette.pillBorder}" stroke-width="1"/>`,
      ];

      lines.forEach((line, lineIdx) => {
        const textY = pillY + 17 + lineIdx * lineH;
        if (lineIdx === 0 && line.startsWith(prefix)) {
          const rest = line.slice(prefix.length);
          parts.push(
            `<text x="${midX.toFixed(1)}" y="${textY}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="11.5" fill="${palette.text}"><tspan font-weight="700" fill="${arrowColor}">${escapeXml(prefix)}</tspan>${escapeXml(rest)}</text>`,
          );
        } else {
          parts.push(
            `<text x="${midX.toFixed(1)}" y="${textY}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="11.5" fill="${palette.text}">${escapeXml(line)}</text>`,
          );
        }
      });

      if (statusBits.length > 0) {
        parts.push(
          `<text x="${midX.toFixed(1)}" y="${pillY + pillH - 6}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="9.5" font-weight="600" fill="${!event.pasted ? palette.warning : palette.muted}">${escapeXml(statusBits.join(" · "))}</text>`,
        );
      }

      const origins = event.senderIds ?? [event.senderId];
      origins.forEach((member, offset) => {
        const x1 = xs[index(event.sender, member)];
        const dir = x2 >= x1 ? 1 : -1;
        const lineStart = x1 + dir * 4;
        const lineEnd = x2 - dir * 10;
        const tipX = x2 - dir * 2;
        const headBack = x2 - dir * 11;
        parts.push(`<g transform="translate(0 ${offset*11})">`,
        `<line x1="${lineStart}" y1="${arrowY}" x2="${lineEnd}" y2="${arrowY}" stroke="${arrowColor}" stroke-width="1.8"${arrowDash}/>`,
        `<circle cx="${x1}" cy="${arrowY}" r="3.5" fill="${arrowColor}"/>`,
        `<polygon points="${tipX},${arrowY} ${headBack},${arrowY - 4.5} ${headBack},${arrowY + 4.5}" fill="${arrowColor}"/>`,
        `</g>`,
        );
      });
      parts.push("</g>");
      bodyParts.push(parts.join(""));
      y = arrowY + 18 + (origins.length - 1)*11;
      i += 1;
    }
  }

  const showFooter = history.events.length >= 6;
  const lifelineEnd = y;
  const footerY = lifelineEnd;
  let bottomY = showFooter ? footerY + headerH + 14 : lifelineEnd;

  const notices = history.notices ?? [];
  for (const notice of notices) {
    const { svg, height } = drawNoticeBanner(notice, bottomY, width, palette);
    bodyParts.push(svg);
    bottomY += height + 10;
  }

  const totalHeight = bottomY + padBottom;

  const lifelines = xs
    .map(
      (x) =>
        `<line x1="${x}" y1="${padTop + headerH}" x2="${x}" y2="${lifelineEnd}" stroke="${palette.lifeline}" stroke-width="1.2" stroke-dasharray="4 4"/>`,
    )
    .join("");

  const headers = lanes
    .map((lane, idx) =>
      drawParticipantHeader(lane, xs[idx], padTop, headerW, palette),
    )
    .join("");

  const footers = showFooter
    ? lanes
        .map((lane, idx) =>
          drawParticipantHeader(
            lane,
            xs[idx],
            footerY,
            headerW,
            palette,
          ),
        )
        .join("")
    : "";

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${totalHeight - 1}" rx="12" fill="${palette.canvas}" stroke="${palette.canvasBorder}" stroke-width="1"/>`,
    lifelines,
    headers,
    ...bodyParts,
    footers,
    `</svg>`,
  ].join("");
}

function escapeMermaid(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/;/g, "；").replace(/</g, "#60;").replace(/>/g, "#62;").replace(/%%/g, "％％").trim();
}

export function renderHistoryMermaid(
  history: HistoryData,
  summaries: Record<string, string>,
): string {
  const lines = ["sequenceDiagram"];
  const { lanes, index } = historyLanes(history);
  const useAliases = !!history.participantLanes?.length || lanes.some(lane => lane.shortLabel !== lane.provider) ||
    new Set(lanes.map(lane => lane.provider)).size < lanes.length;
  const aliases = lanes.map((lane, i) => useAliases ? `P${i + 1}` : lane.provider);
  for (const [i, lane] of lanes.entries()) {
    const display = [lane.shortLabel, laneSubtitle(lane)].filter(Boolean).map(escapeMermaid).join("<br/>");
    lines.push(`    participant ${aliases[i]}${useAliases ? " as " + display : ""}`);
  }
  for (const event of history.events) {
    const label = escapeMermaid(eventLabel(event, summaries));
    if (event.kind === "activity") {
      const prefix =
        event.phase === "pending"
          ? event.waitingReply
            ? tr("[返答待ち] ")
            : tr("[進行中] ")
          : "";
      lines.push(`    Note over ${aliases[index(event.provider, event.memberId)]}: ${prefix}${label}`);
    } else {
      const arrow = event.confirmed ? "->>" : "-->>";
      const suffix = event.confirmed
        ? ""
        : event.receiptStatus === "dismissed"
          ? tr(" (追跡終了)")
          : event.pasted
            ? tr(" (貼り付け済み)")
            : tr(" (未確認)");
      for (const member of event.senderIds ?? [event.senderId]) {
        lines.push(`    ${aliases[index(event.sender, member)]}${arrow}${aliases[index(event.recipient, event.recipientId)]}: ${label}${suffix}`);
      }
    }
  }
  return lines.join("\n");
}
