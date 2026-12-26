const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "paperOutline.js"), "utf8");

function sidebar() {
  const panel = {};
  const label = {};
  const host = { querySelector: (s) => s === "#paper-outline-reader" ? panel : label };
  const doc = { getElementById: (id) => id === "sidebarContent" ? host : null };
  return { doc, host, panel, label };
}

function setup() {
  const context = vm.createContext({ Zotero: { debug() {}, Prefs: { get() {} } } });
  vm.runInContext(source, context, { filename: "paperOutline.js" });
  const po = context.PaperOutline;
  const item = { key: "PAPER" };
  const { doc, host } = sidebar();
  const reader = { itemID: 23, _item: { id: 23, key: "PDF23" }, _iframeWindow: { document: doc } };
  const events = [];
  po._saveCacheFile = () => {};
  po._showReaderLoading = () => {};
  po._renderReaderOutline = (doc, host) => events.push(["render", doc, host]);
  po._showReaderError = (doc, host, box) => events.push(["error", doc, host, box]);
  const start = (force = false) => po._doGenerate(doc, host, item, reader, force);
  return { po, item, reader, events, start };
}

test("生成期间拖出窗口并重建侧栏，进度、成功和重试仅写入新的外层容器", async () => {
  for (const fail of [false, true]) {
    const { po, reader, events, start } = setup();
    const next = sidebar();
    po._generateReaderOutline = async (_, __, progress) => {
      await Promise.resolve();
      progress("正在分析");
      if (fail) throw new Error("断网");
      return [{ title: "前言" }];
    };
    const pending = start();
    reader.tabID = "new-tab";
    reader._window = {};
    reader._iframeWindow.document = next.doc;
    await pending;
    assert.equal(next.label.textContent, "正在分析");
    assert.deepEqual(events, [fail ? ["error", next.doc, next.host, next.panel] : ["render", next.doc, next.host]]);
  }
});

test("已关闭阅读器不访问失效文档，书签仍按原文献保存，插件已停用时不再写入", async () => {
  for (const shutdown of [false, true]) {
    const { po, reader, events, start } = setup();
    const entries = [{ title: "原文献" }];
    po._getEmbeddedOutline = async () => entries;
    const pending = start();
    reader._isTabClosed = true;
    po._shuttingDown = shutdown;
    let touched = false;
    reader._iframeWindow = { get document() { touched = true; throw new Error("已销毁"); } };
    await pending;
    assert.equal(touched, false);
    assert.equal(po._getCache("PDF23"), shutdown ? null : entries);
    assert.deepEqual(events, []);
  }
});

test("较早的书签请求晚于 AI 返回，不覆盖目录、页码和界面", async () => {
  const { po, reader, events, start } = setup();
  let release;
  po._getEmbeddedOutline = () => new Promise((resolve) => { release = resolve; });
  po._getWorkerPages = async () => ["全文".repeat(500)];
  po._hasReadablePdfText = () => true;
  po._prepareAI = async () => ({});
  po._contextWindowTokens = () => 0;
  po.callAI = async () => '[{"title":"新目录","level":1}]';
  let observed;
  po._fillPages = async (_, r, outline) => {
    observed = [r, po._getCache("PDF23")];
    outline[0].page = 2;
  };
  const first = start();
  await start(true);
  release([{ title: "旧目录" }]);
  await first;
  assert.deepEqual(observed, [reader, null]);
  assert.equal(po._getCache("PDF23")[0].title, "新目录");
  assert.equal(po._getCache("PDF23")[0].page, 2);
  assert.equal(events.length, 1);
  assert.equal(po._outlineJobs.size, 0);
});

test("后台页码修复完成时，不覆盖其他窗口新生成的目录", async () => {
  const { po, reader, item, events } = setup();
  po._setCache(reader._item.key, [{ title: "甲", page: 1 }, { title: "乙", page: 1 }]);
  po._getWorkerPages = async () => ["目录", "正文"];
  po._detectPrintedContentsPages = () => new Set([0]);
  const fresh = [{ title: "新目录" }];
  po._fillPages = async (_, __, entries) => {
    entries[0].page = 2;
    po._setCache(reader._item.key, fresh);
  };
  assert.equal(await po._repairCachedOutlinePages(item, reader), false);
  assert.equal(po._getCache(reader._item.key), fresh);
  assert.deepEqual(events, []);
});

test("同一父条目的多个 PDF 并行完成，只刷新相同附件的阅读器", async () => {
  const { po, item, events } = setup();
  const docs = [sidebar(), sidebar()];
  const attachments = [21, 22].map(id => ({ id, key: "PDF" + id }));
  const readers = attachments.map((att, i) => {
    const r = { itemID: att.id, _item: att, _iframeWindow: { document: docs[i].doc } };
    po._readerBindings.set(r, { doc: docs[i].doc, attachmentID: att.id });
    return r;
  });
  const context = vm.createContext({ Zotero: { Reader: { _readers: readers } } });
  vm.runInContext(source, context);
  const api = context.PaperOutline;
  api._readerBindings = po._readerBindings;
  api._renderReaderOutline = po._renderReaderOutline;
  api._saveCacheFile = () => {};
  api._pdfAttachments = () => attachments;
  api._setCache(item.key, [{ title: "无法确定来源" }]);
  assert.equal(api._cachedOutline(item, attachments[0]), null);
  await Promise.all(attachments.map(att => api._runOutlineJob(item, att, async () => [{ title: att.key }])));
  assert.deepEqual(events.map(event => event[1]), docs.map(d => d.doc));
  for (const att of attachments) assert.equal(api._cachedOutline(item, att)[0].title, att.key);
  api._pdfAttachments = () => [attachments[0]];
  api._clearCache(attachments[0].key);
  assert.equal(api._cachedOutline(item, attachments[0])[0].title, "无法确定来源");
});

test("自动目录缺少分页文本时，补页码只读原附件，不再选择其他 PDF", async () => {
  const { po, item } = setup();
  const att = { id: 31, key: "FILE31" };
  const called = [];
  po._getWorkerPages = async a => { called.push(a.id); return ["前言", "第二章 结果分析"]; };
  po._resolveAttachment = async () => ({ id: 32 });
  po._prepareAI = async () => ({});
  po._contextWindowTokens = () => 0;
  po.callAI = async () => '[{"title":"第二章 结果分析","level":1}]';
  const out = await po._buildOutlineAuto(item, att, null, { text: "全文".repeat(500) });
  assert.deepEqual(called, [31]);
  assert.equal(out[0].page, 2);
  assert.equal(po._getCache(att.key), out);
});
