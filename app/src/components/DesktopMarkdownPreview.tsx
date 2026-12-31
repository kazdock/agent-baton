import { tr } from "../../../shared/i18n";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { Menu } from "@tauri-apps/api/menu";
import { memo, type MouseEvent } from "react";
import type { NoticeTone } from "../hooks/useComposer";
import { copyText, openExternalUrl, revealInFinder } from "../lib/backend";
import { MarkdownActions, MarkdownPreview, type LinkTarget } from "./MarkdownPreview";

type Notify = (message: string, tone?: NoticeTone) => void;

type LinkMenuEntry =
  | "separator"
  | { id: string; text: string; enabled?: boolean; run: () => void };

interface LinkRunner {
  openUrl: (url: string, background: boolean) => void;
  revealFile: (path: string) => void;
  copy: (value: string, message: string) => void;
}

function runPrimaryLinkAction(
  target: LinkTarget,
  modifiers: { metaKey: boolean; altKey: boolean },
  runner: LinkRunner,
) {
  if (modifiers.altKey) {
    runner.copy(target.copyValue, target.kind === "url" ? tr("リンクをコピーしました。") : tr("パスをコピーしました。"));
    return;
  }
  if (target.kind === "url") {
    runner.openUrl(target.url, modifiers.metaKey);
    return;
  }
  // Stage 1 keeps copying file references on primary click until a preferred editor is configured.
  runner.copy(target.copyValue, tr("パスをコピーしました。"));
}

function linkMenuActions(target: LinkTarget, runner: LinkRunner): LinkMenuEntry[] {
  if (target.kind === "url") {
    const actions: LinkMenuEntry[] = [
      {id: "open-url", text: tr("デフォルトブラウザで開く"), run: () => runner.openUrl(target.url, false)},
      {id: "open-url-background", text: tr("背面で開く"), run: () => runner.openUrl(target.url, true)},
      "separator",
      {id: "copy-url", text: tr("リンクをコピー"), run: () => runner.copy(target.copyValue, tr("リンクをコピーしました。"))},
    ];
    if (target.markdown) {
      actions.push({
        id: "copy-markdown-link",
        text: tr("Markdown リンクをコピー"),
        run: () => runner.copy(target.markdown!, tr("Markdown リンクをコピーしました。")),
      });
    }
    return actions;
  }
  const actions: LinkMenuEntry[] = [
    {
      id: "reveal-in-finder",
      text: tr("Finder で表示"),
      enabled: target.path.startsWith("/") && !target.path.startsWith("//"),
      run: () => runner.revealFile(target.path),
    },
    "separator",
    {id: "copy-file-path", text: tr("パスをコピー"), run: () => runner.copy(target.copyValue, tr("パスをコピーしました。"))},
  ];
  if (target.line !== undefined) {
    actions.push({
      id: "copy-bare-file-path",
      text: tr("行番号なしでパスをコピー"),
      run: () => runner.copy(target.path, tr("パスをコピーしました。")),
    });
  }
  return actions;
}

let activeLinkMenu: Menu | null = null;
let linkMenuGeneration = 0;

async function popupLinkMenu(entries: LinkMenuEntry[], at?: LogicalPosition) {
  const generation = ++linkMenuGeneration;
  const previous = activeLinkMenu;
  activeLinkMenu = null;
  await previous?.close().catch(() => {});
  if (generation !== linkMenuGeneration) return;
  const menu = await Menu.new({
    items: entries.map((entry, index) =>
      entry === "separator"
        ? {item: "Separator" as const}
        : {
            id: `link-${generation}-${index}`,
            text: entry.text,
            enabled: entry.enabled ?? true,
            action: () => entry.run(),
          },
    ),
  });
  if (generation !== linkMenuGeneration) {
    void menu.close().catch(() => {});
    return;
  }
  activeLinkMenu = menu;
  try {
    await menu.popup(at);
  } catch (error) {
    if (activeLinkMenu === menu) activeLinkMenu = null;
    void menu.close().catch(() => {});
    throw error;
  }
}

function DesktopLink({target, notify}: {target: LinkTarget; notify?: Notify}) {
  const runner: LinkRunner = {
    openUrl(url, background) {
      void openExternalUrl(url, background).catch(cause => notify?.(String(cause), "warning"));
    },
    revealFile(path) {
      void revealInFinder(path).catch(cause => notify?.(String(cause), "warning"));
    },
    copy(value, message) {
      void copyText(value).then(
        () => notify?.(message),
        cause => notify?.(String(cause), "warning"),
      );
    },
  };
  const tooltip = target.kind === "url"
    ? tr("{0}（クリックで開く / ⌘クリックで背面 / ⌥クリックでコピー）", target.url)
    : tr("{0}（クリックでコピー / 右クリックでメニュー）", target.copyValue);

  function handleClick(event: MouseEvent<HTMLButtonElement>) {
    // On macOS, Ctrl+click triggers the context menu and must not also fire the primary action.
    if (event.ctrlKey || event.button !== 0) return;
    runPrimaryLinkAction(target, {metaKey: event.metaKey, altKey: event.altKey}, runner);
  }

  function handleAuxClick(event: MouseEvent<HTMLButtonElement>) {
    if (event.button === 1 && target.kind === "url") {
      event.preventDefault();
      runner.openUrl(target.url, true);
    }
  }

  function handleContextMenu(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const keyboardInvoked = event.button === 0 && !event.ctrlKey && event.clientX === 0 && event.clientY === 0;
    const rect = keyboardInvoked ? event.currentTarget.getBoundingClientRect() : null;
    const at = rect ? new LogicalPosition(Math.round(rect.left), Math.round(rect.bottom)) : undefined;
    void popupLinkMenu(linkMenuActions(target, runner), at).catch(
      () => notify?.(tr("メニューを表示できませんでした。"), "warning"),
    );
  }

  return <button type="button" className={target.kind} title={tooltip}
    onClick={handleClick} onAuxClick={handleAuxClick} onContextMenu={handleContextMenu}>
    {target.name}
  </button>;
}

export const DesktopMarkdownPreview = memo(function DesktopMarkdownPreview({
  text, foldCode, onNotify,
}: {
  text: string; foldCode?: boolean; onNotify?: Notify;
}) {
  return <MarkdownActions value={{copyText, renderLink: target => <DesktopLink target={target} notify={onNotify}/>}}>
    <MarkdownPreview text={text} foldCode={foldCode}/>
  </MarkdownActions>;
});
