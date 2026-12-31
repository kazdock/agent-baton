import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const providers = ["Antigravity", "Codex", "Claude"];
let buildDirectory;
let browser;

before(async () => {
  buildDirectory = await mkdtemp(join(tmpdir(), "baton-ui-"));
  const vite = fileURLToPath(new URL("../../node_modules/vite/bin/vite.js", import.meta.url));
  execFileSync(process.execPath, [vite, "build", "--base=./", "--outDir", buildDirectory, "--emptyOutDir"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
  });
  browser = await chromium.launch({
    executablePath: process.env.BATON_TEST_BROWSER ?? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    args: ["--allow-file-access-from-files", "--disable-gpu"],
    timeout: 10000,
  });
});

after(async () => {
  await browser?.close();
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
});

async function openBoard(t, delayInventory = false, failedProvider = null, trusted = true) {
  const page = await browser.newPage({locale: "ja-JP"});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(({ providers, delayInventory, failedProvider, trusted }) => {
    localStorage.setItem("board-sort-mode", "workspace");
    localStorage.setItem("dialogue-observation", "true"); // A legacy preference must never opt in.
    const callbacks = new Map();
    const listeners = new Map();
    let nextId = 0;
    let revision = 0;
    const inventory = Object.fromEntries(providers.map(provider => [provider, { sessions: [{
      id: provider + "-selected", title: provider + " session", projectName: null, repositories: [],
      folders: [], updatedAtMs: 1000, status: "idle", statusSource: null,
    }] }]));
    if (failedProvider) inventory[failedProvider] = { sessions: [], error: "取得失敗" };
    inventory.baton = { groups: [] };
    let releaseInventory;
    const ready = new Promise(resolve => { releaseInventory = resolve; });
    const mock = window.batonMock = {
      releaseInventory,
      trusted,
      loads: new Map(),
      observedSessions: [],
      holdSave: false,
      saveError: "",
      setInventory(next) {
        for (const key of Object.keys(inventory)) delete inventory[key];
        Object.assign(inventory, next);
      },
      intent(action) {
        if (action.mode === "pass" && !action.id) action.id = action.provider + "-foreground";
        const payload = { ...action, revision: ++revision };
        for (const [id, event] of listeners) {
          if (event === "baton-window-intent") callbacks.get(id)?.({ id, payload });
        }
        return payload.revision;
      },
      changed(baton = inventory.baton) {
        inventory.baton = baton;
        for (const [id, event] of listeners) {
          if (event === "baton-structure") callbacks.get(id)?.({ id, payload: structuredClone(baton) });
        }
      },
      boardFocus(target) {
        for (const [id, event] of listeners) {
          if (event === "baton-board-focus") callbacks.get(id)?.({ id, payload: { forRevision: revision, target } });
        }
      },
      recoverColumn(provider) {
        inventory[provider] = { sessions: [{
          id: provider + "-recovered", title: "復旧した会話", projectName: null, repositories: [],
          folders: [], updatedAtMs: 1000, status: "idle", statusSource: null,
        }] };
      },
      linkExternal() {
        inventory.baton.groups = [{
          id: "example-group", title: "外部連携", count: 2, latest: null,
          members: [{provider: "Codex", id: "Codex-selected"}, {provider: "example-app", id: "example"}],
        }];
      },
      linkSessions() {
        inventory.Codex.sessions.push({ ...inventory.Codex.sessions[0], id: "latest", title: "Implementation", updatedAtMs: 3000 });
        inventory.baton.groups = [{
          id: "work", number: 12, title: "Work", count: 3, latest: null,
          members: [
            { provider: "Antigravity", id: "Antigravity-selected" },
            { provider: "Codex", id: "Codex-selected", ordinal: 1, shortLabel: "Codex 1" },
            { provider: "Codex", id: "latest", ordinal: 2, shortLabel: "Codex 2" },
          ],
        }];
      },
      addPendingTransfer(external = false) {
        inventory.Claude.sessions[0].updatedAtMs = 2000;
        inventory.baton = { groups: [{
          id: "transfer-group", title: "未確認の転送", count: 1, latest: null,
          members: [{ provider: "Claude", id: "Claude-selected" },
            ...(external ? [{ provider: "external", id: "off-board" }] : [])],
          unconfirmed: [{
            token: "transfer", sender: "Claude", recipient: "Codex", senderId: "Claude-selected",
            number: 1, createdMs: 1000, pasted: false, note: "",
          }],
        }] };
      },
    };
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback) {
        callbacks.set(++nextId, callback);
        return nextId;
      },
      unregisterCallback(id) { callbacks.delete(id); },
      invoke(command, args) {
        switch (command) {
          case "python_ready": return Promise.resolve(true);
          case "plugin:event|listen":
            listeners.set(args.handler, args.event);
            return Promise.resolve(args.handler);
          case "plugin:event|unlisten": return Promise.resolve();
          case "current_window_intent": return Promise.resolve(null);
          case "hide_board":
            mock.hiddenAt = args.revision;
            mock.intent({ mode: "hidden" });
            return Promise.resolve();
          case "leave_board":
            mock.leftAt = args.revision;
            mock.intent({ mode: "hidden" });
            return Promise.resolve();
          case "open_local_pass":
            mock.intent({ mode: "local-pass" });
            return Promise.resolve();
          case "desktop_permission":
            if (mock.holdNextCheck) {
              mock.holdNextCheck = false;
              return new Promise(resolve => { mock.finishCheck = trusted => resolve({ trusted, bundled: true }); });
            }
            if (mock.trusted === null) return Promise.reject("権限の状態を取得できません");
            return Promise.resolve({ trusted: mock.trusted, bundled: true });
          case "open_session":
            mock.opened = args;
            return mock.openError ? Promise.reject(mock.openError) : Promise.resolve(mock.openVerified ?? true);
          case "archive_session":
            mock.archiveRequest = args;
            return mock.archiveError ? Promise.reject(mock.archiveError) : Promise.resolve("archived");
          case "permission_settings": return Promise.resolve();
          case "diagnose_harnesses": return Promise.resolve(mock.diagnosis);
          case "adapter_skill":
            if (args.install) localStorage.setItem("adapterSkill", "installed");
            return Promise.resolve({ installed: !!localStorage.getItem("adapterSkill"), links: {} });
          case "adapter_settings": {
            const catalog = [...providers, "example-app"].map(id => ({
              id, name: id, state: id === "example-app" ? "disabled" : "visible",
              diagnostics: [], capabilities: ["list_sessions", "read_messages", "open_session", ...(id === "example-app" ? [] : ["paste", "archive"])],
              archiveRequiresAccessibility: id === "Codex" || id === "Claude",
              foregroundRequiresAccessibility: id !== "example-app",
              reconcileArchives: id === "Antigravity", projectWorkspace: id === "Antigravity",
              sidebar: id !== "Codex", starred: id === "Claude",
              openRequiresAccessibility: id === "Antigravity" || id === "Claude",
            }));
            if (args.rows) localStorage.setItem("adapters", JSON.stringify(args.rows));
            const saved = JSON.parse(localStorage.getItem("adapters") ?? "null");
            const result = saved?.map(row => ({...catalog.find(a => a.id === row.id), ...row})) ?? catalog;
            if (result.some(a => a.id === "example-app" && a.state === "visible")) {
              inventory["example-app"] = { sessions: [{ ...inventory.Codex.sessions[0], id: "example", title: "External session" }] };
            }
            return Promise.resolve(result);
          }
          case "shortcut_settings": return Promise.resolve({
            labels: ["Control+Alt+B", "Control+Alt+P", "Control+Alt+L"],
            enabled: [true, true, true], available: [true, true, true],
          });
          case "session_inventory":
            if (delayInventory) {
              let index = 0;
              mock.publishProvider = provider => callbacks.get(args.onColumn.id)({
                index: index++, message: { provider, data: structuredClone(inventory[provider]) },
              });
            }
            if (mock.holdListing) return new Promise((resolve, reject) => {
              mock.listing = {
                provisional() {
                  const previous = inventory.Codex.sessions[0];
                  inventory.Codex.sessions = [previous, { ...previous, id: "new-codex" }];
                  callbacks.get(args.onColumn.id)({ index: 0, message: {
                    provider: "Codex", data: structuredClone({ ...inventory.Codex,
                      sessions: inventory.Codex.sessions.slice(1) }), provisional: true,
                  } });
                },
                finish() { mock.listing = null; resolve(structuredClone(inventory)); },
                fail() { mock.listing = null; reject("一覧取得の中断"); },
              };
            });
            return delayInventory ? ready.then(() => structuredClone(inventory)) : Promise.resolve(structuredClone(inventory));
          case "api_key_status": return Promise.resolve({enabled: true, environment:false, stored:mock.keyStored ?? true, storedError:null});
          case "change_api_key":
            mock.keyStored = !!args.key;
            return Promise.resolve();
          case "board_tendencies": {
            mock.observedSessions.push(args.id);
            const data = mock.observations?.[args.provider] ?? {group:null, lanes:[{memberId:args.provider, provider:args.provider, label:args.provider,
              turns:[{slot:0, fromSlots:[], action:mock.observedAction ?? (args.provider === "Codex" ? "提案" : "整理"), human:true}]}]};
            if (mock.holdObservation) return new Promise(resolve => {
              mock.finishObservation = () => resolve(data);
            });
            return Promise.resolve(data);
          }
          case "board_preview": return Promise.resolve(args.query.operation==="session_preview"
            ? mock.preview ?? {userPrompt:"Question",assistantReply:"Reply",quotedBlocks:0}
            : {sources: args.query.sources.map(s=>({title:s.sessionId,turns:1})),netTurns:args.query.sources.length});
          case "load_transfer_form":
            if (mock.liveForm) return Promise.resolve(structuredClone(mock.liveForm));
            return new Promise((resolve, reject) => {
              let index = 0;
              mock.load = {
                ...args,
                resolve,
                reject,
                send(message) { callbacks.get(args.onUpdate.id)({ index: index++, message }); },
              };
              mock.loads.set(args.requestId, mock.load);
            });
          case "cancel_transfer_form":
            mock.loads.get(args.requestId)?.reject("読み込みを中止しました");
            mock.loads.delete(args.requestId);
            return Promise.resolve();
          case "copy_text": mock.clipboard = args.text; return Promise.resolve();
          case "open_external_url":
            mock.openedUrl = args;
            return mock.openUrlError ? Promise.reject(mock.openUrlError) : Promise.resolve();
          case "reveal_in_finder":
            mock.revealedPath = args.path;
            return mock.revealError ? Promise.reject(mock.revealError) : Promise.resolve();
          case "plugin:menu|new": {
            const rid = ++nextId;
            mock.menus ??= new Map();
            mock.menuHandlers ??= new Map();
            const items = (args.options?.items ?? []).map((item, idx) => {
              if (item.item === "Separator") return item;
              const id = item.id ?? `auto-${rid}-${idx}`;
              if (item.handler) mock.menuHandlers.set(id, item.handler.id);
              return { ...item, id };
            });
            mock.menus.set(rid, items);
            return Promise.resolve([rid, args.options?.id ?? "menu-" + rid]);
          }
          case "plugin:menu|popup": {
            const items = mock.menus?.get(args.rid) ?? [];
            mock.contextMenu = {
              has(text) {
                return items.some(item => item.text === text);
              },
              trigger(text) {
                const entry = items.find(item => item.text === text);
                const handlerId = entry && mock.menuHandlers?.get(entry.id);
                if (!handlerId) throw new Error("Missing menu action: " + text);
                callbacks.get(handlerId)({ index: 0, message: entry.id });
              },
            };
            return Promise.resolve();
          }
          case "plugin:resources|close": {
            for (const item of mock.menus?.get(args.rid) ?? []) {
              if (item.id) mock.menuHandlers?.delete(item.id);
            }
            mock.menus?.delete(args.rid);
            return Promise.resolve();
          }
          case "transfer_command":
            if (args.operation === "dismiss-diagnostic") {
              const report = JSON.parse(args.input);
              const column = inventory[args.target];
              column.diagnostics = column.diagnostics.filter(d => d.feature !== report.feature);
              return Promise.resolve({ dismissed: true });
            }
            if (args.operation === "form-paste") {
              mock.pasteArgs = args;
              return new Promise((resolve, reject) => {
                mock.finishPaste = resolve;
                mock.failPaste = reject;
              });
            }
            if (args.operation === "restore") {
              mock.restoreArgs = args;
              return new Promise(resolve => mock.finishRestore = resolve);
            }
            if (args.operation === "copy") return Promise.resolve({ body: "mock draft body" });
            if (args.operation === "rewind") {
              mock.changed({ groups: [] });
              return Promise.resolve({provider: "Claude", sessionId: "Claude-selected"});
            }
            if (args.operation === "discard") {
              mock.discardArgs = args;
              return Promise.resolve({ status: "dismissed", message: "転送を取り消しました" });
            }
            if (args.operation === "bind-slot") {
              mock.bindSlotArgs = args;
              const payload = JSON.parse(args.input);
              return Promise.resolve({ pairId: args.target, memberId: payload.member, sessionId: args.id });
            }
            if (args.operation === "form-clear") {
              if (mock.draft && mock.draft.revision === JSON.parse(args.input).revision) mock.draft = null;
              return Promise.resolve(null);
            }
            if (args.operation === "form-save") {
              mock.draft = JSON.parse(args.input).draft;
              if (mock.holdSave) return new Promise(resolve => mock.finishSave = resolve);
              return mock.saveError ? Promise.reject(mock.saveError) : Promise.resolve(null);
            }
        }
        throw new Error("Unexpected invoke: " + command);
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(_, id) { listeners.delete(id); },
    };
  }, { providers, delayInventory, failedProvider, trusted });
  await page.goto(pathToFileURL(join(buildDirectory, "index.html")).href);
  if (!delayInventory) await page.locator(".card").first().waitFor();
  return page;
}

