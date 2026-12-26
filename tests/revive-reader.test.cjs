const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadPaperOutline(zotero) {
  const source = fs.readFileSync(path.join(__dirname, "..", "paperOutline.js"), "utf8");
  const context = vm.createContext({ Zotero: zotero, console, setTimeout, clearTimeout });
  vm.runInContext(source, context, { filename: "paperOutline.js" });
  return context.PaperOutline;
}

test("MenuManager 注册条目右键与工具/视图重新唤起菜单", async () => {
  const registered = [];
  const zotero = {
    MenuManager: {
      registerMenu(config) {
        registered.push(config);
        return config.menuID;
      },
      unregisterMenu() {},
    },
    Reader: { _readers: [] },
    getMainWindows: () => [],
    debug() {},
  };
  const outline = loadPaperOutline(zotero);
  outline.id = "paper-outline@example.com";
  outline.registerMenu();

  assert.deepEqual(
    registered.map((entry) => entry.target),
    ["main/library/item", "main/menubar/tools", "reader/menubar/view"]
  );
  assert.equal(registered[1].menus[0].label, "🔄 重新唤起 Paper Outline");
});

test("阅读器标签页激活时仅重新唤起当前 PDF 阅读器", async () => {
  const current = { type: "pdf", _iframeWindow: { document: {}, setTimeout() {} } };
  const background = { type: "pdf", _iframeWindow: { document: {}, setTimeout() {} } };
  const zotero = {
    Reader: {
      _readers: [current, background],
      getByTabID: (tabID) => (tabID === "reader-tab" ? current : null),
    },
    getMainWindow: () => ({ Zotero_Tabs: { selectedID: "reader-tab" } }),
    debug() {},
  };
  const outline = loadPaperOutline(zotero);
  const revived = [];
  outline._reviveOneReader = async (reader) => {
    revived.push(reader);
    return true;
  };
  outline._toast = () => {};

  assert.equal(await outline.reviveReaderFeatures(), 1);
  assert.deepEqual(revived, [current]);
});

test("文库页激活时重新唤起所有打开的 PDF 阅读器（忽略非 PDF）", async () => {
  const first = { type: "pdf" };
  const second = { type: "pdf" };
  const zotero = {
    Reader: { _readers: [first, { type: "epub" }, second], getByTabID: () => null },
    getMainWindow: () => ({ Zotero_Tabs: { selectedID: "zotero-pane" } }),
    debug() {},
  };
  const outline = loadPaperOutline(zotero);
  const revived = [];
  outline._reviveOneReader = async (reader) => {
    revived.push(reader);
    return true;
  };
  outline._toast = () => {};

  assert.equal(await outline.reviveReaderFeatures(), 2);
  assert.deepEqual(revived, [first, second]);
});

test("独立阅读器窗口触发重新唤起时仅命中该独立窗口", async () => {
  const detachedWindow = {};
  const detached = { type: "pdf", _window: detachedWindow };
  const tabReader = { type: "pdf", tabID: "reader-tab", _window: {} };
  const zotero = {
    Reader: { _readers: [tabReader, detached], getByTabID: () => tabReader },
    getMainWindow: () => ({ Zotero_Tabs: { selectedID: "reader-tab" } }),
    debug() {},
  };
  const outline = loadPaperOutline(zotero);
  const targets = outline._getReaderReviveTargets({ target: { ownerGlobal: detachedWindow } });
  assert.equal(targets.length, 1);
  assert.equal(targets[0], detached);
});

test("PDF 标签菜单按右键目标唤起休眠页，不依赖复制开关", async () => {
  let actions, current, selected, visible;
  const tabs = { selectedID: "library", select(id) { this.selectedID = id; } };
  const owner = { Zotero_Tabs: tabs };
  const api = loadPaperOutline({
    debug() {},
    MenuManager: { registerMenu(menu) { actions = menu.menus; } },
    Reader: { getByTabID: () => current },
    getMainWindows: () => [],
  });
  api.pref = () => false;
  api.registerCopyFile();
  const action = actions.find(a => a.label === api.REVIVE_MENU_LABEL);
  const ctx = { window: owner, tabID: "target", items: [], setVisible(v) { visible = v; } };
  action.onShowing({}, ctx);
  assert.equal(visible, false);
  ctx.items = [{ id: 51, isPDFAttachment: () => true }];
  action.onShowing({}, ctx);
  assert.equal(visible, true);
  api._sleep = async () => { current = { type: "pdf", itemID: 51, tabID: "target", _window: owner }; };
  api._reviveOneReader = async (r) => { selected = r; return true; };
  api._toast = () => {};
  assert.equal(await action.onCommand({}, ctx), 1);
  assert.equal(tabs.selectedID, "target");
  assert.equal(selected, current);
  current = undefined;
  api._sleep = async () => { tabs.selectedID = "elsewhere"; };
  assert.equal(await action.onCommand({}, ctx), 0);
});

