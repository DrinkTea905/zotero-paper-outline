const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
function load(Zotero, globals = {}) {
  const ctx = vm.createContext({ Zotero, ...globals });
  vm.runInContext(read("paperOutline.js"), ctx);
  return ctx.PaperOutline;
}

test("安装包和更新清单对 Zotero 7–11 声明一致", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const app = manifest.applications.zotero;
  const entry = JSON.parse(read("update.json")).addons[app.id].updates
    .find((update) => update.version === manifest.version);
  assert.ok(entry.update_link.endsWith("/v" + manifest.version + "/paper-outline-gpt.xpi"));
  assert.equal(app.strict_min_version, "7.0");
  assert.equal(app.strict_max_version, "11.*");
  for (const key of ["strict_min_version", "strict_max_version"]) {
    assert.equal(entry.applications.zotero[key], app[key]);
  }
});

test("按当前文库标签读取选择，未加载、关闭、切到阅读器时不借用上一个视图", () => {
  const api = load({ getActiveZoteroPane: () => assert.fail("不应访问全局选区") });
  const tabs = { selectedID: "tab-b", selectedIsLibrary: true };
  let view;
  const win = { Zotero_Tabs: tabs, ZoteroPane: {
    getLibraryView: (id) => id === "tab-b" ? view : null,
    getSelectedItems: () => assert.fail("不能取上个视图"),
  } };
  assert.equal(api._selectedItems(win).length, 0);
  view = { loaded: false, itemsView: { getSelectedItems: () => [123] } };
  assert.equal(api._selectedItems(win).length, 0);
  view.loaded = true;
  assert.equal(api._selectedItems(win)[0], 123);
  assert.equal(api._selectedItems(win, { items: [] }).length, 0);
  tabs.selectedIsLibrary = false;
  assert.equal(api._selectedItems(win).length, 0);
  assert.equal(api._isLibraryTab({ Zotero_Tabs: { selectedID: "zotero-pane" } }), true);
  assert.equal(api._isLibraryTab({ Zotero_Tabs: { selectedID: "new", selectedType: "library" } }), true);
  assert.equal(api._isLibraryTab({ Zotero_Tabs: { selectedID: "new", isLibraryTab: id => id === "new" } }), true);
});

test("右键总结和大纲固定原选区及进度窗口，等待中切换选区不更改写回对象", async () => {
  const menus = [];
  const owner = {}, seen = [], progress = [];
  const api = load({
    MenuManager: { registerMenu: (menu) => menus.push(menu) },
    getMainWindow: () => assert.fail("不应猜测来源窗口"),
    ProgressWindow: class {
      constructor(opts) { progress.push(opts.window); }
      ItemProgress = class { setText() {} setProgress() {} };
      changeHeadline() {} show() {} addDescription() {} startCloseTimer() {}
    },
  });
  api.log = () => {};
  api._hasRequiredAIKey = () => true;
  api.registerMenu();
  const item = id => ({ id, isRegularItem: () => true, getField: () => "Example" });
  const ctx = { menuElem: { ownerGlobal: owner }, items: [item(1), item(2)] };
  api.generateSummary = async (it, onText, opts) => {
    assert.equal(opts.win, owner);
    await Promise.resolve();
    return "summary" + it.id;
  };
  api._saveSummaryNote = async (it, summary) => seen.push([it.id, summary]);
  api.summarize = async (it, line, win) => seen.push([it.id, win]);
  const summary = menus[0].menus[0].onCommand({}, ctx);
  ctx.items.splice(0, 2, item(3));
  await summary;
  await menus[0].menus[1].onCommand({}, ctx);
  assert.deepEqual(seen, [[1, "summary1"], [2, "summary2"], [3, owner]]);
  assert.deepEqual(progress, [owner, owner]);
});

test("拖出 PDF 后只重新唤起新窗口选中的阅读器，无匹配时不刷新其他窗口", () => {
  const win = { Zotero_Tabs: { selectedID: "new", selectedIsLibrary: false } };
  const other = { Zotero_Tabs: { selectedID: "old" } };
  const a = { type: "pdf", tabID: "old", _window: other };
  const b = { type: "pdf", tabID: "new", _window: win };
  const api = load({ getMainWindow: () => other, Reader: { _readers: [a, b], getByTabID: () => a } });
  const event = { target: { ownerGlobal: win } };
  assert.deepEqual(Array.from(api._getReaderReviveTargets(event)), [b]);
  win.Zotero_Tabs.selectedID = "closing";
  assert.equal(api._getReaderReviveTargets(event).length, 0);
});

test("同 key 的不同文库隔离缓存，个人库仍读旧数据", () => {
  const api = load({ Libraries: { userLibraryID: 1 } });
  api._cache = { ABCD: ["旧目录"] };
  const key = libraryID => api._itemCacheKey({ libraryID, key: "ABCD" });
  assert.equal(api._getCache(key(1))[0], "旧目录");
  assert.equal(api._getCache(key(2)), null);
  assert.notEqual(key(2), key(3));
});

test("重试和到期提醒使用插件计时器，关闭主窗口不干扰，卸载可取消", async () => {
  const delays = [], cancelled = [];
  const api = load({ getMainWindow: () => assert.fail("计时器不应依赖主窗口") }, {
    setTimeout(fn, delay) { delays.push(delay); if (delay === 10) fn(); return delays.length; },
    clearTimeout(id) { cancelled.push(id); },
  });
  await api._sleep(10);
  api._scheduleMineruExpiryReminder();
  api.cancelMineruExpiryReminder();
  assert.deepEqual(delays, [10, 3500]);
  assert.deepEqual(cancelled, [2]);
});

test("等待总结时停用，不写笔记或继续发起下一篇", async () => {
  const api = load({ ProgressWindow: class {
    ItemProgress = class {};
    show() {} changeHeadline() {}
  } });
  api._hasRequiredAIKey = () => true;
  let calls = 0;
  api.generateSummary = async () => { calls++; api._shuttingDown = true; return "结果"; };
  api._saveSummaryNote = () => assert.fail("不应回写");
  const items = [1, 2].map(id => ({ id, isRegularItem: () => true, getField: () => "" }));
  await api.runSummaryOnSelected({}, { window: {}, items });
  assert.equal(calls, 1);
});