function intent(page, action) {
  return page.evaluate(action => window.batonMock.intent(action), action);
}

async function waitForLoad(page) {
  await page.waitForFunction(() => {
    const mock = window.batonMock;
    return mock.load && mock.load !== mock.previousLoad;
  });
  await page.evaluate(() => { window.batonMock.previousLoad = window.batonMock.load; });
}

async function form(page, { primary = false, extra = false, saved = false, destination } = {}) {
  await page.evaluate(({ primary, extra, saved, destination }) => {
    const load = window.batonMock.load;
    const provider = destination ?? (load.provider === "Codex" ? "Claude" : "Codex");
    const defaultRoute = JSON.stringify({ k: "new", p: "new", pr: provider });
    const recentRoute = JSON.stringify({ k: "recent", p: "new", pr: provider, s: "recent" });
    const options = [{ kind: "new", provider, value: defaultRoute, title: "Default", label: "Default" }];
    if (extra) options.push({
      kind: "recent", provider, value: recentRoute, title: "Extra candidate", label: "Extra candidate", sessionId: "recent",
    });
    const payload = {
      source: {
        provider: load.provider, id: load.id ?? load.provider + "-foreground",
        title: extra ? "Updated source" : load.provider + " source",
        options, defaultProvider: provider, defaults: { [provider]: defaultRoute },
      },
      draft: saved ? {
        provider, note: "保存済みの依頼", scope: "since", revision: "draft", routes: { [provider]: recentRoute },
      } : null,
    };
    if (primary) load.send({ kind: "primary", form: payload });
    else load.resolve(payload);
  }, { primary, extra, saved, destination });
  // The updated title is only present in the final response.
  if (extra) await page.getByRole("region", { name: "転送モード" }).getByText("Updated source").waitFor();
}

const note = page => page.getByRole("textbox", { name: "今回の依頼" });

test("local pass opens the selected row and toggling cancels an unacknowledged load", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "local-pass" });
  await waitForLoad(page);
  assert.match(await page.evaluate(() => window.batonMock.load.id), /-selected$/);
  await intent(page, { mode: "local-pass" });
  await intent(page, { mode: "hidden" });
  await note(page).waitFor({ state: "hidden" });
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  await page.waitForFunction(() => !window.batonMock.loads.has(window.batonMock.load.requestId));
  await intent(page, { mode: "board", target: null, openedAtMs: Date.now() });
  await page.locator(".board").press("p");
  await waitForLoad(page);
  await form(page, { primary: true });
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("作業中の依頼");
  await form(page, { extra: true });
  assert.equal(await page.getByText("Extra candidate", { exact: true }).count(), 0);
  assert.equal(await note(page).inputValue(), "作業中の依頼");
});

test("a new pass waits for paste and leaves its unconfirmed transfer on the board", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await intent(page, { mode: "pass-pending" });
  await intent(page, { mode: "pass", provider: "Codex", id: "captured-before-paste" });
  await page.getByRole("status").filter({ has: page.getByRole("button", { name: "キャンセル" }) }).waitFor();
  await page.evaluate(() => {
    window.batonMock.addPendingTransfer();
    window.batonMock.changed();
    window.batonMock.finishPaste({ body: "body", token: "transfer", status: "copied" });
  });
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.id), "captured-before-paste");
  await form(page, { primary: true, saved: true });
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await form(page, { extra: true, saved: true });
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await page.locator('.card[data-id="Claude-selected"]').click();
  await page.locator(".paste:enabled").waitFor();
  assert.equal(await note(page).inputValue(), "保存済みの依頼");
  await intent(page, { mode: "board", target: null, openedAtMs: Date.now() });
  await page.locator('.card[data-id="Claude-selected"]').click();
  await page.keyboard.press("i");
  await page.getByRole("button", { name: /貼付未確認.*確認・片付け/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "連携入力欄を開く" }).count(), 0);
});

test("pending transfer badges open the draft without launching a session in either view", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    window.batonMock.addPendingTransfer();
    window.batonMock.releaseInventory();
  });
  const picker = page.getByRole("dialog", { name: "送信未確認・紐付け待ちの転送" });
  await page.getByRole("button", { name: /未確認 1/ }).click();
  await picker.getByRole("button", { name: "閉じる" }).click();
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.locator('.stream-row[data-id="Claude-selected"]').focus();
  await page.getByRole("button", { name: /送信未確認 1件/ }).click();
  await picker.waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.opened), undefined);
});

test("retry opens the original request and waits for an explicit destination", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    window.batonMock.addPendingTransfer();
    window.batonMock.releaseInventory();
  });
  await page.getByRole("button", { name: /未確認 1/ }).click();
  await page.getByRole("button", { name: "取り消して編集に戻る" }).click();
  await waitForLoad(page);
  await page.evaluate(() => {
    const load = window.batonMock.load;
    const value = JSON.stringify({ k:"new", p:"new", pr:"Codex" });
    load.resolve({
      source: {provider:load.provider, id:load.id, title:"Original", defaultProvider:"Codex",
        defaults:{Codex:value}, options:[{provider:"Codex",kind:"new",title:"Codex",label:"新規",value}]},
      draft: {provider:"", routes:{}, sources:[{provider:"Claude",sessionId:"Claude-selected",scope:"latest"}],
        scope:"latest", note:"レビューを続けて", revision:"retry"},
    });
  });
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "レビューを続けて");
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await note(page).press("Meta+n");
  await note(page).press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const args = await page.evaluate(() => window.batonMock.pasteArgs);
  assert.equal(args.target, "Claude");
  assert.equal(args.id, "Claude-selected");
});

test("a board toggle clears an empty lookup error and resuming keeps a save error", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.reject("送信元エラー"));
  await page.getByText("送信元エラー", { exact: true }).waitFor();
  await intent(page, { mode: "board", target: null, openedAtMs: Date.now() });
  await page.getByText("送信元エラー", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "連携入力欄を開く" }).count(), 0);

  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  await form(page, { primary: true });
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("退避する依頼");
  await page.evaluate(() => { window.batonMock.saveError = "下書き保存エラー"; });
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await intent(page, { mode: "board", target: null, openedAtMs: Date.now() });
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.id), "Claude-foreground");
  await page.getByText("下書き保存エラー", { exact: true }).waitFor();
  await form(page, { extra: true });
  assert.equal(await page.getByText("Extra candidate", { exact: true }).count(), 0);
  await page.getByText("下書き保存エラー", { exact: true }).waitFor();
  assert.equal(await note(page).inputValue(), "退避する依頼");
});

test("switching away from an unbound note cancels its load and retries by the original ID", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  await note(page).fill("送信元の確認前に入力");
  await intent(page, { mode: "pass", provider: "Claude" });
  assert.equal(await note(page).inputValue(), "送信元の確認前に入力");
  const abandoned = await page.evaluate(() => window.batonMock.load.requestId);
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await page.waitForFunction(id => !window.batonMock.loads.has(id), abandoned);
  assert.equal(await note(page).inputValue(), "");
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.id), "Claude-foreground");
  assert.equal(await note(page).inputValue(), "送信元の確認前に入力");
  await page.evaluate(() => window.batonMock.load.reject("読み込みエラー"));
  await page.getByRole("alert").filter({ hasText: "読み込みエラー" }).waitFor();
  assert.equal(await note(page).inputValue(), "送信元の確認前に入力");
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await page.getByRole("button", { name: "再試行" }).click();
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.id), "Claude-foreground");
  await form(page);
  await page.waitForFunction(() => window.batonMock.draft?.note === "送信元の確認前に入力");
  assert.equal(await note(page).inputValue(), "送信元の確認前に入力");
});

test("a primary new destination accepts edits and submits before the first inventory or expanded candidates", async t => {
  const page = await openBoard(t, true);
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await form(page, { primary: true });
  await note(page).fill("一覧を待たずに転送");
  await page.locator(".paste:enabled").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  assert.equal(await page.evaluate(() => window.batonMock.draft.note), "一覧を待たずに転送");
});

test("opening from a shortcut before inventory arrives keeps the linked default", async t => {
  const page = await openBoard(t, true);
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await page.evaluate(() => {
    const value = JSON.stringify({ k: "member", p: "g", pr: "Claude", m: "target" });
    const fresh = JSON.stringify({ k: "new", p: "g", pr: "Claude" });
    window.batonMock.load.resolve({ source: {
      provider: "Codex", id: "Codex-foreground", pairId: "g", defaultProvider: "Claude",
      defaults: { Claude: value }, options: [
        { kind: "linked", provider: "Claude", title: "Target", label: "Target", value,
          memberId: "target", sessionId: "Claude-selected" },
        { kind: "new", provider: "Claude", title: "New", label: "New", value: fresh },
      ],
    }, draft: null });
  });
  await note(page).fill("読み込み中の依頼");
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await page.evaluate(() => window.batonMock.releaseInventory());
  await page.locator(".paste:enabled").waitFor();
  assert.match(await page.locator('.card[data-id="Claude-selected"]').innerText(), /送信先/);
  assert.equal(await note(page).inputValue(), "読み込み中の依頼");
});

