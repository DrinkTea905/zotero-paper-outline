const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function load() {
  const menus = new Map();
  const notices = [];
  const copied = [];
  const Zotero = {
    debug() {},
    Prefs: { get() {} },
    MenuManager: { registerMenu(menu) { menus.set(menu.target, menu.menus); } },
    getMainWindows: () => [],
    getMainWindow: () => ({ name: "other" }),
    getActiveZoteroPane: () => ({ getSelectedItems: () => [attachment("other.pdf")] }),
    ProgressWindow: class {
      constructor({ window }) { this.window = window; }
      changeHeadline(title) { this.title = title; }
      show() { notices.push(this); }
      addDescription() {}
      startCloseTimer() {}
    },
    Utilities: { Internal: {
      getClipboard: () => "测 试",
      copyTextToClipboard: text => copied.push(text),
    } },
  };
  const context = vm.createContext({ Zotero, IOUtils: { exists: async () => true } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "paperOutline.js"), "utf8"), context);
  const po = context.PaperOutline;
  po._putFileOnClipboard = file => copied.push(file);
  return { po, menus, notices, copied };
}

const attachment = file => ({ isFileAttachment: () => true, getFilePath: () => file });

test("文库右键与阅读器标签右键按菜单选择复制，空选区不借用其他窗口", async () => {
  const { po, menus, copied, notices } = load();
  po.registerMenu();
  po.registerCopyFile();
  const win = { name: "source" };
  const menuElem = { ownerGlobal: win };
  const copy = menus.get("main/library/item").find(m => m.label.includes("复制 PDF"));
  await copy.onCommand({}, { menuElem, items: [attachment("library.pdf")] });
  await copy.onCommand({}, { menuElem, items: [] });
  await menus.get("main/tab")[0].onCommand({ target: menuElem }, { items: [attachment("tab.pdf")] });
  assert.deepEqual(copied, ["library.pdf", "tab.pdf"]);
  assert.equal(notices.length, 3);
  for (const notice of notices) assert.equal(notice.window, win);
  assert.match(notices[1].title, /未选中条目/);
});

test("窗口只监听一次 Ctrl+C，按当前文库视图复制，放行阅读器、输入框及未加载视图", () => {
  const { po } = load();
  const handlers = new Set();
  const tabs = { selectedID: "tab-2", selectedIsLibrary: true };
  const item = attachment("second.pdf");
  const view = { loaded: true, itemsView: { getSelectedItems: () => [item] } };
  const win = {
    Zotero_Tabs: tabs,
    ZoteroPane: { getLibraryView: id => id === "tab-2" ? view : null },
    addEventListener(type, fn) { handlers.add(fn); },
    removeEventListener(type, fn) { handlers.delete(fn); },
  };
  po.attachCopyFileToWindow(win);
  po.attachCopyFileToWindow(win);
  assert.equal(handlers.size, 1);
  const copied = [];
  po.copyAttachmentFiles = (items, owner) => copied.push({ item: items[0], owner });
  const press = (extra = {}) => {
    let prevented = false;
    for (const fn of handlers) fn({
      ctrlKey: true, key: "c", preventDefault() { prevented = true; }, stopPropagation() {}, ...extra,
    });
    return prevented;
  };
  assert.ok(press());
  assert.equal(copied[0].owner, win);
  assert.equal(copied[0].item, item);
  assert.equal(press({ composedPath: () => [{ localName: "input" }] }), false);
  assert.equal(press({ target: { isContentEditable: true } }), false);
  tabs.selectedIsLibrary = false;
  assert.equal(press(), false);
  tabs.selectedIsLibrary = true;
  view.loaded = false;
  assert.equal(press(), false);
  assert.equal(copied.length, 1);
  view.loaded = true;
  assert.ok(press());
  po.detachCopyFileFromWindow(win);
  assert.equal(handlers.size, 0);
});

test("阅读器拖出窗口后小猫与标注清理提示跟随新窗口，已关闭窗口不再弹窗", async () => {
  const { po, notices, copied } = load();
  const reader = { _window: {} };
  let click;
  po._makeHtmlEl = () => ({
    setAttribute() {}, appendChild() {}, addEventListener(type, fn) { click = fn; },
  });
  po._makeCatIconElement = () => ({});
  po._makeDespaceButton({}, reader);
  const win = reader._window = {};
  click({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(copied, ["测试"]);
  assert.equal(notices[0].window, win);
  const next = {};
  const highlight = {
    annotationType: "highlight", annotationText: "移 动",
    async saveTx() { reader._window = next; },
  };
  reader._item = { getAnnotations: () => [highlight] };
  await po.cleanAllAnnotations(reader);
  assert.equal(highlight.annotationText, "移动");
  assert.equal(notices[1].window, next);
  next.closed = true;
  po.copyReaderInfo(reader);
  assert.equal(notices.length, 2);
});

test("目录和 OCR 缓存清理均由设置窗口确认，取消或窗口关闭时保留缓存", async () => {
  const { po } = load();
  const prompts = [];
  const settings = { confirm(msg) { prompts.push(msg); return false; } };
  po._cache = { key: [] };
  po._mineruTextCache = new Map([["key", "text"]]);
  po._mineruCacheDir = () => null;
  po.clearAllCacheUI(settings);
  await po.clearMineruCacheUI(settings);
  settings.closed = true;
  po.clearAllCacheUI(settings);
  await po.clearMineruCacheUI(settings);
  assert.equal(prompts.length, 2);
  assert.deepEqual(po._cache, { key: [] });
  assert.equal(po._mineruTextCache.size, 1);
});