test("切回与加载完成时重新查找阅读器，停用后解除标签监听", () => {
  let observer, current, removed;
  const api = loadPaperOutline({
    Reader: { registerEventListener() {}, _readers: [], getByTabID: () => current },
    Notifier: {
      registerObserver(o) { observer = o; return "observer"; },
      unregisterObserver(id) { removed = id; },
    },
    debug() {},
  });
  const calls = [];
  api._injectReaderOutline = r => calls.push(r);
  api.registerReaderOutline();
  const fire = action => observer.notify(action, "tab", ["t"]);
  fire("select");
  const before = current = { type: "pdf" };
  fire("load");
  before._isTabClosed = true;
  fire("select");
  const after = current = { type: "pdf" };
  fire("select");
  fire("close");
  api.unregisterReaderOutline();
  assert.equal(removed, "observer");
  assert.deepEqual(calls, [before, after]);
});

test("侧栏关闭或工具栏单独重绘时补回按钮，重复事件合并，旧文档退出后不再注入", async () => {
  const queue = [], elements = new Map();
  let observe, created = 0;
  const doc = { documentElement: {}, addEventListener() {}, getElementById: id => elements.get(id) };
  const rw = {
    document: doc, setTimeout(fn) { queue.push(fn); },
    MutationObserver: class {
      constructor(fn) { observe = () => fn([{ type: "childList" }]); }
      observe() {}
      disconnect() {}
    },
  };
  const r = { type: "pdf", _iframeWindow: rw };
  const api = loadPaperOutline({ debug() {} });
  api._injectDespaceButton = () => { created++; elements.set(api.DESPACE_BTN_ID, {}); };
  api._injectReaderInfoPanel = () => elements.set(api.READER_INFO_ID, {});
  api._injectAnnotCleanButton = () => elements.set(api.ANNOT_BTN_ID, {});
  await api._injectReaderOutline(r);
  assert.equal(created, 1);
  elements.delete(api.DESPACE_BTN_ID);
  elements.set("annotations", {});
  observe(); observe();
  assert.equal(queue.length, 1);
  queue.shift()();
  assert.equal(created, 2);
  assert.ok(elements.has(api.ANNOT_BTN_ID));
  assert.equal(elements.has("sidebarContent"), false);
  observe();
  elements.delete(api.DESPACE_BTN_ID);
  rw.document = {};
  queue.shift()();
  assert.equal(created, 2);
});

test("手动唤起会打开已折叠侧栏并等待大纲按钮，单纯切换不强制打开", async () => {
  const api = loadPaperOutline({ debug() {} });
  const els = {};
  const doc = { getElementById: key => els[key] };
  let selected = 0, opened = 0;
  const r = { type: "pdf", _iframeWindow: { document: doc }, toggleSidebar() { opened++; } };
  api._injectReaderOutline = async () => {};
  api._sleep = async () => {
    els.sidebarContent = {};
    els.viewOutline = { click() { selected++; } };
    els["paper-outline-reader"] = {};
  };
  assert.equal(await api._reviveOneReader(r, false), true);
  assert.equal(opened, 0);
  assert.equal(await api._reviveOneReader(r, true), true);
  assert.equal(opened, 1);
  assert.equal(selected, 1);
  delete els.sidebarContent;
  let nativeClicks = 0;
  els.sidebarToggle = { click() { nativeClicks++; els.sidebarContent = {}; } };
  assert.equal(await api._reviveOneReader(r, true), true);
  assert.equal(nativeClicks, 1);
  assert.equal(opened, 1);
});

test("异常 PDF 初始化无响应时，其余阅读器仍会唤起且任务会结束", async () => {
  const api = loadPaperOutline({ debug() {} });
  const broken = { type: "pdf", _initPromise: new Promise(() => {}) };
  const good = { type: "pdf", _iframeWindow: { document: {} }, _window: { Zotero_Tabs: { selectedID: "library" } }, tabID: "ok" };
  api._toast = () => {};
  api._timerHost = () => ({ setTimeout: fn => setTimeout(fn, 30), clearTimeout });
  assert.equal(await api._reviveReaders([broken, good], {}), 1);
});

test("停用时用 Zotero 实际返回的菜单编号注销，旧工具栏点击不再响应", () => {
  const removed = [];
  const api = loadPaperOutline({
    debug() {}, getMainWindows: () => [],
    MenuManager: { registerMenu: () => "plugin-prefixed-id", unregisterMenu: id => removed.push(id) },
  });
  api.registerCopyFile();
  const listeners = {};
  const doc = { addEventListener(type, listener) { listeners[type] = listener; } };
  api._ensureReaderInfoEventRouter(doc);
  api._handleReaderInfoAction = () => assert.fail("插件已关闭");
  api._shuttingDown = true;
  api.unregisterCopyFile();
  listeners.click({});
  assert.deepEqual(removed, ["plugin-prefixed-id"]);
});

test("休眠重开后侧栏已可见但当前窗口保存为关闭，手动唤起同步本窗口状态", async () => {
  const api = loadPaperOutline({ debug() {} });
  const state = { open: false, width: 325 };
  const tabs = {
    selectedID: "tab-1",
    getSidebarState: () => state,
    updateSidebarState(type, patch) { assert.equal(type, "reader"); Object.assign(state, patch); },
  };
  const doc = { getElementById: id => id === "viewOutline" ? { click() {} } : {} };
  const reader = { type: "pdf", tabID: "tab-1", _window: { Zotero_Tabs: tabs }, _iframeWindow: { document: doc } };
  api._injectReaderOutline = async () => {};
  await api._reviveOneReader(reader, false);
  assert.equal(state.open, false);
  await api._reviveOneReader(reader, true);
  assert.deepEqual(state, { open: true, width: 325 });
});