test("a restored verified route can be selected early and cannot silently turn into a new chat", async t => {
  const page = await openBoard(t, true);
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await page.evaluate(() => {
    const provider = "Claude", value = JSON.stringify({ k: "recent", p: "new", pr: provider, s: "gone" });
    const fresh = JSON.stringify({ k: "new", p: "new", pr: provider });
    const data = { source: { provider: "Codex", id: "Codex-foreground", defaultProvider: provider,
      defaults: { Claude: fresh }, verifiedRoutes: [value], options: [
        { kind: "new", provider, value: fresh, label: "新規", title: "新規" },
        { kind: "recent", provider, value, sessionId: "gone", label: "保存先", title: "保存先" },
      ] }, draft: { provider, routes: { Claude: value }, scope: "since", note: "保存済み", revision: "r1" } };
    window.batonMock.load.send({ kind: "primary", form: data });
    window.batonMock.finishForm = () => window.batonMock.load.resolve(data);
  });
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("編集中");
  await page.evaluate(() => { window.batonMock.finishForm(); window.batonMock.releaseInventory(); });
  await page.getByText(/元の送信先.*見つかりません/).waitFor();
  assert.equal(await page.locator(".paste").isDisabled(), true);
  assert.equal(await note(page).inputValue(), "編集中");
});

for (const failed of [true, false]) {
  test(failed ? "a failed column keeps its recorded partner after discard" :
    "discard restores the visible default for an off-board partner", async t => {
    const page = await openBoard(t, false, failed ? "Claude" : null);
    await intent(page, { mode: "pass", provider: "Codex" });
    await waitForLoad(page);
    const value = JSON.stringify({ k: "member", p: "g", pr: "Claude", m: "partner" });
    const fresh = JSON.stringify({ k: "new", p: "g", pr: "Claude" });
    await page.evaluate(({ value, fresh }) => window.batonMock.load.resolve({ source: {
      provider: "Codex", id: "Codex-foreground", pairId: "g", defaultProvider: "Claude",
      defaults: { Claude: value }, options: [
        { kind: "linked", provider: "Claude", title: "Claude · Partner", label: "Partner", value,
          memberId: "partner", sessionId: "missing-card" },
        { kind: "new", provider: "Claude", title: "New", label: "New", value: fresh },
      ],
    }, draft: null }), { value, fresh });
    await note(page).fill("修正中");
    await page.waitForFunction(() => !!window.batonMock.draft);
    await page.getByRole("button", { name: "下書きを破棄" }).click();
    await page.locator(".paste:enabled").click();
    await page.waitForFunction(() => !!window.batonMock.finishPaste);
    assert.equal(await page.evaluate(() => window.batonMock.draft.routes.Claude), failed ? value : fresh);
  });
}

test("selecting a grouped card saves the join destination even with an off-board member", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => window.batonMock.addPendingTransfer(true));
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  const value = JSON.stringify({ k: "join", p: "transfer-group", pr: "Claude", s: "Claude-selected" });
  await page.evaluate(value => {
    const fresh = JSON.stringify({ k: "new", p: "new", pr: "Claude" });
    window.batonMock.load.resolve({ source: {
      provider: "Codex", id: "Codex-foreground", title: "Design",
      defaultProvider: "Claude", defaults: { Claude: fresh },
      options: [
        { kind: "new", provider: "Claude", value: fresh, title: "New", label: "New" },
        { kind: "recent", provider: "Claude", sessionId: "Claude-selected", joinGroupNumber: 74,
          value, title: "Review", label: "Review（#74 へ合流）" },
      ],
    }, draft: null });
  }, value);
  const target = page.locator('.card[data-id="Claude-selected"]');
  await page.getByRole("region", { name: "Baton を渡す" }).getByRole("button", { name: /宛先を選ぶ/ }).click();
  await target.click();
  assert.match(await target.innerText(), /#74 へ合流/);
  await note(page).fill("レビューをお願いします");
  await page.waitForFunction(() => window.batonMock.draft?.note === "レビューをお願いします");
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(draft.provider, "Claude");
  assert.equal(draft.routes.Claude, value);
});

test("linked and new shortcuts skip recent sessions and a pending slot restores its draft", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
  await waitForLoad(page);
  await page.evaluate(() => {
    const pending = JSON.stringify({ k: "member", p: "group", pr: "Claude", m: "waiting" });
    window.batonMock.load.resolve({ source: {
      provider: "Codex", id: "Codex-selected", title: "Source", pairId: "group",
      defaultProvider: "Claude", defaults: { Claude: pending }, options: [
        { kind: "linked", provider: "Claude", value: pending, pending: true, memberId: "waiting",
          label: "貼り付け未確認の下書き", title: "貼り付け未確認の下書き", draftNote: "再開する依頼", draftScope: "latest" },
        { kind: "new", provider: "Claude", value: JSON.stringify({ k: "new", p: "group", pr: "Claude" }),
          label: "新しい会話", title: "新しい会話" },
        { kind: "recent", provider: "Claude", sessionId: "hidden", value: "hidden", title: "一覧外", label: "一覧外" },
      ],
    }, draft: null });
  });
  assert.equal(await note(page).inputValue(), "再開する依頼");
  assert.equal(await page.getByRole("button", { name: "⌘1", exact: true }).isDisabled(), true);
  assert.equal(await page.locator('.card[data-id="Antigravity-selected"]').isEnabled(), true);
  assert.equal(await page.locator('.card[data-id="Codex-selected"]').isDisabled(), true);
  await note(page).press("Meta+3");
  assert.match(await page.locator(".target-label").innerText(), /新しい会話/);
  assert.equal(await note(page).inputValue(), "");
  await note(page).press("Meta+3");
  assert.equal(await note(page).inputValue(), "再開する依頼");
  await note(page).press("Meta+n");
  assert.match(await page.locator(".target-label").innerText(), /新しい会話/);
  await note(page).press("Meta+Shift+l");
  assert.equal(await note(page).inputValue(), "再開する依頼");
  assert.equal(await page.getByRole("button", { name: "直近の返答" }).getAttribute("aria-pressed"), "true");
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(JSON.parse(draft.routes.Claude).m, "waiting");
});

test("Mermaid previews show diagrams, preserve source for copying and fall back to code on errors", async t => {
  const page = await openBoard(t);
  const code = "flowchart LR\n  A[依頼] --> B[回答]";
  await page.evaluate(code => {
    window.batonMock.preview = {
      userPrompt: "図で説明して",
      assistantReply: "```mermaid\n" + code + "\n```\n\n~~~Mermaid\ninvalid diagram\n~~~",
      quotedBlocks: 0,
    };
  }, code);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  const diagram = page.getByRole("img", { name: "Mermaid 図" });
  await diagram.evaluate(image => image.decode());
  await page.getByText("invalid diagram", { exact: true }).waitFor();
  await page.getByRole("button", { name: "コピー", exact: true }).first().click();
  await page.waitForFunction(expected => window.batonMock.clipboard === expected, code);
  await page.getByRole("button", { name: "コードを表示" }).click();
  await page.getByText(code).waitFor();
  assert.equal(await diagram.isVisible(), false);
  await page.getByRole("button", { name: "図を表示" }).click();
  await diagram.waitFor();
});

test("session preview opens URLs in the default browser, copies with Option-click and offers native link menus", async t => {
  const page = await openBoard(t);
  const code = 'const label = "<T>";\n  render(label);';
  await page.evaluate(code => {
    window.batonMock.preview = {
      userPrompt: "session_preview **確認** [資料](file:///tmp/my_files/preview%20sample.ts#L18-L42)",
      assistantReply: "tests/ui/*.test.mjs と src/foo.ts* と docs/guide.md#setup と `/api/v1.0` と src/foo.js.bak と src/App.tsx:12:34 と `app/src/components/SplitBoard.tsx:62` と **[変更箇所](/Users/example/a%20b.ts:18-42)**\n[isaribi#2652](https://example.com/pull/2652) (https://en.wikipedia.org/wiki/Rust_(programming_language))\n\n```ts\n" + code + "\n```",
      quotedBlocks: 0,
    };
  }, code);
  const url = page.url();
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  assert.equal(await page.locator(".reply-fold-toggle").count(), 0);
  assert.equal(await page.getByRole("button", { name: /foo\.|guide\.md|v1\.0/ }).count(), 0);

  const prLink = page.getByRole("button", { name: "isaribi#2652", exact: true });
  await prLink.click();
  await page.waitForFunction(() => window.batonMock.openedUrl?.url === "https://example.com/pull/2652" && window.batonMock.openedUrl?.background === false);

  await prLink.click({ modifiers: ["Meta"] });
  await page.waitForFunction(() => window.batonMock.openedUrl?.url === "https://example.com/pull/2652" && window.batonMock.openedUrl?.background === true);

  await prLink.click({ modifiers: ["Alt"] });
  await page.waitForFunction(() => window.batonMock.clipboard === "https://example.com/pull/2652");

  await prLink.click({ button: "right" });
  await page.waitForFunction(() => window.batonMock.contextMenu?.has("Markdown リンクをコピー"));
  await page.evaluate(() => window.batonMock.contextMenu.trigger("Markdown リンクをコピー"));
  await page.waitForFunction(() => window.batonMock.clipboard === "[isaribi#2652](https://example.com/pull/2652)");

  const wikiUrl = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
  const wikiLink = page.getByRole("button", { name: wikiUrl, exact: true });
  await wikiLink.click();
  await page.waitForFunction(expected => window.batonMock.openedUrl?.url === expected, wikiUrl);
  await wikiLink.click({ button: "right" });
  await page.waitForFunction(() => window.batonMock.contextMenu && !window.batonMock.contextMenu.has("Markdown リンクをコピー"));
  await page.evaluate(() => window.batonMock.contextMenu.trigger("リンクをコピー"));
  await page.waitForFunction(expected => window.batonMock.clipboard === expected, wikiUrl);

  const fileLink = page.getByRole("button", { name: "資料 (preview sample.ts:18-42)", exact: true });
  await fileLink.click();
  await page.waitForFunction(() => window.batonMock.clipboard === "/tmp/my_files/preview sample.ts#L18-L42");

  await fileLink.click({ button: "right" });
  await page.waitForFunction(() => window.batonMock.contextMenu?.has("Finder で表示"));
  await page.evaluate(() => window.batonMock.contextMenu.trigger("Finder で表示"));
  await page.waitForFunction(() => window.batonMock.revealedPath === "/tmp/my_files/preview sample.ts");
  await page.evaluate(() => window.batonMock.contextMenu.trigger("行番号なしでパスをコピー"));
  await page.waitForFunction(() => window.batonMock.clipboard === "/tmp/my_files/preview sample.ts");

  for (const [name, value] of [
    ["src/App.tsx:12:34", "src/App.tsx:12:34"],
    ["components/SplitBoard.tsx:62", "app/src/components/SplitBoard.tsx:62"],
    ["変更箇所 (a b.ts:18-42)", "/Users/example/a b.ts:18-42"],
    ["コピー", code],
  ]) {
    await page.getByRole("button", { name, exact: true }).click();
    await page.waitForFunction(text => window.batonMock.clipboard === text, value);
    assert.equal(page.url(), url);
  }

  const longLines = Array.from({length: 14}, (_, i) => `- 確認項目 ${i + 1}`).join("\n")
    + "\n末尾参照: `app/src/styles.css:771`";
  await page.evaluate(prompt => {
    window.batonMock.preview = {
      userPrompt: prompt,
      assistantReply: "確認しました",
      quotedBlocks: 1,
    };
  }, longLines);
  await page.locator('.stream-row[data-id="Claude-selected"]').click();
  const foldToggle = page.locator(".reply-fold-toggle");
  await foldToggle.waitFor();
  assert.equal(await foldToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator('.reply-prompt button.file').getAttribute("tabindex"), "-1");
  await page.getByRole("button", {name: "自分の発言をコピー"}).click();
  await page.waitForFunction(text => window.batonMock.clipboard === text, longLines);
  assert.equal(await foldToggle.getAttribute("aria-expanded"), "false");
  await page.getByRole("button", {name: "返答をコピー"}).click();
  await page.waitForFunction(() => window.batonMock.clipboard === "確認しました");
  await foldToggle.click();
  assert.equal(await foldToggle.getAttribute("aria-expanded"), "true");
  await page.getByRole("button", {name: "src/styles.css:771", exact: true}).click();
  await page.waitForFunction(text => window.batonMock.clipboard === text, "app/src/styles.css:771");
});

