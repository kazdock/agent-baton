import { tr } from "../../shared/i18n";
import { isTauri } from "@tauri-apps/api/core";
import { Menu, Submenu } from "@tauri-apps/api/menu";
import { getCurrentWebview } from "@tauri-apps/api/webview";

const levels = [75, 80, 90, 100, 110, 125, 150, 175, 200];
const storageKey = "display-zoom";
type Step = -1 | 0 | 1;

async function installMenu(change: (step: Step) => void) {
  const menu = await Menu.default();
  for (const item of await menu.items()) {
    if (!(item instanceof Submenu) || await item.text() !== "View") continue;
    // Only the capture listener handles keystrokes, including layout-specific aliases.
    await item.append([
      { item: "Separator" },
      { text: tr("拡大　⌘+"), action: () => change(1) },
      { text: tr("縮小　⌘−"), action: () => change(-1) },
      { text: tr("実際のサイズ　⌘0"), action: () => change(0) },
    ]);
    await menu.setAsAppMenu();
    return;
  }
  throw new Error("View menu missing");
}

export function installZoom() {
  if (!isTauri()) return;
  const webview = getCurrentWebview();
  const badge = document.createElement("div");
  badge.className = "zoom-badge";
  badge.popover = "manual";
  badge.setAttribute("role", "status");
  if (!("showPopover" in HTMLElement.prototype)) badge.hidden = true;
  document.body.append(badge);
  let timer: number;
  function show(message: string) {
    badge.textContent = message;
    if (badge.showPopover) {
      if (badge.matches(":popover-open")) badge.hidePopover();
      badge.showPopover();
    }
    else badge.hidden = false;
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (badge.hidePopover) badge.hidePopover();
      else badge.hidden = true;
    }, 1100);
  }

  let current = 100;
  let pending = Promise.resolve();
  function enqueue(step?: Step) {
    pending = pending.then(async () => {
      let next = 100;
      if (step === undefined) {
        next = Number(localStorage.getItem(storageKey));
        if (!levels.includes(next)) return;
      } else if (step !== 0) {
        next = levels[levels.indexOf(current) + step] ?? current;
      }
      if (next !== current) {
        await webview.setZoom(next / 100);
        current = next;
      }
      if (step !== undefined) {
        show(tr("表示倍率 {0}%", current));
        localStorage.setItem(storageKey, String(current));
      }
    }).catch(error => {
      console.error(error);
      show(tr("表示倍率の変更または保存に失敗しました"));
    });
  }
  enqueue(); // Restore before processing the first keystroke.

  window.addEventListener("keydown", event => {
    if (!event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    const { key, shiftKey } = event;
    let step: Step;
    if (key === "+" || key === "=" || (shiftKey && key === ";")) step = 1;
    else if (!shiftKey && key === "-") step = -1;
    else if (!shiftKey && key === "0") step = 0;
    else return;
    event.preventDefault();
    event.stopPropagation();
    enqueue(step);
  }, true);
  void installMenu(enqueue).catch(console.error);
}