test("inspect a session in the split board before opening its app", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  const row = page.locator('.stream-row[data-id="Codex-selected"]');
  await row.click();
  assert.equal(await row.getAttribute("aria-pressed"), "true");
  assert.equal(await page.evaluate(() => window.batonMock.opened), undefined);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.batonMock.opened?.provider === "Codex");
  await page.locator('.stream-row[data-id="Claude-selected"]').dblclick();
  await page.waitForFunction(() => window.batonMock.opened?.provider === "Claude");
});

test("analysis requires opt-in and can be stopped before a result arrives", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", {name:"連携と進捗"}).click();
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  const toggle = page.getByRole("button", {name:"対話の傾向", exact:true});
  const panel = page.getByRole("region", {name:"対話の傾向"});
  await toggle.waitFor();
  await page.waitForTimeout(650);
  assert.deepEqual(await page.evaluate(() => window.batonMock.observedSessions), []);
  await page.evaluate(() => { window.batonMock.holdObservation = true; });
  await toggle.click();
  await page.waitForFunction(() => !!window.batonMock.finishObservation);
  await panel.getByRole("button", {name:"対話の傾向を終了"}).click();
  await page.evaluate(() => window.batonMock.finishObservation());
  await panel.waitFor({state:"hidden"});
  await page.getByRole("button", {name:"設定", exact:true}).click();
  await page.getByRole("button", {name:"ショートカット・権限"}).click();
  await page.locator("section").filter({has:page.getByRole("heading", {name:/対話の傾向/})}).last()
    .getByRole("button", {name:/Keychain から削除/}).click();
  await page.keyboard.press("Escape");
  await toggle.waitFor({state:"hidden"});
  await page.waitForTimeout(650);
  assert.equal(await toggle.count(), 0);
});

test("a late observation never replaces the current session or blocks its preview", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", {name: "連携と進捗"}).click();
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  await page.evaluate(() => { window.batonMock.holdObservation = true; });
  await page.getByRole("button", {name:"対話の傾向", exact:true}).click();
  await page.waitForFunction(() => !!window.batonMock.finishObservation);
  await page.getByText("Reply", {exact:true}).waitFor();
  await page.evaluate(() => { window.batonMock.holdObservation = false; });
  await page.locator('.stream-row[data-id="Claude-selected"]').click();
  const panel = page.getByRole("region", {name:"対話の傾向"});
  await panel.waitFor({state:"hidden"});
  await page.getByRole("button", {name:"対話の傾向", exact:true}).click();
  await panel.getByText("整理").waitFor();
  await page.evaluate(() => window.batonMock.finishObservation());
  await page.keyboard.press("p");
  await waitForLoad(page);
  await form(page);
  await note(page).fill("compare these");
  assert.match(await panel.innerText(), /整理/);
  assert.doesNotMatch(await panel.innerText(), /提案/);
});

test("analysis persists per session across reloads and stopping one leaves the other enabled", async t => {
  const page = await openBoard(t);
  const split = page.getByRole("button", {name:"連携と進捗"});
  const codex = page.locator('.stream-row[data-id="Codex-selected"]');
  const claude = page.locator('.stream-row[data-id="Claude-selected"]');
  const toggle = page.getByRole("button", {name:"対話の傾向", exact:true});
  const panel = page.getByRole("region", {name:"対話の傾向"});
  await split.click();
  await codex.click();
  await toggle.click();
  await panel.getByText("提案").waitFor();
  await claude.click();
  await panel.waitFor({state:"hidden"});
  await toggle.click();
  await panel.getByText("整理").waitFor();

  await page.reload();
  await split.click();
  await codex.click();
  await panel.getByText("提案").waitFor();
  await panel.getByRole("button", {name:"対話の傾向を終了"}).click();
  await claude.click();
  await panel.getByText("整理").waitFor();

  await page.reload();
  await split.click();
  await codex.click();
  await toggle.waitFor();
  assert.equal(await panel.count(), 0);
  await claude.click();
  await panel.getByText("整理").waitFor();
});

test("returning to an enabled session restores its last result while a new answer refreshes it", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", {name:"連携と進捗"}).click();
  const codex = page.locator('.stream-row[data-id="Codex-selected"]');
  await codex.click();
  await page.getByRole("button", {name:"対話の傾向", exact:true}).click();
  const panel = page.getByRole("region", {name:"対話の傾向"});
  await panel.getByText("提案").waitFor();
  await page.locator('.stream-row[data-id="Claude-selected"]').click();
  await panel.waitFor({state:"hidden"});
  await page.getByRole("button", {name:"対話の傾向", exact:true}).click();
  await panel.getByText("整理").waitFor();
  await page.evaluate(() => { window.batonMock.holdObservation = true; });
  await codex.click();
  // The previous result is still available even if the backend cannot respond.
  await panel.getByText("提案").waitFor();
  await page.keyboard.press("a");
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({state: "hidden"});
  await panel.getByText("提案").waitFor();
  await page.evaluate(() => {
    const mock = window.batonMock;
    mock.observedAction = "再考";
    mock.setInventory({
      Codex: {sessions:[{id:"Codex-selected", title:"Codex session", folders:[], repositories:[],
        projectName:null, updatedAtMs:2000, status:"idle"}]},
      Claude:{sessions:[]}, Antigravity:{sessions:[]}, baton:{groups:[]},
    });
    window.dispatchEvent(new Event("focus"));
  });
  // An answer has arrived but its evaluation is still pending.
  await page.waitForFunction(() => !!window.batonMock.finishObservation);
  assert.match(await panel.innerText(), /提案/);
  await page.evaluate(() => window.batonMock.finishObservation());
  await panel.getByText("再考").waitFor();
  assert.doesNotMatch(await panel.innerText(), /提案/);
});

test("closing an empty transfer drops tentative sources but keeps a written request", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  for (const request of ["  ", "仕様の確認をお願いします"]) {
    await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
    await waitForLoad(page);
    await form(page);
    await page.locator(".paste:enabled").waitFor();
    await note(page).fill(request);
    await page.locator('.stream-row[data-id="Antigravity-selected"]').click({ modifiers: ["Meta"] });
    await page.waitForFunction(() => window.batonMock.draft?.sources?.length === 2);
    await note(page).press("Escape");
    await note(page).waitFor({state:"hidden"});
    const draft = await page.evaluate(() => window.batonMock.draft);
    if (request.trim()) assert.equal(draft.note, request);
    else assert.equal(draft, null);
  }
});

test("an empty request already pasted stays available for replacement after Escape", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
  await waitForLoad(page);
  await page.evaluate(() => {
    const mock = window.batonMock;
    const value = JSON.stringify({ k: "new", p: "new", pr: "Claude" });
    const defaults = { Claude: value };
    mock.draft = { provider: "Claude", routes: defaults, note: "", scope: "since",
      revision: "pasted", pendingToken: "12:345:source" };
    mock.load.resolve({ source: { provider: "Codex", id: "Codex-selected", title: "Design",
      options: [{ kind: "new", provider: "Claude", value, title: "Default", label: "Default" }],
      defaultProvider: "Claude", defaults }, draft: mock.draft });
  });
  await page.locator(".paste:enabled").waitFor();
  await note(page).press("Escape");
  await note(page).waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.batonMock.draft?.pendingToken), "12:345:source");
});

async function openLinkedBoard(t) {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.evaluate(() => {
    const members = ["Codex", "Claude", "Antigravity"].map(provider =>
      ({ provider, memberId: provider, id: provider + "-selected", ordinal: 1, shortLabel: provider }));
    Object.assign(members[0], {progress: {state:"handed_off", turns:0}});
    window.batonMock.changed({ readAt: 10, groups: [{
      id: "Codex", title: "Design", members, count: 2, pendingSlots: [],
      edges: ["Claude", "Antigravity"].map(provider => ({
        fromMemberId: provider, fromProvider: provider, toMemberId: "Codex", toProvider: "Codex",
        confirmed: true, lastNumber: 1,
      })),
    }] });
  });
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  const graph = page.getByRole("region", {name: "連携の流れ"});
  await graph.waitFor();
  return {page, graph};
}

test("cycling and clicking keep the initial flow and observation lanes until a list selection", async t => {
  const {page, graph} = await openLinkedBoard(t);
  await page.evaluate(() => {
    window.batonMock.observations = {Codex: {group:null, lanes:
      ["Codex", "Claude", "Antigravity"].map(provider => ({memberId:provider, provider, label:provider, turns:[]}))}};
  });
  await page.getByRole("button", {name:"対話の傾向", exact:true}).click();
  const panel = page.getByRole("region", {name:"対話の傾向"});
  await panel.getByRole("button", {name:/詳細/}).click();
  const lanes = panel.getByRole("button", {name:/の推移を表示/});
  const order = await lanes.allTextContents();
  assert.equal(order.length, 3);
  await page.keyboard.press("l");
  const first = await graph.getByRole("button", {name:/^Claude /, pressed:true}).count() ? "Claude" : "Antigravity";
  await panel.getByRole("button", {name:first + " の推移を表示", pressed:true}).waitFor();
  await page.getByRole("button", {name:/引き継ぎ後.*隠す/}).click();
  await page.locator('.stream-row[data-id="Codex-selected"]').waitFor({state:"hidden"});
  await graph.getByRole("button", {name:/^Codex /}).waitFor();
  const other = first === "Claude" ? "Antigravity" : "Claude";
  await graph.getByRole("button", {name:new RegExp("^" + other + " ")}).click();
  await panel.getByRole("button", {name:other + " の推移を表示", pressed:true}).waitFor();
  assert.deepEqual(await lanes.allTextContents(), order);
  assert.equal(await page.locator('.stream-row[data-id="Codex-selected"]').count(), 0);
  const search = page.getByRole("textbox", {name:"セッションを検索"});
  await search.fill(other);
  await graph.getByRole("button", {name:/^Codex /}).waitFor();
  await search.fill("");
  await search.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await graph.getByRole("button", {name:/^Codex /}).and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Escape");
  await page.locator('.stream-row[aria-pressed=true]:focus').waitFor();
  await page.keyboard.press("Shift+l");
  await graph.getByRole("button", {name:new RegExp("^" + first + " "), pressed:true}).waitFor();
  await graph.getByRole("button", {name:/Codex/}).click();
  await page.locator('.stream-row[data-id="Codex-selected"][aria-pressed=true]').waitFor();
  await graph.getByRole("button", {name:/^Claude /}).click();
  await page.locator('.stream-row[data-id="Claude-selected"]').click();
  await graph.getByText("Antigravity").waitFor({state:"hidden"});
  await panel.waitFor({state:"hidden"});
  await page.locator('.stream-row[data-id="Codex-selected"]').click();
  await panel.waitFor();
  await graph.getByRole("button", {name:/^Antigravity /}).click();
  await graph.getByRole("button", {name:/^Claude /}).waitFor();
});

test("select a recipient and another source directly in the flow while composing", async t => {
  const {page, graph} = await openLinkedBoard(t);
  await page.keyboard.press("p");
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("調査を反映");
  await graph.getByRole("button", {name: /^Claude /}).click();
  // A new conversation cannot be added as a source and must leave the recipient intact.
  await graph.getByRole("button", {name: /＋ Claude/}).click({modifiers: ["Meta"]});
  await graph.getByRole("button", {name: /^Antigravity /}).click({modifiers: ["Meta"]});
  await note(page).press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(draft.note, "調査を反映");
  assert.deepEqual(draft.sources.map(s => s.provider), ["Codex", "Antigravity"]);
  assert.equal(JSON.parse(draft.routes[draft.provider]).s, "Claude-selected");
});

test("reversing an existing route preserves the request and changes the paste direction", async t => {
  const {page, graph} = await openLinkedBoard(t);
  await page.keyboard.press("p");
  await waitForLoad(page);
  await form(page);
  await note(page).fill("逆方向の確認");
  await graph.getByRole("button", {name: /^Claude /}).click();
  await page.getByRole("button", {name: /入れ替え/}).click();
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste:enabled").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(draft.note, "逆方向の確認");
  assert.equal(draft.sources[0].sessionId, "Claude-selected");
  assert.equal(JSON.parse(draft.routes[draft.provider]).s, "Codex-selected");
});

test("combine two sessions from the board without changing the destination", async t => {
  const page = await openBoard(t);
  await page.getByRole("button",{name:"連携と進捗"}).click();
  await intent(page,{mode:"pass",provider:"Codex",id:"Codex-selected"});
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("review both");
  await note(page).press("Meta+f");
  const search = page.getByRole("textbox",{name:"セッションを検索"});
  await search.fill("Antigravity");
  await search.press("Meta+Enter");
  assert.equal(await page.evaluate(()=>!!window.batonMock.finishPaste),false);
  await search.press("ArrowDown");
  await page.keyboard.press("Meta+Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await page.keyboard.press("Meta+f");
  await search.fill("Claude");
  assert.equal(await page.locator('.stream-row[data-source="true"]').count(), 2);
  await search.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Meta+Enter");
  await page.waitForFunction(()=>!!window.batonMock.finishPaste);
  const draft=await page.evaluate(()=>window.batonMock.draft);
  assert.deepEqual(draft.sources.map(s=>[s.provider,s.scope]),[["Codex","since"],["Antigravity","latest"]]);
  assert.equal(JSON.parse(draft.routes.Claude).k,"new");
});

test("keyboard navigation preserves the caret, reaches scope and pastes to the search match", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    window.batonMock.addPendingTransfer();
    window.batonMock.releaseInventory();
  });
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("依頼文");
  await note(page).press("ArrowLeft");
  await note(page).press("Tab");
  await page.locator(".board:focus").waitFor();
  await page.keyboard.press("ArrowDown");
  assert.equal(await note(page).isVisible(), true);
  await page.keyboard.press("Enter");
  await page.keyboard.type("X");
  assert.equal(await note(page).inputValue(), "依頼X文");
  await note(page).press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.getByRole("button", { name: "前回の続き" }).evaluate(b => b === document.activeElement), true);
  await page.keyboard.press("Meta+f");
  const search = page.getByRole("textbox", { name: "セッションを検索" });
  await search.fill("Codex session");
  await search.press("Enter");
  await page.getByText("該当する宛先なし").waitFor();
  assert.equal(await search.evaluate(e => e === document.activeElement), true);
  await search.fill("Claude session");
  await search.press("ArrowDown");
  await page.locator(".board:focus").waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(JSON.parse(draft.routes[draft.provider]).s, "Claude-selected");
});

test("later routes restore inactive saved targets and preserve an early manual choice", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  const newRoute = provider => ({ kind: "new", provider, title: provider, label: provider,
    value: JSON.stringify({ k: "new", p: "new", pr: provider }),
  });
  const recent = (provider, id) => ({ kind: "recent", provider, sessionId: id, title: id, label: id,
    value: JSON.stringify({ k: "recent", p: "new", pr: provider, s: id }),
  });
  const claude = newRoute("Claude");
  const codex = newRoute("Codex");
  const savedCodex = recent("Codex", "saved-codex");
  const savedAntigravity = recent("Antigravity", "Antigravity-selected");
  const defaultAntigravity = recent("Antigravity", "another-antigravity");
  const primary = {
    source: { provider: "Claude", id: "Claude-foreground", title: "Claude source",
      options: [claude, codex], defaults: { Claude: claude.value, Codex: codex.value }, defaultProvider: "Claude",
    },
    draft: {
      provider: "Claude", note: "", scope: "since", revision: "saved",
      routes: { Claude: claude.value, Codex: savedCodex.value, Antigravity: savedAntigravity.value },
    },
  };
  await page.evaluate(form => window.batonMock.load.send({ kind: "primary", form }), primary);
  await page.locator(".paste:enabled").waitFor();
  await note(page).press("Meta+2");
  await note(page).fill("追加読み込み前");
  await page.waitForFunction(() => window.batonMock.draft?.note === "追加読み込み前");
  assert.deepEqual(await page.evaluate(() => window.batonMock.draft.routes), {
    Claude: claude.value, Codex: codex.value, Antigravity: savedAntigravity.value,
  });
  const full = { ...primary, source: {
    ...primary.source,
    defaults: { ...primary.source.defaults, Antigravity: defaultAntigravity.value },
    options: [claude, codex, savedCodex, defaultAntigravity, savedAntigravity],
  } };
  await page.evaluate(form => window.batonMock.load.resolve(form), full);
  await note(page).fill("追加読み込み後");
  await page.waitForFunction(() => window.batonMock.draft?.note === "追加読み込み後");
  const routes = await page.evaluate(() => window.batonMock.draft.routes);
  assert.equal(routes.Antigravity, savedAntigravity.value);
  assert.equal(routes.Codex, codex.value);
});

test("a failed save keeps the pending candidate load available when resuming", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  const pendingId = await page.evaluate(() => window.batonMock.load.requestId);
  await form(page, { primary: true });
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("保存前の内容");
  await page.evaluate(() => { window.batonMock.saveError = "保存失敗"; });
  await intent(page, { mode: "hidden" });
  await page.getByText("保存失敗", { exact: false }).waitFor();
  await page.getByRole("button", { name: "連携入力欄を開く" }).click();
  assert.ok(await page.evaluate(id => window.batonMock.loads.has(id), pendingId));
  await form(page, { extra: true });
  assert.equal(await page.getByText("Extra candidate", { exact: true }).count(), 0);
  assert.equal(await note(page).inputValue(), "保存前の内容");
});

test("canceling a queued pass restores the previous visible form", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  assert.equal(await page.evaluate(() => window.batonMock.leftAt), undefined);
  await intent(page, { mode: "pass", provider: "Codex" });
  await note(page).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "キャンセル" }).click();
  await note(page).waitFor();
  assert.equal(await note(page).isDisabled(), true);
  await page.evaluate(() => window.batonMock.finishPaste({ body: "body", token: "transfer", status: "copied" }));
  await page.getByRole("button", { name: "貼り直す" }).first().waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.load.provider), "Claude");
});

test("the local pass shortcut starts a fresh form even when the same source is in recovery", async t => {
  const page = await openBoard(t);
  await page.locator('.card[data-id="Claude-selected"]').click();
  await intent(page, { mode: "local-pass" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(() => window.batonMock.finishPaste({ body: "body", token: "transfer", status: "copied" }));
  const recovery = page.getByRole("button", { name: "貼り直す" });
  await recovery.waitFor();
  await intent(page, { mode: "local-pass" });
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.id), "Claude-selected");
  await form(page);
  await page.locator(".paste:enabled").waitFor();
  await recovery.waitFor({ state: "hidden" });
});

test("Escape closes a form whose source is still loading and keeps its typed note", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  await note(page).fill("確認前の依頼文");
  await note(page).press("Escape");
  await note(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => !window.batonMock.loads.has(window.batonMock.load.requestId));
  await page.getByRole("status").filter({ hasText: /Claude.*下書き/ }).waitFor();
  await page.getByRole("button", { name: "連携入力欄を開く" }).click();
  await waitForLoad(page);
  await form(page);
  assert.equal(await note(page).inputValue(), "確認前の依頼文");
});

test("a board toggle cancels a pass queued behind an in-flight paste", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await intent(page, { mode: "pass", provider: "Codex" });
  const waiting = page.getByRole("status").filter({ has: page.getByRole("button", { name: "キャンセル" }) });
  await waiting.waitFor();
  await intent(page, { mode: "toggle" });
  await waiting.waitFor({ state: "hidden" });
  await page.evaluate(() => window.batonMock.finishPaste({ body: "body", token: "transfer", status: "copied" }));
  await page.getByRole("status").filter({ hasText: /クリップボード/ }).waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), "body");
  assert.equal(await page.evaluate(() => window.batonMock.hiddenAt), undefined);
  assert.equal(await note(page).count(), 0);
  assert.equal(await page.getByRole("button", { name: "連携入力欄を開く" }).count(), 0);
  assert.equal(await page.evaluate(() => window.batonMock.load.provider), "Claude");
});

test("the first toggle closes the form and the next toggle hides the board", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await note(page).fill("トグル前の依頼文");
  await intent(page, { mode: "toggle" });
  await note(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.batonMock.draft?.note === "トグル前の依頼文");
  assert.equal(await page.evaluate(() => window.batonMock.hiddenAt), undefined);
  const revision = await intent(page, { mode: "toggle" });
  await page.waitForFunction(() => window.batonMock.hiddenAt !== undefined);
  assert.equal(await page.evaluate(() => window.batonMock.hiddenAt), revision);
});

test("leaving the window saves the draft and keeps the board visible on return", async t => {
  const page = await openBoard(t);
  const revision = await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await note(page).fill("離れる前の依頼文");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await note(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.batonMock.draft?.note === "離れる前の依頼文");
  await page.waitForFunction(() => window.batonMock.leftAt !== undefined);
  assert.equal(await page.evaluate(() => window.batonMock.leftAt), revision);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: /Baton を渡す/ }).waitFor();
  assert.equal(await note(page).count(), 0);
  assert.equal(await page.evaluate(() => window.batonMock.hiddenAt), undefined);
});

test("paste sends the window revision from before saving the draft", async t => {
  const page = await openBoard(t);
  const revision = await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.evaluate(() => { window.batonMock.holdSave = true; });
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishSave);
  await intent(page, { mode: "hidden" });
  await note(page).waitFor({ state: "hidden" });
  await page.evaluate(() => window.batonMock.finishSave(null));
  await page.waitForFunction(() => !!window.batonMock.pasteArgs);
  assert.equal(await page.evaluate(() => window.batonMock.pasteArgs.windowRevision), revision);
});

test("blur during pre-paste draft save does not leave the board", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.evaluate(() => { window.batonMock.holdSave = true; });
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishSave);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  assert.equal(await page.evaluate(() => window.batonMock.leftAt), undefined);
  await page.evaluate(() => window.batonMock.finishSave(null));
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(() => window.batonMock.finishPaste({ status: "pasted" }));
  await note(page).waitFor({ state: "hidden" });
});

test("retained draft banner can be discarded from the board", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await page.evaluate(() => window.batonMock.load.send({ kind: "started" }));
  await note(page).fill("破棄する依頼文");
  await note(page).press("Escape");
  const banner = page.getByRole("status").filter({ hasText: /Claude.*下書き/ });
  await banner.waitFor();
  await page.getByRole("button", { name: "破棄", exact: true }).click();
  await banner.waitFor({ state: "hidden" });
});

test("paste failure after toggling back to the board surfaces the error for recovery", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await note(page).fill("再送したい依頼文");
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await intent(page, { mode: "toggle" });
  await note(page).waitFor({ state: "hidden" });
  await page.evaluate(() => window.batonMock.failPaste("宛先アプリに応答がありません"));
  await page.getByRole("button", { name: "連携入力欄を開く" }).waitFor();
  await page.getByText("宛先アプリに応答がありません").first().waitFor();
  await page.getByRole("button", { name: "連携入力欄を開く" }).click();
  assert.equal(await note(page).inputValue(), "再送したい依頼文");
});

test("blur during recovery restore does not leave the board or hide a retained result", async t => {
  const page = await openBoard(t);
  const revision = await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(() => window.batonMock.finishPaste({ body: "body", token: "transfer", status: "copied" }));
  await page.getByRole("button", { name: "貼り直す" }).waitFor();
  await page.getByRole("button", { name: "貼り直す" }).click();
  await page.waitForFunction(() => !!window.batonMock.finishRestore);
  assert.equal(await page.evaluate(() => window.batonMock.restoreArgs.windowRevision), revision);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  assert.equal(await page.evaluate(() => window.batonMock.leftAt), undefined);
  await page.evaluate(() => window.batonMock.finishRestore({ body: "body", status: "occupied", detail: "入力欄に下書きがあります" }));
  await page.getByText(/入力欄に下書きがあります/).waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), "body");
  await page.getByRole("button", { name: "貼り直す" }).waitFor();
});

test("foreground matching shows progress and a deliberate local P replaces it", async t => {
  const page = await openBoard(t);
  const progress = page.getByText("送信元の会話を確認中…");
  await intent(page, { mode: "pass-pending" });
  await progress.waitFor();
  await page.locator(".board").press("p");
  await waitForLoad(page);
  await progress.waitFor({ state: "hidden" });
  assert.match(await page.evaluate(() => window.batonMock.load.id), /-selected$/);
});

test("canceling a pass during the previous draft save keeps that form open when the save completes", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("入力中の依頼");
  await page.evaluate(() => { window.batonMock.holdSave = true; });
  await intent(page, { mode: "pass", provider: "Codex" });
  await page.waitForFunction(() => !!window.batonMock.finishSave);
  await page.getByRole("button", { name: "キャンセル" }).click();
  await page.evaluate(() => window.batonMock.finishSave(null));
  await page.locator(".paste:enabled").waitFor();
  assert.equal(await note(page).inputValue(), "入力中の依頼");
  assert.equal(await page.evaluate(() => window.batonMock.load.provider), "Claude");
});

test("a Claude reply hint stays distinct from confirmed unread replies", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    const session = { folders: [], repositories: [], updatedAtMs: Date.now(), status: "unknown",
      lastTurn: "completed", lastTurnSource: "claude_transcript" };
    window.batonMock.setInventory({
      Claude: { sessions: [
        { ...session, id: "reply", title: "Later answer", unread: null, unreadSource: "claude_reply_after_focus" },
        { ...session, id: "unread", title: "Native unread", unread: true, unreadSource: "claude_sidebar" },
      ] },
      Codex: { sessions: [] }, Antigravity: { sessions: [] }, baton: { groups: [] },
    });
    window.batonMock.releaseInventory();
  });
  await page.locator('.card[data-id="reply"]').getByText("返答あり", { exact: true }).waitFor();
  await page.locator('.card[data-id="unread"]').getByText("未読", { exact: true }).waitFor();
  await page.getByText("返答あり 1", { exact: true }).waitFor();
  await page.getByText(/^未読 1(（1件確認）)?$/).waitFor();
});

test("opening a Codex URL only clears side replies after verified arrival", async t => {
  const page = await openBoard(t, true, null, false);
  await page.evaluate(() => {
    const mock = window.batonMock;
    mock.openVerified = false;
    mock.setInventory({
      Codex: { sessions: [{ id: "parent", title: "Parent", folders: [], repositories: [],
        updatedAtMs: Date.now(), status: "idle", sideSessions: [
          { id: "reply", status: "idle", finishedAtMs: Date.now() + 1000 },
        ] }] },
      Claude: { sessions: [] }, Antigravity: { sessions: [] }, baton: { groups: [] },
    });
    mock.releaseInventory();
  });
  const card = page.locator('.card[data-id="parent"]');
  const unread = card.getByText(/未読.*サイド/);
  await unread.waitFor();
  await card.dblclick();
  await page.waitForFunction(() => window.batonMock.opened?.id === "parent");
  assert.ok(await unread.isVisible());
  await page.evaluate(() => { window.batonMock.openVerified = true; });
  await card.dblclick();
  await unread.waitFor({ state: "hidden" });
  assert.ok(await card.isVisible());
});

test("permission guidance leaves browsing available and resumes the selected conversation after grant", async t => {
  const page = await openBoard(t, false, null, false);
  const guide = page.getByRole("dialog", { name: "アクセシビリティを許可する" });
  const bannerButton = page.getByRole("button", { name: "設定手順を開く" });
  await bannerButton.waitFor();
  assert.equal(await guide.count(), 0);
  await bannerButton.click();
  await guide.press("Escape");
  assert.ok(await bannerButton.evaluate(el => el === document.activeElement));
  await page.locator('.card[data-id="Codex-selected"]').dblclick();
  await page.locator('.card[data-id="Claude-selected"]').dblclick();
  await guide.waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Codex");
  await page.evaluate(() => { window.batonMock.trusted = true; });
  await bannerButton.waitFor({ state: "hidden" });
  await guide.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Claude");
});

test("hiding the board cancels a conversation waiting for permission", async t => {
  const page = await openBoard(t, false, null, false);
  await page.locator('.card[data-id="Claude-selected"]').dblclick();
  await page.getByRole("dialog").waitFor();
  await intent(page, { mode: "hidden" });
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.evaluate(() => { window.batonMock.trusted = true; window.dispatchEvent(new Event("focus")); });
  await page.getByRole("button", { name: "設定手順を開く" }).waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.batonMock.opened), undefined);
});

test("a blocked paste can be copied without activating the recipient", async t => {
  const page = await openBoard(t, false, null, false);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.getByRole("button", { name: "本文をコピーして手動で貼り付ける" }).click();
  await page.waitForFunction(() => !!window.batonMock.pasteArgs);
  assert.equal(await page.evaluate(() => JSON.parse(window.batonMock.pasteArgs.input).copyOnly), true);
});

test("permission failure from the desktop helper preserves recovery and guides the next restore", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(() => {
    window.batonMock.trusted = false;
    window.batonMock.finishPaste({ body: "本文", token: "transfer", status: "下書き", detail: "アクセシビリティで許可してください。" });
  });
  const dialog = page.getByRole("dialog", { name: "アクセシビリティを許可する" });
  await dialog.waitFor();
  await dialog.press("Escape");
  await page.waitForFunction(() => window.batonMock.clipboard === "本文");
  await page.getByRole("button", { name: "貼り直す" }).click();
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.finishRestore), undefined);
  await page.evaluate(() => { window.batonMock.trusted = true; });
  await page.waitForFunction(() => !!window.batonMock.finishRestore);
});

test("a shortcut shows how to retry in the source app after permission is granted", async t => {
  const page = await openBoard(t, false, null, false);
  await intent(page, { mode: "permission" });
  await page.getByRole("dialog").getByText(/ショートカットをもう一度/).waitFor();
  await page.evaluate(() => { window.batonMock.trusted = true; });
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("status").getByText(/ショートカットをもう一度/).waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.opened), undefined);
});

test("covering the board with System Settings preserves a pending open", async t => {
  const page = await openBoard(t, false, null, false);
  await page.locator('.card[data-id="Claude-selected"]').dblclick();
  await page.getByRole("button", { name: "システム設定を開く" }).click();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByRole("dialog").waitFor();
  await page.evaluate(() => {
    window.batonMock.trusted = true;
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Claude");
});

test("the first successful permission check resumes an open after an IPC failure", async t => {
  const page = await openBoard(t, false, null, null);
  await page.locator('.card[data-id="Claude-selected"]').dblclick();
  await page.getByRole("dialog").waitFor();
  await page.evaluate(() => { window.batonMock.trusted = true; window.dispatchEvent(new Event("focus")); });
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Claude");
});

test("the paste shortcut keeps the form open without asking permission for a lost destination", async t => {
  const page = await openBoard(t, false, null, false);
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page, { saved: true });
  await page.getByText(/元の送信先.*見つかりません/).waitFor();
  await note(page).press("Meta+Enter");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.locator(".paste").isDisabled(), true);
});

test("a transfer opened during a provisional refresh keeps confirmed cards and releases new cards on completion", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => {
    window.batonMock.holdListing = true;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForFunction(() => window.batonMock.listing);
  await page.evaluate(() => window.batonMock.listing.provisional());
  await page.locator('.card[data-id="new-codex"]').waitFor();
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  const previous = page.locator('.card[data-id="Codex-selected"]');
  const added = page.locator('.card[data-id="new-codex"]');
  await note(page).press("Tab");
  await previous.click();
  await page.locator(".paste:enabled").waitFor();
  assert.equal(await added.isDisabled(), true);
  await page.evaluate(() => window.batonMock.listing.finish());
  await note(page).press("Tab");
  await added.click();
  await page.locator(".paste:enabled").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(JSON.parse(draft.routes.Codex).s, "new-codex");
});

test("an interrupted provisional listing explains the transfer hold and retries on focus", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => {
    window.batonMock.holdListing = true;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForFunction(() => window.batonMock.listing);
  await page.evaluate(() => window.batonMock.listing.provisional());
  await page.locator('.card[data-id="new-codex"]').waitFor();
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page, { extra: true, saved: true, destination: "Codex" });
  await page.evaluate(() => window.batonMock.listing.fail());
  await page.getByText(/Codex の宛先を確認できません/).waitFor();
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => window.batonMock.listing);
  await page.evaluate(() => window.batonMock.listing.finish());
  await page.getByText(/元の送信先.*見つかりません/).waitFor();
});

test("a saved destination in a failed column stays editable and explains why transfer is unavailable", async t => {
  const page = await openBoard(t, false, "Antigravity");
  await intent(page, { mode: "pass", provider: "Codex" });
  await waitForLoad(page);
  await form(page, { extra: true, saved: true, destination: "Antigravity" });
  await page.getByText(/Antigravity の宛先を確認できません/).waitFor();
  await note(page).fill("復旧を待つ間に編集");
  assert.equal(await page.locator(".paste").isDisabled(), true);
  assert.equal(await page.getByText(/元の送信先.*見つかりません/).count(), 0);
});

test("a failed inventory column can recover on focus without closing the transfer form", async t => {
  const page = await openBoard(t, false, "Antigravity");
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page);
  await note(page).fill("入力中のメモ");
  await page.evaluate(() => {
    window.batonMock.recoverColumn("Antigravity");
    window.dispatchEvent(new Event("focus"));
  });
  await page.locator('.card[data-id="Antigravity-recovered"]').waitFor();
  assert.equal(await note(page).inputValue(), "入力中のメモ");
});

test("an archived transfer can be dismissed and the remaining slot bound to a live session", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    const session = provider => ({
      id: provider + "-1", title: provider + " 会話", projectName: null,
      repositories: [], folders: [], updatedAtMs: 1000, status: "idle", statusSource: null,
    });
    window.batonMock.setInventory({
      Antigravity: { sessions: [session("Antigravity")] },
      Codex: { sessions: [session("Codex")] },
      Claude: { sessions: [] },
      baton: {
        groups: [
          {
            id: "g-large",
            title: "Outload 調査",
            count: 5,
            latest: null,
            members: [
              { provider: "Antigravity", id: "Antigravity-1", memberId: "m-ag", shortLabel: "Antigravity #1" },
              { provider: "Codex", id: "Codex-arch", memberId: "m-arch", shortLabel: "Codex #1", availability: "archived", title: "アーカイブ済み調査", updatedAtMs: 5000 },
              { provider: "Claude", id: "Claude-miss", memberId: "m-miss", shortLabel: "Claude #1", availability: "missing", title: "消えた会話" },
            ],
            pendingSlots: [
              { provider: "Codex", memberId: "slot-1", shortLabel: "Codex #2", pasted: true },
              { provider: "Codex", memberId: "slot-2", shortLabel: "Codex #4", pasted: true },
            ],
            unconfirmed: [
              {
                token: "tok-slot-1", sender: "Antigravity", recipient: "Codex",
                senderId: "m-ag", recipientId: "slot-1", senderLabel: "Antigravity #1", recipientLabel: "Codex #2",
                number: 1, createdMs: 9000, pasted: true, note: "紐付け待ちの依頼",
              },
              {
                token: "tok-existing", sender: "Antigravity", recipient: "Codex",
                senderId: "m-ag", recipientId: "m-arch", senderLabel: "Antigravity #1", recipientLabel: "Codex #1",
                number: 2, createdMs: 9500, pasted: true, note: "アーカイブ宛の未確認転送",
              },
            ],
          },
        ],
      },
    });
    window.batonMock.releaseInventory();
  });
  await page.locator('[data-id="Antigravity-1"]').click();
  await page.getByRole("button", { name: "詳細と連携操作" }).click();
  await page.getByRole("button", { name: /アーカイブ済み/ }).click();
  const offlistDialog = page.getByRole("dialog");
  await offlistDialog.waitFor();
  assert.match(await offlistDialog.innerText(), /アーカイブ済み調査/);
  await offlistDialog.getByRole("button", { name: "閉じる" }).click();
  await offlistDialog.waitFor({ state: "hidden" });

  await page.locator(".pending-bar").click();
  const picker = page.getByRole("dialog");
  await picker.waitFor();
  await picker.getByRole("article").filter({ hasText: "アーカイブ宛の未確認転送" })
    .getByRole("button", { name: "転送を取り消す" }).click();
  await page.waitForFunction(() => !!window.batonMock.discardArgs);
  assert.equal(await page.evaluate(() => window.batonMock.discardArgs.target), "tok-existing");

  await picker.getByRole("button", { name: "既存会話に紐付ける" }).click();
  await page.getByRole("region", { name: "紐付け先を選択" }).waitFor();
  await page.locator('[data-id="Codex-1"]:focus').waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !!window.batonMock.bindSlotArgs);
  assert.deepEqual(
    await page.evaluate(() => {
      const a = window.batonMock.bindSlotArgs;
      const payload = JSON.parse(a.input);
      return { pair: a.target, member: payload.member, session: a.id, confirm: payload.confirm };
    }),
    { pair: "g-large", member: "slot-1", session: "Codex-1", confirm: true },
  );
});

test("a newer permission result resumes the selected conversation despite an older denial", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => { window.batonMock.holdNextCheck = true; });
  await page.locator('.card[data-id="Antigravity-selected"]').dblclick();
  await page.waitForFunction(() => !!window.batonMock.finishCheck);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => !!window.batonMock.opened);
  await page.evaluate(() => window.batonMock.finishCheck(false));
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Antigravity");
});

test("opening Codex supersedes an earlier conversation waiting for a permission check", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => { window.batonMock.holdNextCheck = true; });
  await page.locator('.card[data-id="Antigravity-selected"]').dblclick();
  await page.waitForFunction(() => !!window.batonMock.finishCheck);
  await page.locator('.card[data-id="Codex-selected"]').dblclick();
  await page.evaluate(() => window.batonMock.finishCheck(true));
  assert.equal(await page.evaluate(() => window.batonMock.opened?.provider), "Codex");
});

test("harness diagnostics can be copied from a recovery banner and retained column warning", async t => {
  const page = await openBoard(t, true);
  await page.setViewportSize({ width: 960, height: 600 });
  const report = {
    schema: "agent-baton.diagnostic.v1", provider: "Antigravity", feature: "composer_paste",
    message: "Antigravity の入力欄の構造を確認できず、自動貼り付けを停止しました。",
    stage: "antigravity.composer_card_layout", observed: { childCount: 7 },
    firstSeenAtMs: 1700000000000, lastSeenAtMs: 1700000060000, count: 3,
  };
  await page.evaluate(report => {
    window.batonMock.setInventory({
      Antigravity: { sessions: [], diagnostics: [report] },
      Claude: { sessions: [] }, Codex: { sessions: [] }, baton: { groups: [] },
    });
    window.batonMock.releaseInventory();
  }, report);
  const warning = page.getByLabel("Antigravity の連携に関する警告");
  await warning.click();
  await page.getByText(/（3回）/).waitFor();
  const copy = page.getByRole("button", { name: "診断情報をコピー" });
  await copy.click();
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.batonMock.clipboard)), report);
  await page.getByRole("button", { name: "確認済みにする" }).click();
  await warning.waitFor({ state: "hidden" });
  await intent(page, { mode: "pass", provider: "Claude" });
  await waitForLoad(page);
  await form(page, { destination: "Antigravity" });
  await page.locator(".paste").click();
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  await page.evaluate(report => window.batonMock.finishPaste({
    body: "転送本文", token: "draft", status: "貼り付け未確認", detail: report.message,
    diagnostic: JSON.stringify(report), recipientLabel: "Antigravity",
  }), report);
  const banner = page.locator(".warning-banner").filter({ hasText: "貼り付け後の確認" });
  await banner.waitFor();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), "転送本文");
  await banner.getByRole("button", { name: "診断情報をコピー" }).click();
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.batonMock.clipboard)), report);
  await banner.getByRole("button", { name: "本文をコピー" }).click();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), "mock draft body");
});

test("late foreground matching selects the conversation only while the reopened board is untouched", async t => {
  const page = await openBoard(t);
  const target = { provider: "Claude", id: "Claude-selected" };
  await intent(page, { mode: "board", pending: true, target: null, openedAtMs: Date.now() });
  await page.evaluate(target => window.batonMock.boardFocus(target), target);
  await page.locator('.card[data-id="Claude-selected"][aria-pressed="true"]').waitFor();
  await intent(page, { mode: "board", pending: true, target: null, openedAtMs: Date.now() });
  await page.locator('.card[data-id="Codex-selected"]').click();
  await page.evaluate(target => window.batonMock.boardFocus(target), target);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.card[aria-pressed="true"]').getAttribute("data-id"), "Codex-selected");
  await intent(page, { mode: "board", pending: true, target: null, openedAtMs: Date.now() });
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("Meta+f");
  await page.evaluate(target => window.batonMock.boardFocus(target), target);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.getByRole("textbox", { name: "セッションを検索" }).evaluate(e => e === document.activeElement), true);
  assert.equal(await page.locator('.card[aria-pressed="true"]').getAttribute("data-id"), "Codex-selected");
});

test("a foreground capture failure opens the diagnostic banner and supports retry", async t => {
  const page = await openBoard(t);
  await page.setViewportSize({ width: 960, height: 600 });
  const diagnostic = JSON.stringify({ provider: "Codex", feature: "foreground", stage: "codex.user_message_row" });
  const error = JSON.stringify({ message: "Codex の会話ヘッダーと発言欄を確認できません。", diagnostic });
  await intent(page, { mode: "pass-error", provider: "Codex", error });
  await page.getByText("送信元未取得", { exact: true }).waitFor();
  await page.getByRole("button", { name: "診断情報をコピー" }).click();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), diagnostic);
  await page.getByRole("button", { name: "再試行" }).click();
  await waitForLoad(page);
  assert.equal(await page.evaluate(() => window.batonMock.load.provider), "Codex");
});

for (const provider of ["Codex", "Claude"]) {
  test(provider + " archive waits for permission and keeps the confirmed target", async t => {
    const page = await openBoard(t, false, null, false);
    const id = provider + "-selected";
    await page.locator(`.card[data-id="${id}"]`).click();
    await page.keyboard.press("a");
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "アクセシビリティを許可する" }).waitFor();
    assert.equal(await page.evaluate(() => window.batonMock.archiveRequest), undefined);
    await page.evaluate(() => { window.batonMock.trusted = true; window.dispatchEvent(new Event("focus")); });
    await page.waitForFunction(() => window.batonMock.archiveRequest);
    assert.deepEqual(await page.evaluate(() => window.batonMock.archiveRequest), { provider, id });
  });
}

test("open and archive failures copy the report from their own action", async t => {
  const page = await openBoard(t);
  await page.setViewportSize({ width: 960, height: 600 });
  const openReport = JSON.stringify({ provider: "Antigravity", stage: "antigravity.search_trigger" });
  const archiveReport = JSON.stringify({ provider: "Antigravity", stage: "antigravity.archive_response" });
  await page.evaluate(([open, archive]) => {
    window.batonMock.openError = JSON.stringify({ message: "Antigravity の会話検索ボタンを確認できません。", diagnostic: open });
    window.batonMock.archiveError = JSON.stringify({ message: "対象の会話はまだアーカイブされていません。", diagnostic: archive });
  }, [openReport, archiveReport]);
  await page.locator('.card[data-id="Antigravity-selected"]').dblclick();
  const openFailure = page.getByRole("alert").filter({ hasText: "会話検索ボタン" });
  await openFailure.getByRole("button", { name: "診断情報をコピー" }).click();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), openReport);
  await page.getByRole("button", { name: "詳細と連携操作" }).click();
  await page.getByRole("button", { name: /アーカイブ A/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "アーカイブする" }).click();
  await dialog.getByRole("button", { name: "診断情報をコピー" }).click();
  assert.equal(await page.evaluate(() => window.batonMock.clipboard), archiveReport);
});

test("column preferences survive reload, preserve selection on reorder and allow recovery from zero columns", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByLabel("example-app の状態").selectOption("visible");
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  const external = page.locator('.card[data-id="example"]');
  await external.click();
  const menu = page.getByRole("button", { name: /^列 \d/ });
  await menu.click();
  await page.getByRole("button", { name: "example-app を上へ" }).click();
  assert.equal(await external.getAttribute("aria-pressed"), "true");
  await page.reload();
  await external.waitFor();
  assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [...providers.slice(0,2), "example-app", "Claude"]);
  await menu.click();
  for (const id of [...providers, "example-app"]) await page.getByLabel(id + " 列を表示").uncheck();
  await page.getByText("表示中のハーネスがありません。").waitFor();
  await page.getByLabel("example-app 列を表示").check();
  await external.waitFor();
});

test("a linked member can be revealed from the rail and its history remains accessible after disabling", async t => {
  const page = await openBoard(t);
  await page.evaluate(() => window.batonMock.linkExternal());
  const settings = page.getByRole("button", {name: "設定", exact: true});
  const state = page.getByLabel("example-app の状態");
  const close = page.getByRole("button", {name: "閉じる", exact: true});
  await settings.click();
  await state.selectOption("hidden");
  await close.click();
  const codex = page.locator('.card[data-id="Codex-selected"]');
  await codex.click();
  await page.getByRole("button", { name: "詳細と連携操作" }).click();
  await page.getByRole("button", {name: /example-app.*列を表示/}).click();
  await page.locator('.card[data-id="example"][aria-pressed="true"]').waitFor();
  await codex.click();
  await settings.click();
  await state.selectOption("disabled");
  await close.click();
  await page.getByRole("button", { name: "詳細と連携操作" }).click();
  await page.getByRole("button", {name: /example-app.*無効/}).waitFor();
  await page.getByRole("button", {name: /転送履歴を開く/}).waitFor();
});

test("registering the authoring skill from settings leaves external adapters disabled", async t => {
  const page = await openBoard(t);
  const settings = page.getByRole("button", { name: "設定", exact: true });
  await settings.click();
  await page.getByRole("button", { name: /Skill/ }).click();
  await page.getByText("登録しました", { exact: true }).waitFor();
  await page.reload();
  await settings.click();
  await page.getByText("登録済み", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("example-app の状態").inputValue(), "disabled");
});

test("choosing a destination and scope before restoration keeps the saved note", async t => {
  const page = await openBoard(t);
  await page.keyboard.press("p");
  await waitForLoad(page);
  await page.getByRole("button", { name: "前回の続き" }).click();
  await page.getByRole("region", { name: "Baton を渡す" }).getByRole("button", { name: /宛先を選ぶ/ }).click();
  await page.locator('.card[data-id="Claude-selected"]').click();
  await form(page, { saved: true });
  await note(page).press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const draft = await page.evaluate(() => window.batonMock.draft);
  assert.equal(draft.note, "保存済みの依頼");
  assert.equal(draft.scope, "latest");
  assert.equal(JSON.parse(draft.routes[draft.provider]).s, "Claude-selected");
});

test("a late saved note cannot replace new input or be overwritten before the user chooses", async t => {
  const page = await openBoard(t);
  await page.keyboard.press("p");
  await waitForLoad(page);
  await note(page).fill("今回の依頼だけ");
  await page.getByRole("button", { name: "前回の続き" }).click();
  await page.getByRole("region", { name: "Baton を渡す" }).getByRole("button", { name: /宛先を選ぶ/ }).click();
  await page.locator('.card[data-id="Claude-selected"]').click();
  await form(page, { saved: true });
  await page.getByRole("button", { name: "今の入力を使う" }).waitFor();
  assert.equal(await note(page).inputValue(), "今回の依頼だけ");
  assert.equal(await page.locator(".paste").isDisabled(), true);
  await note(page).press("Escape");
  await page.getByRole("button", { name: "連携入力欄を開く" }).click();
  assert.equal(await page.evaluate(() => window.batonMock.draft), undefined);
  await page.getByRole("button", { name: "今の入力を使う" }).click();
  await note(page).press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const saved = await page.evaluate(() => window.batonMock.draft);
  assert.equal(saved.note, "今回の依頼だけ");
  assert.equal(saved.scope, "latest");
  assert.equal(JSON.parse(saved.routes[saved.provider]).s, "Claude-selected");
});

test("an agent can finish while editing and a disappeared default never becomes a different target", async t => {
  const page = await openBoard(t);
  await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
  await waitForLoad(page);
  await page.evaluate(() => {
    const value = JSON.stringify({ k: "member", p: "g", pr: "Claude", m: "recipient" });
    const fresh = JSON.stringify({ k: "new", p: "g", pr: "Claude" });
    window.batonMock.load.resolve({ source: {
      provider: "Codex", id: "Codex-selected", pairId: "g", defaultProvider: "Claude",
      defaults: { Claude: value }, options: [
        { kind: "linked", provider: "Claude", title: "Target", label: "Target", value, sessionId: "Claude-selected" },
        { kind: "new", provider: "Claude", title: "New", label: "New", value: fresh },
      ],
    }, draft: null });
  });
  await page.locator(".paste:enabled").waitFor();
  await note(page).fill("続きはこちら");
  await note(page).press("ArrowLeft");
  await page.evaluate(() => {
    const sessions = (id, title) => [{ id, title, repositories: [], folders: [], status: "idle", updatedAtMs: 5000 }];
    window.batonMock.setInventory({
      Codex: { sessions: sessions("Codex-selected", "Source") },
      Claude: { sessions: [] },
      Antigravity: { sessions: sessions("Antigravity-selected", "Other work completed") },
      baton: { groups: [] },
    });
    window.dispatchEvent(new Event("focus"));
  });
  await page.getByText("Other work completed", { exact: true }).first().waitFor();
  await page.getByText(/元の送信先.*見つかりません/).waitFor();
  assert.equal(await note(page).evaluate(el => document.activeElement === el), true);
  await page.keyboard.insertText("X");
  assert.equal(await note(page).inputValue(), "続きはこちXら");
  assert.equal(await page.locator(".paste").isDisabled(), true);
});

test("a pending recipient can join the group while typing without replacing the note or the selected conversation", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.evaluate(() => {
    const mock = window.batonMock;
    const sender = { provider: "Codex", memberId: "a", id: "Codex-selected" };
    const recipient = { provider: "Claude", memberId: "b" };
    const value = JSON.stringify({ k: "member", p: "g", pr: "Claude", m: "b" });
    mock.membership = (bound, readAt) => {
      const sessionId = bound ? "Claude-selected" : null;
      const title = bound ? "Claude · Claude session" : "未確認の宛先";
      mock.liveForm = { draft: null, source: {
        readAt: readAt + 1, provider: "Codex", id: sender.id, title: "Design", pairId: "g", sourceMemberId: "a",
        participants: [{ ...sender, sessionId: sender.id }, { ...recipient, sessionId }],
        defaultProvider: "Claude", defaults: { Claude: value },
        options: [{ ...recipient, value, title, label: title, kind: "linked", pending: !bound, sessionId }],
      } };
      mock.changed({ readAt, groups: [{
        id: "g", title: "Design", count: 1, latest: null,
        members: bound ? [sender, { ...recipient, id: sessionId }] : [sender],
        pendingSlots: bound ? [] : [recipient],
      }] });
    };
    mock.membership(false, 10);
  });
  await intent(page, { mode: "pass", provider: "Codex", id: "Codex-selected" });
  const transfer = page.getByRole("region", { name: "転送モード" });
  await transfer.getByRole("button", { name: /未確認の宛先.*貼り付け/ }).waitFor();
  await note(page).fill("続きです");
  await note(page).press("ArrowLeft");
  await page.evaluate(() => window.batonMock.membership(true, 20));
  await transfer.getByRole("button", { name: /Claude session.*貼り付け/ }).waitFor();
  await page.evaluate(() => window.batonMock.changed({ readAt: 15, groups: [] }));
  await page.keyboard.insertText("X");
  assert.equal(await note(page).inputValue(), "続きでXす");
  await note(page).press("Meta+Enter");
  await page.waitForFunction(() => !!window.batonMock.finishPaste);
  const saved = await page.evaluate(() => window.batonMock.draft);
  assert.equal(saved.note, "続きでXす");
  assert.equal(JSON.parse(saved.routes[saved.provider]).m, "b");
});

test("settings can copy one complete diagnosis even when a harness fails", async t => {
  const page = await openBoard(t);
  const diagnosis = {
    elapsedMs: 20,
    features: { window: { name: "AX", expected: "window" } },
    reports: providers.map((provider, i) => ({
      provider, elapsedMs: 10,
      checks: { window: i ? { status: "pass", label: "正常", observed: "" }
        : { status: "fail", label: "異常", observed: "unavailable" } },
    })),
  };
  await page.evaluate(value => { window.batonMock.diagnosis = value; }, diagnosis);
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByRole("button", { name: "連携を一括診断" }).click();
  await page.getByRole("button", { name: "診断情報をコピー" }).click();
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.batonMock.clipboard)), diagnosis);
});

test("recent activity moves an older request across date sections without changing selection", async t => {
  const page = await openBoard(t);
  const refresh = updated => page.evaluate(updated => {
    const day = offset => new Date().setHours(12 - offset * 24, 0, 0, 0);
    const row = (id, request, update) => ({
      id, title: id, repositories: [], folders: [], status: "idle",
      requestAtMs: day(request), updatedAtMs: day(update),
    });
    window.batonMock.setInventory({
      Codex: { sessions: [row("recent", 1, 1), row("resumed", 40, updated ? 0 : 8)] },
      Claude: { sessions: [row("other", 35, 35)] },
      Antigravity: { sessions: [] }, baton: { groups: [] },
    });
    window.dispatchEvent(new Event("focus"));
  }, updated);
  await refresh(false);
  await page.getByRole("button", { name: "最終更新順" }).click();
  await page.getByRole("heading", { name: "1週間前" }).waitFor();
  await page.locator('.card[data-id="recent"]').click();
  await refresh(true);
  await page.getByRole("heading", { name: "今日" }).waitFor();
  const ids = () => page.locator(".card[data-provider=Codex]").evaluateAll(cards => cards.map(c => c.dataset.id));
  assert.deepEqual(await ids(), ["resumed", "recent"]);
  assert.equal(await page.locator('.card[data-id="recent"]').getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "連携と進捗" }).click();
  assert.deepEqual(await ids(), ["resumed", "recent"]);
  for (const name of ["今日", "昨日", "1ヶ月前"]) await page.getByRole("heading", { name }).waitFor();
});

test("action filter and next/previous follow pending cards across providers and side sessions", async t => {
  const page = await openBoard(t, true);
  await page.evaluate(() => {
    const base = { folders: [], repositories: [], updatedAtMs: Date.now(), status: "unknown" };
    window.batonMock.setInventory({
      Antigravity: { sessions: [
        { ...base, id: "interrupted", title: "Interrupted", status: "stopped" },
        { ...base, id: "approval", title: "Approve", status: "waiting_for_approval" },
      ] },
      Codex: { sessions: [
        { ...base, id: "side", title: "Side request", status: "idle", sideSessions: [
          { status: "waiting_for_approval", alsoWaitingForUser: true }, { status: "waiting_for_user" },
        ] },
        { ...base, id: "expired", title: "Old request", sideSessions: [
          { status: "unknown", lastTurn: "waiting_for_user", updatedAtMs: 1 },
        ] },
      ] },
      Claude: { sessions: [
        { ...base, id: "question", title: "Question", lastTurn: "waiting_for_user" },
        { ...base, id: "answer", title: "Answer", unreadSource: "claude_reply_after_focus" },
      ] },
      baton: { groups: [] },
    });
    window.batonMock.releaseInventory();
  });
  const toggle = page.getByRole("button", { name: "要対応 3" });
  await toggle.waitFor();
  await page.locator('.card[data-id="approval"]').click();
  const selected = id => page.locator(`.card[data-id="${id}"][aria-pressed="true"]`).waitFor();
  await page.keyboard.press("n");
  await selected("side");
  await page.keyboard.press("n");
  await selected("question");
  await page.keyboard.press("n");
  await selected("approval");
  await page.keyboard.press("Shift+n");
  await selected("question");
  await toggle.click();
  await selected("question");
  assert.equal(await page.locator(".card").count(), 3);
  await page.getByRole("button", { name: "最終更新順" }).click();
  assert.equal(await page.locator(".card").count(), 3);
  await page.getByRole("button", { name: "連携と進捗" }).click();
  await page.locator('.stream-row[data-id="question"]').waitFor();
  await page.getByLabel("セッションを検索").fill("Side request");
  await page.getByRole("button", { name: "要対応 1" }).waitFor();
  assert.equal(await page.locator(".stream-row").count(), 1);
  await page.keyboard.press("Escape");
  await toggle.waitFor();
  assert.equal(await page.locator(".stream-row").count(), 3);
  await page.keyboard.press("Escape");
  await page.locator('.stream-row[data-id="answer"]').waitFor();
});

test("English selection persists after reload and can return to the system language", async t => {
  const page = await openBoard(t);
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByLabel("表示言語", { exact: true }).selectOption("en");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Shortcuts and access" }).click();
  await page.getByRole("heading", { name: "Handoff summaries" }).waitFor();
  await page.getByLabel("Language", { exact: true }).selectOption("system");
  await page.getByRole("button", { name: "設定", exact: true }).waitFor();
});
