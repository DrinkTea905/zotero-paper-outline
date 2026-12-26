/* global Zotero */
// ───────────────────────────────────────────────────────────────
//  Paper Outline —— 核心逻辑
//  流程：选中条目 → 取最佳PDF附件 → 取全文 → (长文分块)并发调AI
//        → 得到层级目录+逐节摘要 → 拼成HTML → 存为子笔记
// ───────────────────────────────────────────────────────────────

var PaperOutline = {
  id: null,
  rootURI: null,
  _shuttingDown: false,
  _prefPaneID: "paper-outline-prefpane",
  _addedWindows: new Set(),
  _readerOutlineListener: null,
  _readerTabObserver: null,
  _readerBindings: new WeakMap(),
  _despaceToolbarListener: null,
  _despaceAnnotListener: null,
  _copyFileKeyWindows: null,
  _modelListCache: null,
  _modelMetaCache: null,
  _cacheSaveChain: null,
  MINERU_API_BASE: "https://mineru.net/api/v4",
  MINERU_TOKEN_URL: "https://mineru.net/apiManage/token",
  MINERU_TOKEN_DAYS: 90,
  MINERU_WARNING_DAYS: 14,
  MINERU_MAX_UPLOAD_BYTES: 200 * 1024 * 1024,
  MINERU_MAX_ZIP_BYTES: 100 * 1024 * 1024,
  _mineruTextCache: null,
  _mineruInFlight: null,
  _mineruReminderTimer: null,

  init({ id, version, rootURI }) {
    this._shuttingDown = false;
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
    // 暴露到 Zotero 主对象，方便在「运行 JavaScript」里诊断/手动触发
    try { Zotero.PaperOutlineGPT = this; } catch (e) {}
    try { this._migratePrefs(); } catch (e) {}
    try { this._scheduleMineruExpiryReminder(); } catch (e) {}
  },

  // 旧版偏好迁移：
  // 1) openai.* → 统一的 apiKey/apiUrl/model，并清除旧明文 Key
  // 2) 旧 provider === "openai" 无损迁移到 custom（补齐 OpenAI 默认地址）
  // 3) 全局配置按服务商分桶迁移
  // 4) 清理已知过时默认模型，置空以便自动追新发现
  _migratePrefs() {
    const P = "extensions.paperoutline.";
    const get = (k) => Zotero.Prefs.get(P + k, true);
    const set = (k, v) => Zotero.Prefs.set(P + k, v, true);
    const clearKey = (k) => {
      try {
        if (typeof Zotero.Prefs.clear === "function") {
          Zotero.Prefs.clear(P + k, true);
          return;
        }
      } catch (e) {}
      try { set(k, ""); } catch (e) {}
    };

    const legacyOpenAIKey = get("openai.apiKey");
    if (!get("apiKey") && legacyOpenAIKey) set("apiKey", legacyOpenAIKey);
    if (legacyOpenAIKey !== undefined && legacyOpenAIKey !== null && legacyOpenAIKey !== "") {
      clearKey("openai.apiKey");
    }
    if (!get("model") && get("openai.model")) set("model", get("openai.model"));
    const oldUrl = get("openai.apiUrl");
    // 仅迁移用户自定义过的 URL（旧默认 deepseek 地址不迁，留空走预设，便于切换服务商）
    if (!get("apiUrl") && oldUrl && oldUrl !== "https://api.deepseek.com/chat/completions") {
      set("apiUrl", oldUrl);
    }

    const migrated = get("providerConfigsMigrated") === true;
    const requestedProvider = String(get("provider") || "deepseek").trim() || "deepseek";
    let provider;

    if (requestedProvider === "openai") {
      const readLegacyOpenAI = (key) => {
        const scoped = get("providerConfig.openai." + key);
        if (scoped !== undefined && scoped !== null && String(scoped).trim()) {
          return String(scoped).trim();
        }
        if (!migrated) {
          const globalVal = get(key);
          if (globalVal !== undefined && globalVal !== null && String(globalVal).trim()) {
            return String(globalVal).trim();
          }
        }
        return "";
      };
      const existingCustom = this.getProviderConfig("custom");
      const oaKey = readLegacyOpenAI("apiKey");
      const oaModel = readLegacyOpenAI("model");
      const oaUrl = readLegacyOpenAI("apiUrl") || "https://api.openai.com/v1/chat/completions";
      this.saveProviderConfig(
        "custom",
        {
          apiUrl: oaUrl || existingCustom.apiUrl || "https://api.openai.com/v1/chat/completions",
          apiKey: oaKey || existingCustom.apiKey || "",
          model: oaModel || existingCustom.model || "",
        },
        true
      );
      clearKey("providerConfig.openai.apiKey");
      set("providerConfigsMigrated", true);
      provider = "custom";
    } else {
      provider = Object.prototype.hasOwnProperty.call(this.PROVIDERS, requestedProvider)
        ? requestedProvider
        : "deepseek";
      // v1.7.9：把旧版「当前全局」AI 配置迁移到当前服务商名下。
      // 其他服务商保持空配置，切换时不再误用当前服务商的 Key/URL/模型。
      if (!migrated) {
        this.saveProviderConfig(provider, this.getProviderConfig(provider), true);
        set("providerConfigsMigrated", true);
      }
    }

    // 清理已知过时默认模型，置空以便自动走 /models 追新发现。
    // 仅清理官方端点下的过时值；自定义中转可能仍使用旧别名，必须保留用户配置。
    const obsoleteByProvider = {
      deepseek: {
        models: ["deepseek-chat"],
        officialUrls: [
          "",
          "https://api.deepseek.com/chat/completions",
          "https://api.deepseek.com/v1/chat/completions",
        ],
      },
      mimo: {
        models: ["mimo-v2.5", "mimo-v2.5-pro"],
        officialUrls: ["", "https://api.xiaomimimo.com/v1/chat/completions"],
      },
      moonshot: {
        models: ["moonshot-v1-8k"],
        officialUrls: ["", "https://api.moonshot.cn/v1/chat/completions"],
      },
    };
    for (const [p, rule] of Object.entries(obsoleteByProvider)) {
      const scopedModel = String(get("providerConfig." + p + ".model") || "").trim();
      const scopedUrl = String(get("providerConfig." + p + ".apiUrl") || "")
        .trim()
        .replace(/\/+$/, "");
      if (scopedModel && rule.models.includes(scopedModel) && rule.officialUrls.includes(scopedUrl)) {
        set("providerConfig." + p + ".model", "");
        if (provider === p) set("model", "");
      } else if (provider === p) {
        const globalModel = String(get("model") || "").trim();
        const globalUrl = String(get("apiUrl") || "")
          .trim()
          .replace(/\/+$/, "");
        if (globalModel && rule.models.includes(globalModel) && rule.officialUrls.includes(globalUrl)) {
          set("model", "");
          if (!scopedModel) set("providerConfig." + p + ".model", "");
        }
      }
    }

    // 旧版本没有保存 Token 录入时间；升级后从首次读取时开始估算 90 天有效期。
    if (get("mineruToken") && !parseInt(get("mineruTokenSavedAt") || "0", 10)) {
      set("mineruTokenSavedAt", String(Date.now()));
      set("mineruTokenExpired", false);
      set("mineruExpiryReminderAt", "0");
    }

    // 历史官方默认提示词平滑迁移：仅当用户偏好中保存的是旧版官方原样默认词时更新为新版；
    // 用户自定义修改过的提示词一律保留，绝不覆盖。
    const storedOutlinePrompt = String(get("prompt") || "").trim();
    if (storedOutlinePrompt && this._isLegacyOutlinePrompt(storedOutlinePrompt)) {
      set("prompt", this.DEFAULT_PROMPT);
    }
    const storedSummaryPrompt = String(get("summaryPrompt") || "").trim();
    if (storedSummaryPrompt && this._isLegacySummaryPrompt(storedSummaryPrompt)) {
      const presetKey = String(get("summaryPreset") || "humanities").trim() || "humanities";
      const nextSummaryPrompt =
        (this.SUMMARY_PROMPT_PRESETS && this.SUMMARY_PROMPT_PRESETS[presetKey]) ||
        this.SUMMARY_PROMPT;
      set("summaryPrompt", nextSummaryPrompt);
    }
  },

  log(msg) {
    Zotero.debug("[PaperOutline] " + msg);
  },

  // ── 偏好读取（带默认值）────────────────────────────────
  pref(key, fallback) {
    const v = Zotero.Prefs.get("extensions.paperoutline." + key, true);
    return v === undefined || v === null || v === "" ? fallback : v;
  },

  DEFAULT_PROMPT:
    "你是论文结构分析助手。请阅读给定的论文正文，输出层级化目录（table of contents）。" +
    "仅收录正文章节标题，不要把论文总标题、作者信息、摘要、关键词、参考文献或致谢当成正文章节。" +
    "为每个章节给出不超过 60 字的中文核心总结，直接写出该节的具体判断、论点或核心内容，" +
    "避免「讨论了某问题的现状与不足」这类空泛概括。" +
    "只输出 JSON，格式严格为：" +
    '{"outline":[{"level":1,"title":"章节标题","rawTitle":"原文精确标题","summary":"核心总结"}]}。' +
    "level 表示层级（1 为一级标题，2 为二级，以此类推）。" +
    "title 必须带序号前缀：优先保留原文的章节序号（如 一、二、、（一）（二）、1. 2.、(1)(2) 等）；" +
    "若原文标题没有显式序号，按层级自动补全——一级用「一、二、三、…」，二级用「（一）（二）（三）…」，" +
    "三级用「1. 2. 3. …」，四级用「(1)(2)(3)…」，同级按出现顺序连续编号。" +
    "若原文章节标题是英文，title 请翻译成中文（序号保留），同时 rawTitle 必须保留原文中的精确英文标题（中文论文则 rawTitle 与原文标题一致）。不要输出 JSON 以外的任何文字。",

  // 历史官方默认目录提示词（供老版本平滑升级识别，不覆盖用户自定义修改）
  LEGACY_DEFAULT_PROMPTS: [
    "你是论文结构分析助手。请阅读给定的论文正文，输出层级化目录（table of contents）。为每个章节给出不超过 60 字的中文核心总结，提炼主要观点，可采用「总结了…，指出了…，讨论了…，强调了…」这类句式。只输出 JSON，格式严格为：{\"outline\":[{\"level\":1,\"title\":\"章节标题\",\"summary\":\"核心总结\"}]}。level 表示层级（1 为一级标题，2 为二级，以此类推）。若原文章节标题是英文，title 请翻译成中文。不要输出 JSON 以外的任何文字。",
    "你是论文结构分析助手。请阅读给定的论文正文，输出层级化目录（table of contents）。为每个章节给出不超过 60 字的中文核心总结，提炼主要观点，可采用「总结了…，指出了…，讨论了…，强调了…」这类句式。只输出 JSON，格式严格为：{\"outline\":[{\"level\":1,\"title\":\"章节标题\",\"summary\":\"核心总结\"}]}。level 表示层级（1 为一级标题，2 为二级，以此类推）。title 必须带序号前缀：优先保留原文的章节序号（如 一、二、、（一）（二）、1. 2.、(1)(2) 等）；若原文标题没有显式序号，按层级自动补全——一级用「一、二、三、…」，二级用「（一）（二）（三）…」，三级用「1. 2. 3. …」，四级用「(1)(2)(3)…」，同级按出现顺序连续编号。若原文章节标题是英文，title 请翻译成中文（序号保留）。不要输出 JSON 以外的任何文字。",
    "你是论文结构分析助手。请阅读给定的论文正文，输出层级化目录（table of contents）。为每个章节给出不超过 60 字的中文核心总结，提炼主要观点，可采用「总结了…，指出了…，讨论了…，强调了…」这类句式。只输出 JSON，格式严格为：{\"outline\":[{\"level\":1,\"title\":\"章节标题\",\"rawTitle\":\"原文精确标题\",\"summary\":\"核心总结\"}]}。level 表示层级（1 为一级标题，2 为二级，以此类推）。title 必须带序号前缀：优先保留原文的章节序号（如 一、二、、（一）（二）、1. 2.、(1)(2) 等）；若原文标题没有显式序号，按层级自动补全——一级用「一、二、三、…」，二级用「（一）（二）（三）…」，三级用「1. 2. 3. …」，四级用「(1)(2)(3)…」，同级按出现顺序连续编号。若原文章节标题是英文，title 请翻译成中文（序号保留），同时 rawTitle 必须保留原文中的精确英文标题（中文论文则 rawTitle 与原文标题一致）。不要输出 JSON 以外的任何文字。",
  ],

  // 整篇总结提示词（默认；设置里可改，清空回落到此）。AI 用 Markdown 输出，写入笔记时转 HTML。
  SUMMARY_PROMPT:
    "请总结这篇学术论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，" +
    "不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n" +
    "1. 全文控制在 1000–1500 字之间，凝练充实，不得遗漏核心论证与结论；\n" +
    "2. 开头先用 2–3 句简明点明论文的核心研究问题、研究对象与全文核心观点；\n" +
    "3. 严格按照论文实际章节推进顺序分模块梳理主体内容，贴合原文标题与行文脉络；将研究背景、制度或理论沿革、核心论证、法条/判例/史料/数据依据、结论与现实启示自然融入对应部分，原文未涉及的方面不必硬凑；\n" +
    "4. 保留关键数据、典型案例、核心制度规则与重要学术观点，并明确区分作者自身主张与作者所评述或批评的既有观点；\n" +
    "5. 仅依据给定正文总结，严禁补充原文未提及的事实、法条、数据或外部评价；\n" +
    "6. 使用分级标题+要点的结构化 Markdown 排版，逻辑清晰，重点信息加粗标注。",

  // 多学科整篇总结模板预设（humanities 为默认，与 SUMMARY_PROMPT 一致）
  SUMMARY_PROMPT_PRESETS: {
    general:
      "请总结这篇学术论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，" +
      "不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n" +
      "1. 全文控制在 1000–1500 字之间，凝练充实，不得遗漏核心发现与结论；\n" +
      "2. 开头先用 2–3 句概括研究问题、研究对象与全文核心论点；\n" +
      "3. 顺应论文实际行文与章节顺序分模块梳理主体内容，自然覆盖研究背景与文献脉络、理论框架或研究方法、核心论证与关键发现、主要结论与学术贡献（原文未涉及的方面不必硬凑）；\n" +
      "4. 保留关键数据、代表性证据与核心概念定义，并明确区分作者自身观点与所引述或批评的既有研究；\n" +
      "5. 仅依据给定正文总结，严禁编造原文未提及的数据、事实或外部评价；\n" +
      "6. 使用分级标题+要点的结构化 Markdown 排版，逻辑清晰，重点信息加粗标注。",
    humanities:
      "请总结这篇学术论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，" +
      "不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n" +
      "1. 全文控制在 1000–1500 字之间，凝练充实，不得遗漏核心论证与结论；\n" +
      "2. 开头先用 2–3 句简明点明论文的核心研究问题、研究对象与全文核心观点；\n" +
      "3. 严格按照论文实际章节推进顺序分模块梳理主体内容，贴合原文标题与行文脉络；将研究背景、制度或理论沿革、核心论证、法条/判例/史料/数据依据、结论与现实启示自然融入对应部分，原文未涉及的方面不必硬凑；\n" +
      "4. 保留关键数据、典型案例、核心制度规则与重要学术观点，并明确区分作者自身主张与作者所评述或批评的既有观点；\n" +
      "5. 仅依据给定正文总结，严禁补充原文未提及的事实、法条、数据或外部评价；\n" +
      "6. 使用分级标题+要点的结构化 Markdown 排版，逻辑清晰，重点信息加粗标注。",
    stem:
      "请总结这篇理工/实证研究论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，" +
      "不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n" +
      "1. 全文控制在 1000–1500 字之间，提炼正文实质内容，不要只改写摘要；\n" +
      "2. 开头先用 2–3 句点明研究痛点、核心方案与最关键的实证结论；\n" +
      "3. 顺应论文行文顺序分模块梳理：研究动机与问题定义、核心方法/模型架构/实验设计、数据集与评估指标、主要量化结果与消融对比、结论与局限性（原文未涉及项不必硬凑）；\n" +
      "4. 准确保留关键指标数值、基线对比幅度、核心公式或机制原理；仅依据给定正文总结，严禁编造数值或未出现的实验结论；\n" +
      "5. 使用分级标题+要点（必要时可用简洁表格）的结构化 Markdown 排版，重点指标加粗标注。",
    brief:
      "请对这篇论文做极简速览总结（你的输出必须是简体中文）。直接输出正文，不要开场白，也不要复述标题。要求：\n" +
      "1. 全文控制在 400 字以内；\n" +
      "2. 按三部分输出：「## 一句话主旨」「## 核心论点（3–5 条）」「## 关键证据与结论」；\n" +
      "3. 仅依据给定正文提炼，区分作者核心主张与所回应的既有观点，严禁编造原文未提及内容；\n" +
      "4. 高度凝练、重点信息加粗，便于 30 秒内掌握全文主干。",
  },

  // 历史官方默认总结提示词（供老版本平滑升级识别，不覆盖用户自定义修改）
  LEGACY_SUMMARY_PROMPTS: [
    "请总结这篇学术论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n1. 全文控制在 1000 字以内；\n2. 先点明论文的核心研究问题、研究对象与全文核心观点；\n3. 按论文行文逻辑分模块梳理，覆盖研究背景、制度沿革、核心论证、史料依据、结论与现实启示；\n4. 保留关键数据、典型案例、核心制度规则与重要学术观点；\n5. 使用分级标题+要点的结构化排版，逻辑清晰，重点信息加粗标注；\n6. 抓主干、不遗漏核心结论；宁可凝练也不要超过 1000 字。",
    "请总结这篇学术论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n1. 全文控制在 1000 字以内；\n2. 先一句话概括研究问题、研究对象与核心论点；\n3. 分模块梳理：研究背景与文献脉络、理论框架与研究方法、核心发现与论证逻辑、主要结论、学术贡献与局限；\n4. 保留关键数据、代表性证据与核心概念定义；\n5. 使用分级标题+要点的结构化 Markdown 排版，重点信息加粗标注。",
    "请总结这篇理工/实证研究论文的核心内容（你的输出必须是简体中文）。直接输出总结正文，不要任何开场白或客套话（例如「好的」「以下是……的总结」等），也不要复述论文标题。要求：\n1. 全文控制在 1000 字以内；\n2. 分模块梳理：研究痛点与动机、核心方法/模型架构/实验设计、数据集与评估指标、主要量化结果与消融对比、结论与局限性；\n3. 准确保留关键指标数值、基线对比幅度、核心公式或机制原理；\n4. 使用分级标题+要点（必要时可用简洁表格）的结构化 Markdown 排版，重点指标加粗标注。",
    "请对这篇论文做极简速览总结（你的输出必须是简体中文）。直接输出正文，不要开场白，也不要复述标题。要求：\n1. 全文控制在 400 字以内；\n2. 按三部分输出：「## 一句话主旨」「## 核心论点（3–5 条）」「## 关键证据与结论」；\n3. 高度凝练、重点信息加粗，便于 30 秒内掌握全文主干。",
  ],

  _normalizePromptText(text) {
    return String(text || "").replace(/\r\n?/g, "\n").trim();
  },

  _isLegacyOutlinePrompt(text) {
    const norm = this._normalizePromptText(text);
    if (!norm) return false;
    return (this.LEGACY_DEFAULT_PROMPTS || []).some((p) => this._normalizePromptText(p) === norm);
  },

  _isLegacySummaryPrompt(text) {
    const norm = this._normalizePromptText(text);
    if (!norm) return false;
    return (this.LEGACY_SUMMARY_PROMPTS || []).some((p) => this._normalizePromptText(p) === norm);
  },

  _resolveOutlinePrompt() {
    const stored = this._normalizePromptText(
      Zotero.Prefs.get("extensions.paperoutline.prompt", true)
    );
    if (!stored) return this.DEFAULT_PROMPT;
    if (stored === this._normalizePromptText(this.DEFAULT_PROMPT) || this._isLegacyOutlinePrompt(stored)) {
      return this.DEFAULT_PROMPT;
    }
    return stored;
  },

  // 未知模型继续使用旧版 60,000 字符的保守上限；已知模型按上下文窗口动态计算。
  SUMMARY_FALLBACK_MAX_CHARS: 60000,
  SUMMARY_OUTPUT_RESERVE_TOKENS: 4096,
  CONTEXT_SAFETY_RATIO: 0.95,

  // 子笔记里的整篇总结标记（用于去重判断：同一文献已有总结笔记则自动模式跳过）
  SUMMARY_MARKER: "由 Paper Outline 生成 · 整篇总结",

  // 页码增强：当把带「===== 第 N 页 =====」标记的全文喂给 AI 时附加，让它标出每节起始页
  PAGE_INSTRUCTION:
    "【页码要求】正文中我用「===== 第 N 页 =====」标出了每页起始。" +
    "请在每个目录条目里额外输出一个整数字段 page，值＝该章节标题所在页码" +
    "（不要使用论文首页或前置“目录/目次”页里列出的页码；同一标题在目录页和正文均出现时，必须取正文标题真正开始的页面）" +
    "（取标题上方最近的「第 N 页」标记）。即每个条目形如 " +
    '{"level":1,"title":"…","rawTitle":"…","summary":"…","page":3}。',

  // ── 菜单注册 ────────────────────────────────────────────
  // Zotero 8/9：用 Zotero.MenuManager.registerMenu（自动管理所有窗口）
  // Zotero 7：退化为逐窗口注入 #zotero-itemmenu
  MENU_LABEL: "📑 AI 生成目录",
  SUMMARY_MENU_LABEL: "📝 AI 整篇总结 → 笔记",
  REVIVE_MENU_LABEL: "🔄 重新唤起 Paper Outline",
  _menuID: "paper-outline-menu",
  _reviveMenuID: "paper-outline-revive-menu",
  _reviveReaderMenuID: "paper-outline-revive-reader-menu",
  _registeredMenuIDs: [],
  _usedMenuManager: false,

  registerMenu() {
    if (Zotero.MenuManager && typeof Zotero.MenuManager.registerMenu === "function") {
      this._registeredMenuIDs = [];
      let itemMenuOk = false;
      try {
        const itemMenuID = Zotero.MenuManager.registerMenu({
          menuID: this._menuID,
          pluginID: this.id,
          target: "main/library/item", // 条目右键菜单
          menus: [
            {
              menuType: "menuitem",
              label: this.SUMMARY_MENU_LABEL,
              // Zotero 8/9：label 属性不渲染，需在 onShowing 里给 DOM 元素设 label
              onShowing: (event, context) => {
                try {
                  if (context && context.menuElem) {
                    context.menuElem.setAttribute("label", PaperOutline.SUMMARY_MENU_LABEL);
                  }
                } catch (e) {}
              },
              onCommand: (event, context) => this.runSummaryOnSelected(event, context),
            },
            {
              menuType: "menuitem",
              label: this.MENU_LABEL,
              onShowing: (event, context) => {
                try {
                  if (context && context.menuElem) {
                    context.menuElem.setAttribute("label", PaperOutline.MENU_LABEL);
                  }
                } catch (e) {}
              },
              onCommand: (event, context) => this.runOnSelected(event, context),
            },
            {
              menuType: "menuitem",
              label: "📋 复制 PDF 文件",
              onShowing: (event, context) => {
                try {
                  if (context && context.menuElem) context.menuElem.setAttribute("label", "📋 复制 PDF 文件");
                  if (context && context.setVisible) context.setVisible(PaperOutline.pref("copyFile", true)); // 总开关
                } catch (e) {}
              },
              onCommand: (event, context) => this.copySelectedFile(event, context),
            },
          ],
        });
        this._registeredMenuIDs.push(itemMenuID || this._menuID);
        itemMenuOk = true;
      } catch (e) {
        this.log("MenuManager.registerMenu (main/library/item) failed: " + e);
      }

      const reviveMenu = (target, menuID) => {
        try {
          const registeredID = Zotero.MenuManager.registerMenu({
            menuID,
            pluginID: this.id,
            target,
            menus: [
              {
                menuType: "menuitem",
                label: this.REVIVE_MENU_LABEL,
                onShowing: (event, context) => {
                  try {
                    if (context && context.menuElem) {
                      context.menuElem.setAttribute("label", PaperOutline.REVIVE_MENU_LABEL);
                    }
                  } catch (e) {}
                },
                onCommand: (event, context) => this.reviveReaderFeatures(event, context),
              },
            ],
          });
          this._registeredMenuIDs.push(registeredID || menuID);
        } catch (e) {
          this.log("MenuManager.registerMenu (" + target + ") failed: " + e);
        }
      };
      if (itemMenuOk) {
        reviveMenu("main/menubar/tools", this._reviveMenuID);
        reviveMenu("reader/menubar/view", this._reviveReaderMenuID);
        this._usedMenuManager = true;
        this.log("menus registered via MenuManager");
        return;
      }
      this._registeredMenuIDs = [];
    }
    // Zotero 7 退化路径
    this._usedMenuManager = false;
    for (const win of Zotero.getMainWindows()) this.addToWindow(win);
  },

  unregisterMenu() {
    try {
      if (this._usedMenuManager && Zotero.MenuManager && Zotero.MenuManager.unregisterMenu) {
        const menuIDs = this._registeredMenuIDs.length
          ? this._registeredMenuIDs
          : [this._menuID, this._reviveMenuID, this._reviveReaderMenuID];
        for (const menuID of menuIDs) {
          try { Zotero.MenuManager.unregisterMenu(menuID); } catch (e2) {}
        }
      }
      this._registeredMenuIDs = [];
      this.removeFromAllWindows();
    } catch (e) {
      this.log("unregisterMenu error: " + e);
    }
  },

  // —— 以下仅 Zotero 7 退化路径使用 ——
  addToWindow(window) {
    try {
      const doc = window.document;
      const itemMenu = doc.getElementById("zotero-itemmenu");
      if (itemMenu && !doc.getElementById("paper-outline-menuitem")) {
        const ms = doc.createXULElement("menuitem");
        ms.id = "paper-outline-summary-menuitem";
        ms.setAttribute("label", this.SUMMARY_MENU_LABEL);
        ms.addEventListener("command", (event) => this.runSummaryOnSelected(event, { window }));
        itemMenu.appendChild(ms);
        const mi = doc.createXULElement("menuitem");
        mi.id = "paper-outline-menuitem";
        mi.setAttribute("label", this.MENU_LABEL);
        mi.addEventListener("command", (event) => this.runOnSelected(event, { window }));
        itemMenu.appendChild(mi);
        const mc = doc.createXULElement("menuitem");
        mc.id = "paper-outline-copyfile-menuitem";
        mc.setAttribute("label", "📋 复制 PDF 文件");
        mc.addEventListener("command", (event) => this.copySelectedFile(event, { window }));
        itemMenu.appendChild(mc);
        const onPopupShowing = () => {
          try {
            mc.hidden = !PaperOutline.pref("copyFile", true);
          } catch (e) {}
        };
        itemMenu.addEventListener("popupshowing", onPopupShowing);
        window.__poItemMenuShowing = { itemMenu, onPopupShowing };
      }

      const toolsMenu = doc.getElementById("menu_ToolsPopup");
      if (toolsMenu && !doc.getElementById("paper-outline-revive-menuitem")) {
        const revive = doc.createXULElement("menuitem");
        revive.id = "paper-outline-revive-menuitem";
        revive.setAttribute("label", this.REVIVE_MENU_LABEL);
        revive.addEventListener("command", (event) => this.reviveReaderFeatures(event));
        toolsMenu.appendChild(revive);
      }

      if (
        doc.getElementById("paper-outline-menuitem") ||
        doc.getElementById("paper-outline-revive-menuitem")
      ) {
        this._addedWindows.add(window);
      }
    } catch (e) {
      this.log("addToWindow error: " + e);
    }
  },

  removeFromWindow(window) {
    try {
      if (window.__poItemMenuShowing) {
        try {
          window.__poItemMenuShowing.itemMenu.removeEventListener(
            "popupshowing",
            window.__poItemMenuShowing.onPopupShowing
          );
        } catch (e) {}
        try { delete window.__poItemMenuShowing; } catch (e) {}
      }
      window.document.getElementById("paper-outline-menuitem")?.remove();
      window.document.getElementById("paper-outline-summary-menuitem")?.remove();
      window.document.getElementById("paper-outline-copyfile-menuitem")?.remove();
      window.document.getElementById("paper-outline-revive-menuitem")?.remove();
      this._addedWindows.delete(window);
    } catch (e) {
      this.log("removeFromWindow error: " + e);
    }
  },

  removeFromAllWindows() {
    for (const win of [...this._addedWindows]) this.removeFromWindow(win);
  },

  HTML_NS: "http://www.w3.org/1999/xhtml",

  _getReaderAttachment(reader) {
    if (!reader) return null;
    if (reader._item) return reader._item;
    try {
      if (reader.itemID && Zotero && Zotero.Items && typeof Zotero.Items.get === "function") {
        return Zotero.Items.get(reader.itemID) || null;
      }
    } catch (e) {}
    return null;
  },

  // ── 阅读器左侧「大纲」栏注入（DOM 注入 reader iframe，参考 jasminum）──
  registerReaderOutline() {
    try {
      if (Zotero.Reader && typeof Zotero.Reader.registerEventListener === "function") {
        if (!this._readerOutlineListener) {
          this._readerOutlineListener = (event) => {
            if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
            PaperOutline._injectReaderOutline(event.reader);
          };
          Zotero.Reader.registerEventListener(
            "renderToolbar",
            this._readerOutlineListener,
            this.id
          );
        }
        // 处理已经打开的阅读器
        try {
          (Zotero.Reader._readers || []).forEach((r) => PaperOutline._injectReaderOutline(r));
        } catch (e) {}
        // 休眠标签重新加载时会产生新的 Reader，同一窗口也可能复用原标签 ID。
        if (this._readerTabObserver == null && Zotero.Notifier?.registerObserver) {
          this._readerTabObserver = Zotero.Notifier.registerObserver({
            notify: (action, type, ids) => {
              if (this._shuttingDown || type !== "tab" || !["load", "select"].includes(action)) return;
              for (const id of ids) this._recoverReaderTab(id);
            },
          }, ["tab"], "paperoutline-reader");
        }
        this.log("reader outline listener registered");
      }
    } catch (e) {
      this.log("registerReaderOutline error: " + e);
    }
  },

  _recoverReaderTab(id) {
    if (!id || this._shuttingDown) return;
    const reader = Zotero.Reader?.getByTabID?.(id);
    if (reader?.type === "pdf" && !reader._isTabClosed) this._injectReaderOutline(reader);
  },

  unregisterReaderOutline() {
    if (this._readerTabObserver != null) {
      try { Zotero.Notifier.unregisterObserver(this._readerTabObserver); } catch (e) {}
      this._readerTabObserver = null;
    }
    this._readerBindings = new WeakMap();
    try {
      if (
        this._readerOutlineListener &&
        Zotero.Reader &&
        typeof Zotero.Reader.unregisterEventListener === "function"
      ) {
        try {
          Zotero.Reader.unregisterEventListener("renderToolbar", this._readerOutlineListener);
        } catch (e) {}
      }
      this._readerOutlineListener = null;

      ((Zotero.Reader && Zotero.Reader._readers) || []).forEach((reader) => {
        if (!reader) return;
        try {
          const rw = reader._iframeWindow;
          const doc = rw && rw.document;
          if (doc) {
            const box = doc.getElementById("paper-outline-reader");
            if (box) box.remove();
            const st = doc.getElementById("paper-outline-style");
            if (st) st.remove();
            const ov = doc.getElementById("outlineView");
            if (ov) ov.style.display = "";
          }
        } catch (e) {}
        try {
          if (reader._paperOutlineObserver) {
            reader._paperOutlineObserver.disconnect();
            reader._paperOutlineObserver = null;
            reader._paperOutlineObserverDoc = null;
          }
        } catch (e) {}
        try {
          if (reader._poSidebarClickDoc && reader._poSidebarClickHandler) {
            reader._poSidebarClickDoc.removeEventListener(
              "click",
              reader._poSidebarClickHandler,
              true
            );
          }
          reader._poSidebarClickDoc = null;
          reader._poSidebarClickHandler = null;
        } catch (e) {}
        try {
          if (
            reader._poEnsureEventBus &&
            reader._poDocLoadedHandler &&
            typeof reader._poEnsureEventBus.off === "function"
          ) {
            reader._poEnsureEventBus.off("documentloaded", reader._poDocLoadedHandler);
          }
          reader._poEnsureEventBus = null;
          reader._poDocLoadedHandler = null;
        } catch (e) {}
        try {
          if (
            reader._poPageEventBus &&
            reader._poPageChangingHandler &&
            typeof reader._poPageEventBus.off === "function"
          ) {
            reader._poPageEventBus.off("pagechanging", reader._poPageChangingHandler);
          }
          reader._poPageEventBus = null;
          reader._poPageChangingHandler = null;
        } catch (e) {}
        try {
          reader._paperOutlineSwitched = false;
          reader._poCachedPageRepairStarted = false;
        } catch (e) {}
      });
    } catch (e) {
      this.log("unregisterReaderOutline error: " + e);
    }
  },

  PROVIDER_CONFIG_KEYS: ["apiUrl", "apiKey", "model"],

  _providerConfigPref(provider, key) {
    const safeProvider = String(provider || "deepseek").replace(/[^a-z0-9_-]/gi, "");
    return "extensions.paperoutline.providerConfig." + safeProvider + "." + key;
  },

  getProviderConfig(provider) {
    const requested = provider || this.pref("provider", "deepseek");
    const selected = Object.prototype.hasOwnProperty.call(this.PROVIDERS, requested)
      ? requested
      : "deepseek";
    const migrated = this.pref("providerConfigsMigrated", false) === true;
    const config = {};
    for (const key of this.PROVIDER_CONFIG_KEYS) {
      const scoped = Zotero.Prefs.get(this._providerConfigPref(selected, key), true);
      config[key] =
        scoped !== undefined && scoped !== null
          ? String(scoped)
          : migrated
            ? ""
            : String(Zotero.Prefs.get("extensions.paperoutline." + key, true) || "");
    }
    return config;
  },

  saveProviderConfig(provider, config, activate) {
    const requested = provider || "deepseek";
    const selected = Object.prototype.hasOwnProperty.call(this.PROVIDERS, requested)
      ? requested
      : "deepseek";
    config = config || {};
    for (const key of this.PROVIDER_CONFIG_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(config, key)
        ? String(config[key] || "")
        : "";
      Zotero.Prefs.set(this._providerConfigPref(selected, key), value, true);
      if (activate) {
        Zotero.Prefs.set("extensions.paperoutline." + key, value, true);
      }
    }
    if (activate) Zotero.Prefs.set("extensions.paperoutline.provider", selected, true);
  },

  _commandWindow(event, context) {
    return context?.window || context?.menuElem?.ownerGlobal || event?.target?.ownerGlobal ||
      event?.target?.ownerDocument?.defaultView || event?.view || Zotero.getMainWindow?.();
  },

  _isLibraryTab(win) {
    try {
      const tabs = win?.Zotero_Tabs;
      if (!tabs?.selectedID) return false;
      if (typeof tabs.selectedIsLibrary === "boolean") return tabs.selectedIsLibrary;
      if (typeof tabs.isLibraryTab === "function") return tabs.isLibraryTab(tabs.selectedID);
      if (tabs.selectedType) return tabs.selectedType === "library";
      return tabs.selectedID === "zotero-pane";
    } catch (e) {
      return false; // 标签页正在销毁，保留系统复制行为
    }
  },

  _selectedItems(win, context) {
    // 右键时的空选区也有效，不能再从另一个窗口取条目。
    if (context?.items != null) return Array.from(context.items);
    const pane = win ? win.ZoteroPane : Zotero.getActiveZoteroPane?.();
    if (!pane || (win?.Zotero_Tabs && !this._isLibraryTab(win))) return [];
    if (typeof pane.getLibraryView === "function") {
      const view = pane.getLibraryView(win?.Zotero_Tabs?.selectedID);
      if (!view?.loaded || !view.itemsView) return [];
      return Array.from(view.itemsView.getSelectedItems() || []);
    }
    return Array.from(pane.getSelectedItems?.() || []);
  },

  _getReaderReviveTargets(event, context) {
    let readers = [];
    try {
      readers = Array.from((Zotero.Reader && Zotero.Reader._readers) || []).filter(
        (reader) => reader && reader.type === "pdf"
      );
    } catch (e) {}

    const win = this._commandWindow(event, context);
    if (!win) return [];
    if (!win.Zotero_Tabs) {
      return readers.filter((r) => !r.tabID && r._window === win);
    }
    // 文库页保留原有的全部刷新行为。阅读器页只刷新本窗口当前 PDF。
    if (this._isLibraryTab(win)) return readers;
    const id = win.Zotero_Tabs.selectedID;
    if (!id) return [];
    const current = readers.find((r) => r.tabID === id && r._window === win)
      || Zotero.Reader?.getByTabID?.(id);
    return current?.type === "pdf" && (!current._window || current._window === win) ? [current] : [];
  },

  // 标签菜单可从后台标签调用。先让 Zotero 加载该标签，不借用恰好在前台的 PDF。
  async _revivePDFTab(event, context) {
    const win = this._commandWindow(event, context);
    const tabs = win?.Zotero_Tabs;
    const id = context?.tabID;
    const item = context?.items?.[0];
    if (!tabs || !id || !item?.isPDFAttachment?.()) return 0;
    try {
      if (tabs.selectedID !== id) tabs.select(id);
      for (let n = 0; n < 60; n++) {
        if (this._shuttingDown || win.closed || tabs.selectedID !== id) return 0;
        const reader = Zotero.Reader.getByTabID(id);
        if (reader && !reader._isTabClosed && reader.type === "pdf" &&
            (!reader._window || reader._window === win) && reader.itemID === item.id) {
          return this._reviveReaders([reader], win);
        }
        await this._sleep(100);
      }
    } catch (e) {
      this.log("revive PDF tab: " + e);
    }
    this._toast("Paper Outline · 唤起失败", "请等待 PDF 加载完成后重试", win);
    return 0;
  },

  async _reviveOneReader(reader, activateOutline) {
    if (!reader || reader.type !== "pdf" || reader._isTabClosed) return false;
    // 文件无法打开时 Zotero 的初始化承诺可能一直挂起。每个阅读器独立限时。
    const timers = this._timerHost();
    let timer;
    try {
      const ready = await Promise.race([
        this._injectReaderOutline(reader).then(() => true),
        new Promise(resolve => { timer = timers.setTimeout(() => resolve(false), 6000); }),
      ]);
      if (!ready) return false;
    } finally {
      timers.clearTimeout(timer);
    }
    if (this._shuttingDown || reader._isTabClosed) return false;
    const doc = reader._iframeWindow?.document;
    if (!doc) return false;
    // 只有用户主动唤起当前阅读器时才打开折叠的侧栏。
    const tabs = reader._window?.Zotero_Tabs;
    if (activateOutline && (!tabs || tabs.selectedID === reader.tabID)) {
      if (!doc.getElementById("sidebarContent")) {
        // 原生按钮还会更新 Zotero 保存的窗口侧栏状态，切回该标签时继续生效。
        const toggle = doc.getElementById("sidebarToggle");
        if (toggle?.click) toggle.click();
        else reader.toggleSidebar?.(true);
      }
      for (let n = 0; n < 25; n++) {
        if (this._shuttingDown || reader._isTabClosed || reader._iframeWindow?.document !== doc ||
            (tabs && tabs.selectedID !== reader.tabID)) return false;
        const button = doc.getElementById("viewOutline");
        if (button && doc.getElementById("sidebarContent")) {
          // 休眠后初始显示状态可能来自另一个主窗口。即使侧栏已经可见，
          // 也要把本窗口的阅读器状态同步为打开，避免下次切回又被关闭。
          if (tabs?.getSidebarState?.("reader")?.open === false) {
            tabs.updateSidebarState?.("reader", { open: true });
          }
          button.click();
          this._readerBindings.get(reader)?.ensure();
          return !!doc.getElementById("paper-outline-reader");
        }
        await this._sleep(80);
      }
      return false;
    }
    return true;
  },

  async reviveReaderFeatures(event, context) {
    const win = this._commandWindow(event, context);
    return this._reviveReaders(this._getReaderReviveTargets(event, context), win);
  },

  async _reviveReaders(readers, win) {
    if (!readers.length) {
      this._toast("Paper Outline · 未找到 PDF", "请先打开一篇 PDF，再使用重新唤起功能", win);
      return 0;
    }

    const results = await Promise.all(readers.map(async reader => {
      try { return await this._reviveOneReader(reader, true); }
      catch (e) { this.log("reviveReaderFeatures: " + e); return false; }
    }));
    const revived = results.filter(Boolean).length;
    if (revived) {
      this._toast(
        "Paper Outline · 已重新唤起",
        revived === 1 ? "已刷新当前 PDF 的目录栏和工具按钮" : "已刷新 " + revived + " 个 PDF 阅读器", win
      );
    } else {
      this._toast("Paper Outline · 唤起失败", "请关闭当前 PDF 标签页后重试", win);
    }
    return revived;
  },

  // 解析当前 reader 的 pdf.js PDFViewerApplication（多路径兜底：不同 Zotero 版本属性名有别）
  // zotero-gpt 用的是 reader._internalReader._lastView._iframeWindow.PDFViewerApplication
  _getReaderApp(reader) {
    if (!reader) return null;
    const ir = reader._internalReader;
    const views = [
      ir && ir._lastView,
      ir && ir._primaryView,
      reader._lastView,
      reader._primaryView,
    ];
    for (const v of views) {
      try {
        const w = v && v._iframeWindow;
        if (!w) continue;
        // ⚠️ 特权代码经 Xray 读 pdf.js 对象时，getTextContent 的文字属性会被隐藏成空。
        // 用 wrappedJSObject 拿到内容域原生对象，文字才读得出来。
        const win = w.wrappedJSObject || w;
        if (win.PDFViewerApplication) return win.PDFViewerApplication;
      } catch (e) {}
    }
    return null;
  },

  async _injectReaderOutline(reader) {
    try {
      if (!reader || reader.type !== "pdf" || reader._isTabClosed || this._shuttingDown) return;
      try { await reader._initPromise; } catch (e) {}
      const rw = reader._iframeWindow;
      if (this._shuttingDown || reader._isTabClosed || !rw || rw.closed || !rw.document) return;
      const doc = rw.document;
      if (!doc.addEventListener) return;
      const previous = this._readerBindings.get(reader);
      if (previous?.doc === doc) {
        previous.ensure();
        const bus = this._getReaderApp(reader)?.eventBus;
        if (!bus || reader._poPageEventBus === bus) return;
      }

      const att = this._getReaderAttachment(reader);
      const item = att && att.parentItem ? att.parentItem : att;
      // 直接观察外层 reader.html。侧栏可以一直关闭，不等待它或内层 PDF 引擎才挂工具栏。
      const alive = () => {
        try {
          return !this._shuttingDown && !reader._isTabClosed && !rw.closed &&
            reader._iframeWindow?.document === doc && this._readerBindings.get(reader)?.doc === doc;
        } catch (e) { return false; }
      };
      const ensureInjected = () => {
        if (!alive()) return;
        const event = { doc, reader };
        try {
          if (!doc.getElementById(this.DESPACE_BTN_ID)) this._injectDespaceButton(event);
          if (!doc.getElementById(this.READER_INFO_ID)) this._injectReaderInfoPanel(event);
          if (!doc.getElementById(this.ANNOT_BTN_ID) && doc.getElementById("annotations")) {
            this._injectAnnotCleanButton(event);
          }
          const host = doc.getElementById("sidebarContent");
          if (!host) return;
          const box = host.querySelector("#paper-outline-reader");
          if (!box?.firstChild) {
            this._renderReaderOutline(doc, host, item, reader);
          } else {
            this._updateReaderPanelVisibility(doc);
          }
        } catch (e) {
          this.log("ensure reader UI: " + e);
        }
      };
      this._readerBindings.set(reader, { doc, ensure: ensureInjected, attachmentID: att?.id });
      ensureInjected();
      // 旧版本可能已把前置“目录/目次”页缓存成所有章节的跳转页。
      // 打开阅读器时做一次无 AI、无费用的本地页码修复，避免用户必须重新生成。
      try {
        if (item && this._cachedOutline(item, att) && !reader._poCachedPageRepairStarted) {
          reader._poCachedPageRepairStarted = true;
          this._repairCachedOutlinePages(item, reader).catch((e) =>
            this.log("repairCachedOutlinePages: " + e)
          );
        }
      } catch (e2) {}

      const scheduleEnsure = (delay) => {
        try {
          rw.setTimeout(() => ensureInjected(), delay || 0);
        } catch (e) {}
      };

      // 用文档级事件委托监听侧栏开关和三个标签。按钮本身也会被 Zotero 重建，
      // 事件委托无需在每个新按钮上重复绑定。
      try {
        if (reader._poSidebarClickDoc && reader._poSidebarClickHandler) {
          try {
            reader._poSidebarClickDoc.removeEventListener(
              "click",
              reader._poSidebarClickHandler,
              true
            );
          } catch (e) {}
        }
        const sidebarClickHandler = (event) => {
          if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
          let target = event && event.target;
          while (target && target !== doc) {
            const id = target.id || (target.getAttribute && target.getAttribute("id"));
            if (["viewThumbnail", "viewOutline", "viewAnnotations", "sidebarToggle"].includes(id)) {
              // React 的收起/展开与标签切换可能分两轮提交，分阶段补挂并更新显隐。
              scheduleEnsure(40);
              scheduleEnsure(160);
              scheduleEnsure(360);
              break;
            }
            target = target.parentNode;
          }
        };
        doc.addEventListener("click", sidebarClickHandler, true);
        reader._poSidebarClickDoc = doc;
        reader._poSidebarClickHandler = sidebarClickHandler;
      } catch (e2) {}

      // 侧栏、工具栏、注释列表会各自重建。合并连续变化，避免滚动、翻页时反复创建按钮。
      try {
        if (rw.MutationObserver && doc.documentElement) {
          reader._paperOutlineObserver?.disconnect();
          let pending = false;
          const mo = new rw.MutationObserver((records) => {
            if (pending || !alive()) return;
            const changed = records.some((m) => m.type === "childList" || m.target.id === "viewOutline");
            if (!changed) return;
            pending = true;
            rw.setTimeout(() => {
              pending = false;
              ensureInjected();
            }, 50);
          });
          mo.observe(doc.documentElement, {
            childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected"],
          });
          reader._paperOutlineObserver = mo;
          reader._paperOutlineObserverDoc = doc;
        }
      } catch (e) { this.log("reader observer: " + e); }

      // pdf.js 可能晚于阅读器界面就绪，只让跳页监听等待它。
      try {
        const view = reader._internalReader?._lastView || reader._lastView;
        if (view?.initializedPromise) await view.initializedPromise;
        const app = this._getReaderApp(reader);
        if (app?.initializedPromise) await app.initializedPromise;
      } catch (e) {}
      if (!alive()) return;

      // PDF 加载完再补一道保险（走 pdf.js eventBus）
      try {
        const app1 = this._getReaderApp(reader);
        const eb = app1 && app1.eventBus;
        if (eb && reader._poEnsureEventBus !== eb) {
          if (reader._poEnsureEventBus && reader._poDocLoadedHandler && typeof reader._poEnsureEventBus.off === "function") {
            try { reader._poEnsureEventBus.off("documentloaded", reader._poDocLoadedHandler); } catch (e) {}
          }
          const docLoadedHandler = () => {
            if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
            rw.setTimeout(ensureInjected, 80);
          };
          reader._poEnsureEventBus = eb;
          reader._poDocLoadedHandler = docLoadedHandler;
          eb.on("documentloaded", docLoadedHandler);
        }
      } catch (e2) {}

      // 翻页时高亮目录里对应章节（页码跟随，像真正的大纲导航）
      try {
        const app2 = this._getReaderApp(reader);
        const eb2 = app2 && app2.eventBus;
        if (eb2 && reader._poPageEventBus !== eb2) {
          if (reader._poPageEventBus && reader._poPageChangingHandler && typeof reader._poPageEventBus.off === "function") {
            try { reader._poPageEventBus.off("pagechanging", reader._poPageChangingHandler); } catch (e) {}
          }
          const pageChangingHandler = (e) => {
            if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
            const pn =
              (e && (e.pageNumber || e.pageLabel)) ||
              (app2.pdfViewer && app2.pdfViewer.currentPageNumber) ||
              1;
            rw.setTimeout(() => {
              if (alive()) this._highlightReaderOutline(doc, parseInt(pn, 10) || 1);
            }, 30);
          };
          reader._poPageEventBus = eb2;
          reader._poPageChangingHandler = pageChangingHandler;
          eb2.on("pagechanging", pageChangingHandler);
        }
      } catch (e2) {}

      // 若该篇已有缓存目录，自动切到「大纲」标签直接显示（每个 reader 只切一次，
      // 走 reader 自身的标签点击最可靠，不打断用户后续手动切换）。
      try {
        if (item && this._cachedOutline(item, att) && !reader._paperOutlineSwitched) {
          reader._paperOutlineSwitched = true;
          rw.setTimeout(() => {
            try {
              if (!alive()) return;
              const vb = doc.getElementById("viewOutline");
              if (vb) vb.click();
            } catch (e4) {}
          }, 400);
        }
      } catch (e2) {}
    } catch (e) {
      this.log("_injectReaderOutline error: " + e);
    }
  },

  _outlineToMarkdown(outline, title) {
    const lines = [];
    if (title) lines.push("# " + String(title).trim(), "");
    for (const s of outline || []) {
      const lv = Math.max(1, Math.min(6, parseInt(s && s.level, 10) || 1));
      const indent = "  ".repeat(lv - 1);
      const heading = String((s && s.title) || "").trim();
      if (!heading) continue;
      const pg = parseInt(s && s.page, 10);
      const pageTag = pg > 0 ? " (p." + pg + ")" : "";
      const summary = String((s && s.summary) || "").trim();
      lines.push(indent + "- **" + heading + "**" + pageTag + (summary ? "：" + summary : ""));
    }
    return lines.join("\n");
  },

  _renderReaderOutline(doc, host, item, reader) {
    const HTML = this.HTML_NS;
    const mk = (tag, css, text, cls) => {
      const e = typeof doc.createElementNS === "function"
        ? doc.createElementNS(HTML, tag)
        : doc.createElement(tag);
      if (css) e.setAttribute("style", css);
      if (cls) e.setAttribute("class", cls);
      if (text != null) e.textContent = text;
      return e;
    };
    this._injectReaderStyle(doc);
    let box = host.querySelector("#paper-outline-reader");
    if (!box) {
      box = mk("div", "");
      box.id = "paper-outline-reader";
      host.appendChild(box);
    }
    box.setAttribute(
      "style",
      "position:relative;z-index:10;width:100%;flex-direction:column;overflow-y:auto;" +
        "padding:8px 10px;box-sizing:border-box;background:var(--material-sidepane,Field);"
    );
    box.textContent = "";

    // React 收起再展开侧栏会替换整个容器。重建时继续显示同一请求的进度。
    const pending = this._readerJobs.get(reader);
    if (pending) {
      this._showReaderLoading(doc, box, pending.text);
      return;
    }

    const maxLevel = parseInt(this.pref("maxLevel", 0), 10) || 0;
    let outline = item ? this._cachedOutline(item, this._getReaderAttachment(reader)) : null;
    if (outline && maxLevel > 0) {
      outline = outline.filter((s) => (parseInt(s.level, 10) || 1) <= maxLevel);
    }

    // 空状态：生成目录 + 就地测试连接
    if (!outline || !outline.length) {
      const actions = mk("div", null, null, "po-empty-actions");
      const btn = mk("button", null, "📑 生成目录", "po-btn");
      btn.addEventListener("click", () => PaperOutline._doGenerate(doc, host, item, reader, false));
      const testBtn = mk("button", null, "🔌 测试连接", "po-btn po-test-btn");
      const status = mk(
        "div",
        null,
        !this._hasRequiredAIKey()
          ? "尚未填写 API Key，可先测试连接查看具体提示。"
          : "生成前可先测试当前 AI 连接。",
        "po-connection-status po-status-idle"
      );
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      testBtn.addEventListener("click", () => PaperOutline._testReaderConnection(testBtn, status));
      actions.appendChild(btn);
      actions.appendChild(testBtn);
      box.appendChild(actions);
      box.appendChild(status);
      this._updateReaderPanelVisibility(doc);
      return;
    }

    // 工具条：展开/收起、逐节摘要开关、复制 Markdown 大纲、重新生成
    const bar = mk("div", null, null, "po-toolbar");
    const tToggle = mk("span", null, "⇕ 展开/收起", "po-tbtn");
    tToggle.addEventListener("click", () => PaperOutline._toggleAllReader(box));
    bar.appendChild(tToggle);

    const hasSummaries = outline.some((s) => s && s.summary && String(s.summary).trim());
    if (hasSummaries) {
      const tSum = mk("span", null, "📝 摘要", "po-tbtn");
      if (box.classList && box.classList.contains("po-show-summaries")) {
        tSum.classList.add("po-tbtn-active");
      }
      tSum.setAttribute("title", "展开或收起每节核心摘要");
      tSum.addEventListener("click", () => {
        const shown = box.classList.toggle("po-show-summaries");
        tSum.classList.toggle("po-tbtn-active", shown);
      });
      bar.appendChild(tSum);
    }

    const tCopy = mk("span", null, "📋 复制大纲", "po-tbtn");
    tCopy.setAttribute("title", "复制 Markdown 格式大纲到剪贴板");
    tCopy.addEventListener("click", () => {
      try {
        const title = item && typeof item.getField === "function" ? item.getField("title") : "";
        const md = PaperOutline._outlineToMarkdown(outline, title);
        const UI = Zotero.Utilities && Zotero.Utilities.Internal;
        if (!UI || typeof UI.copyTextToClipboard !== "function") {
          throw new Error("剪贴板接口不可用");
        }
        UI.copyTextToClipboard(md);
        const orig = tCopy.textContent;
        tCopy.textContent = "✓ 已复制";
        const rw = reader && reader._iframeWindow;
        if (rw && rw.setTimeout) rw.setTimeout(() => { tCopy.textContent = orig; }, 1500);
        PaperOutline._toast("Paper Outline · 已复制大纲", "已复制 Markdown 大纲（共 " + outline.length + " 节）", reader?._window);
      } catch (e) {
        PaperOutline._toast("Paper Outline · 复制失败", String(e), reader?._window);
      }
    });
    bar.appendChild(tCopy);

    const tRe = mk("span", null, "↻ 重新生成", "po-tbtn");
    tRe.addEventListener("click", () => PaperOutline._doGenerate(doc, host, item, reader, true));
    bar.appendChild(tRe);
    box.appendChild(bar);

    // 目录树（可折叠 + 可选逐节摘要）
    const lvOf = (s) => Math.max(1, Math.min(6, parseInt(s.level, 10) || 1));
    for (let i = 0; i < outline.length; i++) {
      const s = outline[i];
      const lv = lvOf(s);
      const pg = parseInt(s.page, 10);
      const row = mk("div", `margin-left:${(lv - 1) * 12}px`, null, "po-item po-lv" + lv);
      row.setAttribute("data-idx", String(i));
      row.setAttribute("data-level", String(lv));
      if (pg > 0) row.setAttribute("data-page", String(pg));
      const head = mk("div", null, null, "po-item-head");
      const hasChild = i + 1 < outline.length && lvOf(outline[i + 1]) > lv;
      const tg = mk("span", null, hasChild ? "▾" : "", "po-toggle" + (hasChild ? "" : " po-leaf"));
      if (hasChild) {
        tg.addEventListener("click", (ev) => {
          ev.stopPropagation();
          PaperOutline._toggleCollapse(box, i);
        });
      }
      head.appendChild(tg);
      head.appendChild(mk("span", null, s.title || "", "po-text"));
      row.appendChild(head);
      if (s.summary && String(s.summary).trim()) {
        row.appendChild(mk("div", null, String(s.summary).trim(), "po-summary"));
      }
      if (s.summary || pg) {
        row.setAttribute("title", (s.summary || "") + (pg ? (s.summary ? "\n" : "") + "→ 第 " + pg + " 页" : ""));
      }
      row.addEventListener("click", () => {
        PaperOutline._setActiveRow(doc, row); // 点谁高亮谁（修同页多小标题时高亮跑到下一个）
        PaperOutline._readerJump(reader, s);
      });
      box.appendChild(row);
    }

    this._updateReaderPanelVisibility(doc);
    // 渲染后按当前页高亮一次
    try {
      const app = this._getReaderApp(reader);
      const cur = (app && (app.page || (app.pdfViewer && app.pdfViewer.currentPageNumber))) || 1;
      this._highlightReaderOutline(doc, cur);
    } catch (e) {}
  },

  _readerJobs: new WeakMap(),

  // 拖到新窗口会更换 tabID，但保留 reader。只访问这个阅读器当前的外层文档。
  _readerSidebar(reader, itemID) {
    try {
      if (this._shuttingDown || reader._isTabClosed || reader.itemID !== itemID) return null;
      const rw = reader._iframeWindow;
      if (!rw || rw.closed) return null;
      const doc = rw.document;
      const host = doc?.getElementById("sidebarContent");
      if (host && host.isConnected !== false) return { doc, host };
    } catch (e) { /* 阅读器关闭时，访问已销毁的窗口也可能抛错。 */ }
    return null;
  },

  // 生成（带转圈动画 + 友好报错）：空态按钮与「重新生成」共用
  async _doGenerate(doc, host, item, reader, force) {
    const box = host.querySelector("#paper-outline-reader");
    if (!box) return;
    const itemID = reader.itemID;
    const job = { text: force ? "正在重新生成…" : "正在读取与分析…" };
    this._readerJobs.set(reader, job);
    this._showReaderLoading(doc, box, job.text);
    const progress = (text) => {
      if (this._readerJobs.get(reader) !== job) return;
      job.text = text;
      const label = this._readerSidebar(reader, itemID)?.host.querySelector("#paper-outline-reader .po-spin-txt");
      if (label) label.textContent = text;
    };
    let error;
    try {
      if (!item) throw new Error("无法定位文献条目");
      await this._runOutlineJob(item, this._getReaderAttachment(reader),
        () => this._generateReaderOutline(item, reader, progress, force));
    } catch (e) {
      error = e;
    }
    if (this._readerJobs.get(reader) !== job) return;
    this._readerJobs.delete(reader);
    const current = this._readerSidebar(reader, itemID);
    if (!current) return;
    if (!error || !current.host.querySelector("#paper-outline-reader")) {
      this._renderReaderOutline(current.doc, current.host, item, reader);
    }
    if (error) {
      const panel = current.host.querySelector("#paper-outline-reader");
      if (panel) this._showReaderError(current.doc, current.host, panel, item, reader, error);
    }
  },

  async _testReaderConnection(button, status) {
    if (!button || !status || button.disabled) return;
    button.disabled = true;
    button.textContent = "正在测试…";
    status.className = "po-connection-status po-status-testing";
    status.textContent = "正在连接服务商并验证模型，请稍候…";
    try {
      const result = await this.testConnection();
      status.className = "po-connection-status po-status-success";
      status.textContent =
        "连接成功 · " + result.label + " · " + result.model + " · " + result.elapsed + " ms";
    } catch (e) {
      const message = String((e && e.message) || e || "未知错误")
        .replace(/^Error:\s*/i, "")
        .trim();
      status.className = "po-connection-status po-status-error";
      status.textContent = "连接失败：" + message;
    } finally {
      button.disabled = false;
      button.textContent = "🔌 测试连接";
    }
  },

  _showReaderLoading(doc, box, text) {
    const HTML = this.HTML_NS;
    box.textContent = "";
    const wrap = doc.createElementNS(HTML, "div");
    wrap.setAttribute("class", "po-spin-wrap");
    const sp = doc.createElementNS(HTML, "div");
    sp.setAttribute("class", "po-spin");
    const tx = doc.createElementNS(HTML, "div");
    tx.setAttribute("class", "po-spin-txt");
    tx.textContent = text || "生成中…";
    wrap.appendChild(sp);
    wrap.appendChild(tx);
    box.appendChild(wrap);
    this._updateReaderPanelVisibility(doc);
    return tx;
  },

  _showReaderError(doc, host, box, item, reader, e) {
    const HTML = this.HTML_NS;
    box.textContent = "";
    const msg = doc.createElementNS(HTML, "div");
    msg.setAttribute("class", "po-error-msg");
    msg.textContent = "⚠ " + (e && e.message ? e.message : String(e));
    box.appendChild(msg);
    const retry = doc.createElementNS(HTML, "button");
    retry.setAttribute("class", "po-btn");
    retry.textContent = "重试";
    retry.addEventListener("click", () => PaperOutline._doGenerate(doc, host, item, reader, false));
    box.appendChild(retry);
    this._updateReaderPanelVisibility(doc);
  },

  // 折叠/展开某父节点下的子项
  _toggleCollapse(box, idx) {
    const rows = Array.from(box.querySelectorAll(".po-item"));
    const base = rows[idx];
    if (!base) return;
    const baseLv = parseInt(base.getAttribute("data-level"), 10) || 1;
    const next = base.getAttribute("data-collapsed") !== "1";
    base.setAttribute("data-collapsed", next ? "1" : "0");
    const bt = base.querySelector(".po-toggle");
    if (bt) bt.textContent = next ? "▸" : "▾";
    for (let j = idx + 1; j < rows.length; j++) {
      const lv = parseInt(rows[j].getAttribute("data-level"), 10) || 1;
      if (lv <= baseLv) break;
      rows[j].style.display = next ? "none" : "";
      if (!next) {
        rows[j].setAttribute("data-collapsed", "0");
        const t = rows[j].querySelector(".po-toggle");
        if (t && !t.classList.contains("po-leaf")) t.textContent = "▾";
      }
    }
  },

  _expandAllReader(box) {
    Array.from(box.querySelectorAll(".po-item")).forEach((r) => {
      r.style.display = "";
      r.setAttribute("data-collapsed", "0");
      const t = r.querySelector(".po-toggle");
      if (t && !t.classList.contains("po-leaf")) t.textContent = "▾";
    });
  },

  _collapseAllReader(box) {
    Array.from(box.querySelectorAll(".po-item")).forEach((r) => {
      const lv = parseInt(r.getAttribute("data-level"), 10) || 1;
      if (lv > 1) r.style.display = "none";
      const t = r.querySelector(".po-toggle");
      if (t && !t.classList.contains("po-leaf")) {
        r.setAttribute("data-collapsed", "1");
        t.textContent = "▸";
      }
    });
  },

  // 一键切换：当前展开则全收起，反之全展开
  _toggleAllReader(box) {
    const collapsed = box.getAttribute("data-allcollapsed") === "1";
    if (collapsed) {
      this._expandAllReader(box);
      box.setAttribute("data-allcollapsed", "0");
    } else {
      this._collapseAllReader(box);
      box.setAttribute("data-allcollapsed", "1");
    }
  },

  // 直接高亮指定行（点击时用：点谁亮谁）
  _setActiveRow(doc, row) {
    try {
      const box = doc.getElementById("paper-outline-reader");
      if (!box || !row) return;
      Array.from(box.querySelectorAll(".po-item")).forEach((r) => r.classList.remove("po-active"));
      row.classList.add("po-active");
    } catch (e) {}
  },

  // 按当前页高亮对应章节并滚动到可见
  _highlightReaderOutline(doc, pageNum) {
    try {
      const box = doc.getElementById("paper-outline-reader");
      if (!box) return;
      const rows = Array.from(box.querySelectorAll(".po-item"));
      // 若已高亮的章节就在当前页，保持不动 —— 同一页有多个小标题时，避免翻页事件把高亮顶到该页最后一个
      const active = box.querySelector(".po-item.po-active");
      if (active) {
        const ap = parseInt(active.getAttribute("data-page"), 10);
        if (ap > 0 && ap === pageNum) {
          if (active.style.display !== "none") { try { active.scrollIntoView({ block: "nearest" }); } catch (e) {} }
          return;
        }
      }
      let best = null;
      for (const r of rows) {
        const p = parseInt(r.getAttribute("data-page"), 10);
        if (p > 0 && p <= pageNum) best = r;
      }
      rows.forEach((r) => r.classList.remove("po-active"));
      if (best) {
        best.classList.add("po-active");
        if (best.style.display !== "none") {
          try { best.scrollIntoView({ block: "nearest" }); } catch (e) {}
        }
      }
    } catch (e) {}
  },

  // 注入面板样式（每个 reader 文档一次）：层级字体 + 悬停 + 当前高亮 + 折叠箭头 + 摘要开关 + 转圈，跟随主题色
  _injectReaderStyle(doc) {
    try {
      if (doc.getElementById("paper-outline-style")) return;
      const st = doc.createElementNS(this.HTML_NS, "style");
      st.id = "paper-outline-style";
      st.textContent = [
        '#paper-outline-reader{font-family:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;font-size:13px;line-height:1.65;color:var(--fill-primary,#1a1a1a);}',
        '#paper-outline-reader .po-empty-actions{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px;width:100%;}',
        '#paper-outline-reader .po-empty-actions .po-btn{width:100%;margin-top:4px;}',
        '#paper-outline-reader .po-connection-status{margin-top:9px;padding:8px 9px;border:1px solid transparent;border-radius:6px;font-size:11.5px;line-height:1.5;overflow-wrap:anywhere;}',
        '#paper-outline-reader .po-status-idle{background:var(--fill-quinary,rgba(0,0,0,.045));color:var(--fill-secondary,#777);}',
        '#paper-outline-reader .po-status-testing{background:rgba(154,103,0,.10);color:#9a6700;}',
        '#paper-outline-reader .po-status-success{background:rgba(32,131,60,.11);color:#20833c;}',
        '#paper-outline-reader .po-status-error{background:rgba(198,61,61,.10);color:#b72f2f;}',
        '#paper-outline-reader .po-error-msg{color:#b72f2f;font-size:12px;margin:6px 2px;line-height:1.6;}',
        '#paper-outline-reader .po-toolbar{display:flex;flex-wrap:wrap;gap:6px;margin:2px 2px 12px;}',
        '#paper-outline-reader .po-tbtn{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;padding:3px 10px;border-radius:14px;border:1px solid var(--fill-quarternary,#d4d4d4);background:var(--fill-quinary,rgba(0,0,0,.035));color:var(--fill-secondary,#555);cursor:pointer;user-select:none;transition:background .12s,color .12s,border-color .12s;}',
        '#paper-outline-reader .po-tbtn:hover,#paper-outline-reader .po-tbtn.po-tbtn-active{background:var(--accent-blue,#2e7dd1);border-color:var(--accent-blue,#2e7dd1);color:#fff;}',
        '#paper-outline-reader .po-tbtn:active{transform:translateY(1px);}',
        '#paper-outline-reader .po-item{display:flex;flex-direction:column;padding:3px 6px;border-radius:6px;cursor:pointer;}',
        '#paper-outline-reader .po-item:hover{background:var(--fill-quinary,rgba(43,125,209,.12));}',
        '#paper-outline-reader .po-item-head{display:flex;align-items:baseline;gap:4px;}',
        '#paper-outline-reader .po-toggle{flex:none;width:14px;text-align:center;font-size:10px;color:var(--fill-secondary,#999);cursor:pointer;}',
        '#paper-outline-reader .po-toggle.po-leaf{cursor:default;color:transparent;}',
        '#paper-outline-reader .po-text{flex:1 1 auto;overflow-wrap:anywhere;word-break:break-word;}',
        '#paper-outline-reader .po-summary{margin:2px 0 2px 18px;font-size:11.5px;font-weight:400;line-height:1.5;color:var(--fill-secondary,#666);overflow-wrap:anywhere;}',
        '#paper-outline-reader:not(.po-show-summaries) .po-summary{display:none;}',
        '#paper-outline-reader .po-active{background:var(--color-accent,#2e7dd1);}',
        '#paper-outline-reader .po-active .po-text{color:#fff;}',
        '#paper-outline-reader .po-active .po-summary{color:rgba(255,255,255,.88);}',
        '#paper-outline-reader .po-lv1{font-weight:600;font-size:13.5px;margin-top:6px;}',
        '#paper-outline-reader .po-lv2{font-weight:500;}',
        '#paper-outline-reader .po-lv3,#paper-outline-reader .po-lv4,#paper-outline-reader .po-lv5,#paper-outline-reader .po-lv6{font-weight:400;color:var(--fill-secondary,#666);font-size:12.5px;}',
        '#paper-outline-reader .po-btn{margin-top:4px;padding:5px 12px;cursor:pointer;border-radius:6px;border:1px solid var(--fill-quarternary,#c9c9c9);background:transparent;color:inherit;font-size:12.5px;}',
        '#paper-outline-reader .po-btn:hover{background:var(--fill-quinary,rgba(43,125,209,.12));}',
        '#paper-outline-reader .po-spin-wrap{display:flex;flex-direction:column;align-items:center;gap:10px;padding:26px 0;color:var(--fill-secondary,#777);font-size:12px;}',
        '#paper-outline-reader .po-spin{width:24px;height:24px;border:3px solid var(--fill-quinary,#ddd);border-top-color:var(--accent-blue,#2e7dd1);border-radius:50%;animation:po-rot .8s linear infinite;}',
        '@media (prefers-color-scheme:dark){#paper-outline-reader .po-status-testing{color:#f0c15a;}#paper-outline-reader .po-status-success{color:#70d68a;}#paper-outline-reader .po-status-error,#paper-outline-reader .po-error-msg{color:#ff9292;}}',
        '@keyframes po-rot{to{transform:rotate(360deg);}}',
      ].join("\n");
      (doc.head || doc.documentElement).appendChild(st);
    } catch (e) {}
  },

  // 仅当「大纲」标签激活时显示本面板（reader.html 的激活类是 .active；多兼容几种写法以防版本差异）
  _updateReaderPanelVisibility(doc) {
    try {
      const box = doc.getElementById("paper-outline-reader");
      if (!box) return;
      const vb = doc.getElementById("viewOutline");
      const active = !!(
        vb &&
        (vb.classList.contains("active") ||
          vb.classList.contains("selected") ||
          vb.classList.contains("toggled") ||
          vb.getAttribute("aria-selected") === "true")
      );
      const want = active ? "flex" : "none";
      if (box.style.display !== want) box.style.display = want;
      // 大纲标签激活时隐藏原生 outlineView（我们用自己的面板替代），避免它盖住/抢点击
      const ov = doc.getElementById("outlineView");
      if (ov) ov.style.display = active ? "none" : "";
    } catch (e) {}
  },

  // 点击目录项跳转：①书签 dest 精确定位 ②Zotero reader 官方 navigate（兼容 Zotero 7–10）③pdf.js 翻页 ④文本查找
  async _readerJump(reader, s) {
    try {
      const pg = parseInt(s.page, 10);
      const app = this._getReaderApp(reader); // 已是 wrappedJSObject 原生对象
      this.log("jump page=" + pg + " app=" + !!app + " title=" + (s.title || "").slice(0, 20));

      // ① PDF 自带书签的精确目标（含页内 y 坐标）
      if (app && s.dest && app.pdfLinkService && app.pdfLinkService.goToDestination) {
        try { app.pdfLinkService.goToDestination(s.dest); return; } catch (e) {}
      }
      // ② Zotero reader 官方导航优先（0 基 pageIndex，避免依赖内部属性）
      if (pg && pg > 0 && reader && typeof reader.navigate === "function") {
        try { await reader.navigate({ pageIndex: pg - 1 }); this.log("jumped via reader.navigate"); return; } catch (e) { this.log("reader.navigate: " + e); }
      }
      // ③ 原生 pdf.js 翻页兜底（currentPageNumber 为 1 基；app 已脱 Xray，可写）
      if (app && pg && pg > 0) {
        try { app.pdfViewer.currentPageNumber = pg; this.log("jumped via currentPageNumber"); return; } catch (e) { this.log("currentPageNumber: " + e); }
        try { app.page = pg; this.log("jumped via app.page"); return; } catch (e) {}
        try { app.pdfViewer.scrollPageIntoView({ pageNumber: pg }); this.log("jumped via scrollPageIntoView"); return; } catch (e) {}
      }
      // ④ 末路：按原文标题文本查找（优先 rawTitle，仅文字层可读时有效）
      const query = String(s.rawTitle || s.title || "").slice(0, 40);
      if (app && app.eventBus && query) {
        app.eventBus.dispatch("find", {
          source: null, type: "", query,
          caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: false,
        });
      }
    } catch (e) {
      this.log("_readerJump: " + e);
    }
  },

  // 从当前选中条目解析常规文献条目（支持直接右键子 PDF 附件或标注回溯父条目）
  _selectedRegularItems(raw) {
    const out = [];
    const seen = new Set();
    for (const it of raw || []) {
      if (!it) continue;
      let target = null;
      if (it.isRegularItem && it.isRegularItem()) {
        target = it;
      } else if (
        (it.isAttachment && it.isAttachment()) ||
        (it.isAnnotation && it.isAnnotation())
      ) {
        let p = it.parentItem || (it.parentItemID && Zotero.Items && Zotero.Items.get(it.parentItemID));
        if (p && p.isAttachment && p.isAttachment()) {
          p = p.parentItem || (p.parentItemID && Zotero.Items && Zotero.Items.get(p.parentItemID));
        }
        if (p && p.isRegularItem && p.isRegularItem()) target = p;
      }
      if (target && !seen.has(target.id)) {
        seen.add(target.id);
        out.push(target);
      }
    }
    return out;
  },

  // ── 入口：处理当前选中条目 ──────────────────────────────
  async runOnSelected(event, context) {
    const win = this._commandWindow(event, context);
    const items = this._selectedRegularItems(this._selectedItems(win, context));
    if (!items.length) {
      if (win) win.alert("请先选中至少一篇文献条目。");
      return;
    }

    // 检查 API Key（本地 Ollama / 自定义 不强制）
    if (!this._hasRequiredAIKey()) {
      if (win) win.alert("尚未填写 API Key。请到 设置 → Paper Outline 里填写。");
      return;
    }

    const pw = new Zotero.ProgressWindow({ window: win, closeOnClick: false });
    pw.changeHeadline("Paper Outline");
    pw.show();

    let ok = 0;
    for (const item of items) {
      if (this._shuttingDown) return;
      const line = new pw.ItemProgress(
        item.getImageSrc?.() || "",
        (item.getField("title") || "(无标题)").slice(0, 40) + " …"
      );
      try {
        await this.summarize(item, line, win);
        line.setProgress(100);
        ok++;
      } catch (e) {
        this.log("summarize error: " + e);
        line.setError();
        line.setText("失败：" + String(e).slice(0, 80));
      }
    }
    pw.addDescription(`完成 ${ok}/${items.length}`);
    pw.startCloseTimer(4000);
  },

  // ── 单篇处理（菜单入口：生成 + 存笔记）────────────────────
  async summarize(item, line, win) {
    line?.setText("取 PDF 全文…");
    const outline = await this.generateOutline(item, (t) => line?.setText(t), { win });
    if (this._shuttingDown) return;
    const title = item.getField("title") || "未命名文献";
    if (this.pref("saveAsNote", false)) {
      line?.setText("写入笔记…");
      const html = this._renderNote(title, outline);
      const note = new Zotero.Item("note");
      note.libraryID = item.libraryID;
      note.parentID = item.id; // 挂成该条目的子笔记
      note.setNote(html);
      await note.saveTx();
    }
    return outline;
  },

  // 同一 PDF 可同时从多个窗口、菜单和自动队列发起。只有最新任务能提交完整目录。
  _outlineJobs: new Map(),

  async _runOutlineJob(item, att, generate) {
    const key = this._itemCacheKey(att || item);
    const job = Symbol();
    this._outlineJobs.set(key, job);
    try {
      const outline = await generate();
      if (!this._shuttingDown && this._outlineJobs.get(key) === job && outline?.length) {
        this._setCache(key, outline);
        // 请求期间原标签可能已经休眠并重开。只同步同一附件的阅读器。
        for (const reader of Zotero.Reader?._readers || []) {
          const binding = this._readerBindings.get(reader);
          if (!att?.id || binding?.attachmentID !== att.id || this._readerJobs.has(reader)) continue;
          const current = this._readerSidebar(reader, reader.itemID);
          if (current && current.doc === binding.doc) {
            try { this._renderReaderOutline(current.doc, current.host, item, reader); }
            catch (e) { this.log("refresh cached outline: " + e); }
          }
        }
      }
      return outline;
    } finally {
      if (this._outlineJobs.get(key) === job) this._outlineJobs.delete(key);
    }
  },

  async generateOutline(item, onText, opts = {}) {
    if (!opts.att && !opts.fullText && !opts.pagedText) {
      opts.att = await this._resolveAttachment(item, opts.win);
      if (!opts.att) throw new Error("没有可用的 PDF 附件");
    }
    return this._runOutlineJob(item, opts.att, () => this._computeOutline(item, onText, opts));
  },

  // ── 核心：取全文 → 长上下文单次/超长分块并发调 AI → 合并目录（菜单/面板共用）──
  async _computeOutline(item, onText, opts) {
    // opts.pagedText：带「===== 第 N 页 =====」标记的全文（阅读器面板传入，用于让 AI 标页码）
    // opts.att：指定 PDF 附件（阅读器面板传入当前打开的那个，避免多 PDF 时取错）
    let fullText = opts.pagedText || opts.fullText || "";
    if (!fullText) {
      const att = opts.att || (await this._resolveAttachment(item, opts.reader?._window || opts.win));
      if (!att || !att.isPDFAttachment()) {
        throw new Error("没有可用的 PDF 附件");
      }
      const bundle = await this._getTextBundleForItem(att, {
        allowOCR: opts.allowOCR,
        context: opts.context || "manual",
        win: opts.win, reader: opts.reader,
        onText,
      });
      if (bundle.pages && bundle.pages.length) {
        opts.resolvedPages = bundle.pages;
        opts.pagedText = bundle.pages
          .map((text, index) => "\n\n===== 第 " + (index + 1) + " 页 =====\n" + text)
          .join("");
        fullText = opts.pagedText;
      } else {
        fullText = bundle.text || "";
      }
    }
    if (!fullText.trim()) {
      throw new Error("没有识别出可用的论文文字。");
    }

    if (this.pref("trimReferences", true) !== false) {
      fullText = this._stripReferencesForAI(fullText);
    }

    // 系统提示：带页码标记时追加“标出每节起始页”的要求；并按设置控制识别层级深度
    let sys = this._resolveOutlinePrompt();
    if (opts.pagedText) sys += "\n\n" + this.PAGE_INSTRUCTION;
    const maxLevel = parseInt(this.pref("maxLevel", 0), 10) || 0;
    sys +=
      maxLevel > 0
        ? "\n\n只需识别到第 " + maxLevel + " 级标题（level 不超过 " + maxLevel + "）。"
        : "\n\n请尽量识别完整的层级结构，包含 (一)(二)(三)、1. 2.、(1)(2) 等各级小标题。";

    // 先完成一次模型发现，避免并发分块多次请求 /models
    const config = opts.config || (await this._prepareAI());

    // 长上下文免切块：模型可用上下文足以覆盖全文且 <= 240,000 字时单次出目录，消除分块割裂
    let chunks;
    const ctxTokens = this._contextWindowTokens(config);
    let singleShotLimit = 0;
    if (ctxTokens > 0) {
      try {
        singleShotLimit = this._summaryInputLimit(config, sys, "论文全文：\n\n");
      } catch (e) {}
    }
    if (singleShotLimit > fullText.length && fullText.length <= 240000) {
      chunks = [fullText];
    } else {
      const maxChars = parseInt(this.pref("maxCharsPerChunk", 40000), 10) || 40000;
      chunks = this._splitText(fullText, maxChars);
    }
    const concurrency = parseInt(this.pref("concurrency", 5), 10) || 5;

    if (onText) {
      onText(
        chunks.length === 1
          ? "AI 分析全文目录中…"
          : `AI 分析中（${chunks.length} 块 / 并发 ${concurrency}）…`
      );
    }

    const partResults = await this._pool(chunks, concurrency, async (chunk, idx) => {
      const userMsg =
        chunks.length > 1
          ? `这是论文的第 ${idx + 1}/${chunks.length} 部分，请只就这部分输出目录条目：\n\n${chunk}`
          : `论文全文：\n\n${chunk}`;
      const raw = await this.callAI(sys, userMsg, { task: "outline", config });
      return this._parseOutline(raw);
    });

    const outline = [];
    for (const part of partResults) {
      if (Array.isArray(part)) outline.push(...part);
    }
    if (!outline.length) throw new Error("AI 未返回有效目录");

    if (opts.reader || opts.context === "auto") {
      try {
        await this._fillPages(item, opts.reader || null, outline, opts.pages || opts.resolvedPages, opts.att);
      } catch (e) {
        this.log("fillPages: " + e);
      }
    }
    return outline;
  },

  // 该文献下的所有 PDF 附件
  _pdfAttachments(item) {
    try {
      const ids = item.getAttachments ? item.getAttachments() : [];
      const out = [];
      for (const id of ids) {
        const a = Zotero.Items.get(id);
        if (a && a.isPDFAttachment && a.isPDFAttachment()) out.push(a);
      }
      return out;
    } catch (e) {
      return [];
    }
  },

  // 解析要用哪个 PDF：1 个直接用；多个让用户选；都没有则回退 getBestAttachment
  async _resolveAttachment(item, win) {
    const pdfs = this._pdfAttachments(item);
    if (pdfs.length === 1) return pdfs[0];
    if (pdfs.length > 1) {
      const picked = this._pickAttachment(pdfs, win);
      if (!picked) throw new Error("已取消选择 PDF。");
      return picked;
    }
    return await item.getBestAttachment();
  },

  _pickAttachment(pdfs, win = Zotero.getMainWindow()) {
    try {
      const labels = pdfs.map(
        (a, i) => i + 1 + ". " + (a.attachmentFilename || a.getField("title") || "PDF " + a.id)
      );
      const sel = {};
      const ok = Services.prompt.select(
        win,
        "选择 PDF",
        "该文献有多个 PDF 附件，选择要生成目录的一个：",
        labels,
        sel
      );
      return ok ? pdfs[sel.value] : null;
    } catch (e) {
      this.log("pickAttachment: " + e);
      return pdfs[0];
    }
  },

  // ── 阅读器面板专用：先读 PDF 自带书签，无则用 Zotero PDFWorker 抽全文走 AI ──────
  async _generateReaderOutline(item, reader, onText, forceAI) {
    // 在等待书签期间关闭或移动阅读器，都不能改变本次请求使用的 PDF。
    const attachment = this._getReaderAttachment(reader);
    if (!forceAI) {
      try {
        const emb = await this._getEmbeddedOutline(reader);
        if (emb && emb.length) {
          if (onText) onText("已读取 PDF 自带书签");
          return emb;
        }
      } catch (e) {
        this.log("embedded outline: " + e);
      }
    }
    // 用 Zotero PDFWorker 抽每页文本（CID-aware，知网/扫描双层也能读）；带页码标记喂 AI，
    // 之后再用每页文本把标题精确定位到页（见 _fillPages）。扫描件经 MinerU 解析后也会回传 pages。
    const att = attachment || (await this._resolveAttachment(item, reader?._window));
    let pages = null;
    try { pages = await this._getWorkerPages(att); } catch (e) { this.log("workerPages: " + e); }
    if (pages && !this._hasReadablePdfText(pages.join("\n"), pages.length)) pages = null;
    const pagedText =
      pages && pages.length ? pages.map((t, i) => `\n\n===== 第 ${i + 1} 页 =====\n` + t).join("") : null;
    this.log("generateReaderOutline workerPages=" + (pages ? pages.length : "无"));
    // _doGenerate 已在读书签前登记本次请求，不能再次登记而挤掉更新的请求。
    return this._computeOutline(item, onText, { pagedText, pages, att, reader });
  },

  // 用 Zotero PDFWorker 抽全文并按换页符 \f 切成每页文本（pdf.js 读不出的知网 PDF 也能读）
  async _getWorkerPages(att) {
    try {
      if (!att || !att.id || !Zotero.PDFWorker || !att.isPDFAttachment || !att.isPDFAttachment()) return null;
      const r = await Zotero.PDFWorker.getFullText(att.id, 500); // 上限 500 页，足够论文用
      const t = (r && r.text) || "";
      if (!t.trim()) return null;
      return t.split("\f"); // 每段 = 一页
    } catch (e) {
      this.log("getWorkerPages: " + e);
      return null;
    }
  },

  // 提取目录条目的页码匹配探针（优先 rawTitle 兼顾英文论文，再尝试 title 及去编号版本）
  _titleProbes(entry) {
    const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
    const stripNum = (s) =>
      String(s || "")
        .replace(
          /^\s*(?:第[一二三四五六七八九十百千0-9]+[章节编部篇]\s*|[（(][一二三四五六七八九十0-9]+[）)]\s*|[一二三四五六七八九十]+[、.．]\s*|(?:section|chapter|part)\s+[0-9ivx]+[:.\s-]+|[ivx]+[.、．)]\s*|\d+(?:\.\d+)*[.、．)]?\s+)/i,
          ""
        )
        .trim();
    const probes = [];
    const seen = new Set();
    const add = (raw) => {
      const k = norm(raw);
      if (k.length < 2) return;
      for (const candidate of [k.slice(0, Math.min(24, k.length)), k.slice(0, Math.min(14, k.length))]) {
        if (candidate.length >= 2 && !seen.has(candidate)) {
          seen.add(candidate);
          probes.push(candidate);
        }
      }
    };
    if (entry && entry.rawTitle) {
      add(entry.rawTitle);
      add(stripNum(entry.rawTitle));
    }
    if (entry && entry.title) {
      add(entry.title);
      add(stripNum(entry.title));
    }
    return probes;
  },

  // 识别论文前部的印刷“目录/目次”页。此类页面会密集重复后文标题，
  // 如果按“第一次出现”定位，几乎所有章节都会被错误映射到首页。
  _detectPrintedContentsPages(pages, outline) {
    const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
    const probeGroups = [];
    for (const s of outline || []) {
      const probes = this._titleProbes(s);
      if (probes.length) probeGroups.push(probes);
    }
    const detected = new Set();
    if (!pages || !pages.length || probeGroups.length < 2) return detected;

    // 只检查文档前部，最多 12 页；正文中的章节回顾不会被误判成前置目录。
    const frontLimit = Math.min(
      pages.length,
      Math.min(12, Math.max(6, Math.ceil(pages.length * 0.2)))
    );
    const denseThreshold = Math.max(4, Math.min(8, Math.ceil(probeGroups.length * 0.35)));
    let previousWasContents = false;
    for (let i = 0; i < frontLimit; i++) {
      const raw = String(pages[i] || "");
      const page = norm(raw);
      let matches = 0;
      for (const probes of probeGroups) {
        if (probes.some((probe) => page.includes(probe))) matches++;
      }
      const hasContentsHeading =
        /(?:^|[\r\n])\s*(?:目\s*录|目\s*次|table\s+of\s+contents|contents)\s*(?:[\r\n]|$)/im.test(raw);
      const isContents =
        (hasContentsHeading && matches >= 2) ||
        matches >= denseThreshold ||
        (previousWasContents && matches >= 3);
      if (isContents) detected.add(i);
      previousWasContents = isContents;
    }
    return detected;
  },

  async _repairCachedOutlinePages(item, reader) {
    if (!item || !reader) return false;
    const itemID = reader.itemID;
    const att = this._getReaderAttachment(reader);
    if (!att) return false;
    const key = this._itemCacheKey(att);
    if (this._outlineJobs.has(key)) return false;
    const cached = this._cachedOutline(item, att);
    if (!cached || cached.length < 2) return false;
    const pages = await this._getWorkerPages(att);
    if (!pages || pages.length < 2) return false;
    const contentsPages = this._detectPrintedContentsPages(pages, cached);
    if (!contentsPages.size) return false;

    const badCount = cached.filter((s) => {
      const page = parseInt(s && s.page, 10);
      return page > 0 && contentsPages.has(page - 1);
    }).length;
    if (badCount < Math.max(2, Math.ceil(cached.length * 0.3))) return false;

    const repaired = cached.map((s) => Object.assign({}, s));
    await this._fillPages(item, reader, repaired, pages, att);
    const changed = repaired.some(
      (s, i) => parseInt(s.page, 10) !== parseInt(cached[i] && cached[i].page, 10)
    );
    // 只修复开始时读到的那份缓存，不覆盖新生成的目录或恢复用户已清空的缓存。
    if (!changed || this._shuttingDown || this._outlineJobs.has(key) || this._cachedOutline(item, att) !== cached) return false;
    this._setCache(key, repaired);
    const current = this._readerSidebar(reader, itemID);
    if (current) this._renderReaderOutline(current.doc, current.host, item, reader);
    this.log("已自动修复旧缓存中的目录页跳转：" + item.key);
    return true;
  },

  // 给每个条目补页码：① 有 worker/MinerU 每页文本 → 逐页精确定位标题（优先 rawTitle 兼容英文论文）；
  // ② 拿不到则按字符偏移比例估算；③ 单调非递减 + 继承，保证每一级（含子标题）都有页码。
  async _fillPages(item, reader, outline, pages, attachment) {
    const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
    // 补页码与全文提取必须使用同一个附件，自动任务也不能弹出选附件对话框。
    let att = attachment || this._getReaderAttachment(reader);
    if (!pages) {
      try {
        if (!att) att = await item.getBestAttachment();
        pages = await this._getWorkerPages(att);
      } catch (e) {}
    }
    let numPages = pages && pages.length ? pages.length : 0;
    let contentsPages = new Set();
    let bodyStart = 0;

    if (pages && pages.length) {
      // —— 精确：跳过前置印刷目录页，再按目录顺序游标前进，避免短词和重复标题错位。——
      const np = pages.map(norm);
      contentsPages = this._detectPrintedContentsPages(pages, outline);
      if (contentsPages.size) bodyStart = Math.max(...Array.from(contentsPages)) + 1;
      let cursor = bodyStart,
        hit = 0;
      for (const s of outline) {
        const probes = this._titleProbes(s);
        if (!probes.length) continue;
        let found = -1;
        for (const probe of probes) {
          for (let i = cursor; i < np.length; i++) {
            if (!contentsPages.has(i) && np[i].includes(probe)) { found = i; break; }
          }
          if (found >= 0) break;
        }
        if (found < 0) {
          for (const probe of probes) {
            for (let i = bodyStart; i < np.length; i++) {
              if (!contentsPages.has(i) && np[i].includes(probe)) { found = i; break; }
            }
            if (found >= 0) break;
          }
        }
        if (found >= 0) {
          s.page = found + 1; // 精确命中：覆盖 AI 的猜测
          cursor = found;
          hit++;
        }
      }
      this.log(
        "fillPages 精确命中=" + hit + "/" + outline.length +
        " 页数=" + numPages +
        " 排除目录页=" + Array.from(contentsPages).map((i) => i + 1).join(",")
      );
    } else {
      // —— 退化：worker 取不到（极少数）→ 按 attachmentText 字符偏移比例估算缺失的 ——
      let body = "";
      try {
        body = norm((att && (await att.attachmentText)) || "");
      } catch (e) {}
      const app = this._getReaderApp(reader);
      numPages = (app && app.pdfDocument && app.pdfDocument.numPages) || 0;
      if (numPages && body.length >= 50) {
        let from = 0;
        for (const s of outline) {
          if (parseInt(s.page, 10) > 0) continue;
          const probes = this._titleProbes(s);
          let idx = -1;
          for (const k of probes) {
            if (k.length < 2) continue;
            idx = body.indexOf(k, from);
            if (idx < 0) idx = body.indexOf(k);
            if (idx >= 0) break;
          }
          if (idx >= 0) {
            from = idx + 1;
            s.page = Math.max(1, Math.min(numPages, Math.floor((idx / body.length) * numPages) + 1));
          }
        }
        this.log("fillPages 估算 页数=" + numPages);
      }
    }

    // 单调非递减 + 继承（目录顺序=文档顺序）→ 确保每条都有页码
    let last = bodyStart + 1;
    for (const s of outline) {
      let p = parseInt(s.page, 10);
      if (p > 0 && contentsPages.has(p - 1)) p = 0;
      if (!p || p < 1) p = last;
      if (p < last) p = last;
      if (numPages) p = Math.min(p, numPages);
      s.page = p;
      last = p;
    }
  },

  // 读取 PDF 内嵌目录（书签）。返回 [{level,title,summary:'',page,dest}] 或 null。
  async _getEmbeddedOutline(reader) {
    const app = this._getReaderApp(reader);
    if (!app || !app.pdfDocument) return null;
    const doc = app.pdfDocument;
    let raw = null;
    try {
      raw = await doc.getOutline();
    } catch (e) {
      return null;
    }
    if (!raw || !raw.length) return null;

    // dest（命名或显式数组）→ 1 基页码
    const destToPage = async (dest) => {
      try {
        let d = dest;
        if (typeof d === "string") d = await doc.getDestination(d);
        if (!Array.isArray(d) || !d[0]) return null;
        const ref = d[0];
        let idx = null;
        if (typeof ref === "number") idx = ref;
        else if (ref && typeof ref === "object") idx = await doc.getPageIndex(ref);
        return idx == null ? null : (idx | 0) + 1;
      } catch (e) {
        return null;
      }
    };

    const out = [];
    const walk = async (nodes, level) => {
      for (const n of nodes) {
        const title = (n.title || "").trim();
        if (title) {
          const page = await destToPage(n.dest);
          out.push({ level, title, summary: "", page: page, dest: n.dest || null });
        }
        if (n.items && n.items.length) await walk(n.items, level + 1);
      }
    };
    await walk(raw, 1);
    return out;
  },

  // ── 目录缓存（按文库和条目标识存进 Zotero 数据目录下的独立 JSON 文件，不再塞进偏好）──────
  // 内存里维护一份 _cache，读写都走它（同步接口不变）；写时串行原子落盘。
  _cache: {},
  _cacheLoaded: false,

  _cachePath() {
    try {
      return PathUtils.join(Zotero.DataDirectory.dir, "paper-outline-cache.json");
    } catch (e) {
      return null;
    }
  },

  // 启动时调用一次：从 JSON 文件载入；文件损坏则备份 .bak 后回退空对象；不存在则尝试从旧 prefs 迁移。
  async _loadCache() {
    try {
      const p = this._cachePath();
      if (p && (await IOUtils.exists(p))) {
        const raw = await IOUtils.readUTF8(p);
        try {
          const parsed = JSON.parse(raw);
          this._cache = parsed && typeof parsed === "object" ? parsed : {};
        } catch (parseErr) {
          this.log("loadCache JSON 损坏，备份后重置: " + parseErr);
          try {
            if (typeof IOUtils.copy === "function") await IOUtils.copy(p, p + ".bak");
          } catch (bakErr) {}
          this._cache = {};
        }
      } else {
        const old = Zotero.Prefs.get("extensions.paperoutline.cache", true);
        if (old) {
          try {
            this._cache = JSON.parse(old) || {};
          } catch (e) {
            this._cache = {};
          }
          await this._saveCacheFile();
          try { Zotero.Prefs.clear("extensions.paperoutline.cache", true); } catch (e) {}
          this.log("缓存已从 prefs 迁移到 " + p);
        }
      }
    } catch (e) {
      this.log("loadCache: " + e);
    }
    this._cacheLoaded = true;
  },

  _saveCacheFile() {
    const run = async () => {
      try {
        const p = this._cachePath();
        if (!p) return;
        const data = JSON.stringify(this._cache || {});
        await IOUtils.writeUTF8(p, data, { tmpPath: p + ".tmp" });
      } catch (e) {
        this.log("saveCacheFile: " + e);
      }
    };
    this._cacheSaveChain = (this._cacheSaveChain || Promise.resolve()).then(run, run);
    return this._cacheSaveChain;
  },

  // 个人文库沿用旧缓存。群组文库的条目 key 只在各自库内唯一。
  _itemCacheKey(item) {
    const key = item.key || item.id || item.attachmentFilename;
    return item.libraryID && item.libraryID !== Zotero.Libraries?.userLibraryID
      ? item.libraryID + "_" + key : String(key);
  },

  _cachedOutline(item, att) {
    if (!att || att === item) return this._getCache(this._itemCacheKey(item));
    const outline = this._getCache(this._itemCacheKey(att));
    if (outline) return outline;
    // 旧版按父条目缓存。只有唯一 PDF 能明确对应时才沿用旧目录。
    const legacy = this._getCache(this._itemCacheKey(item));
    if (!legacy) return null;
    const pdfs = this._pdfAttachments(item);
    return pdfs.length === 1 && pdfs[0].id === att.id ? legacy : null;
  },

  _getCache(key) {
    return (this._cache && this._cache[key]) || null;
  },

  _setCache(key, outline) {
    if (!this._cache) this._cache = {};
    this._cache[key] = outline;
    this._saveCacheFile(); // 异步落盘，不阻塞
  },

  _clearCache(key) {
    if (this._cache && key in this._cache) {
      delete this._cache[key];
      this._saveCacheFile();
    }
  },

  // 设置面板「清空所有目录缓存」按钮调用
  clearAllCacheUI(ownerWindow) {
    try {
      const win = ownerWindow || Zotero.getMainWindow();
      if (!win || win.closed) return;
      const n = Object.keys(this._cache || {}).length;
      if (!n) {
        win.alert("当前没有已缓存的目录。");
        return;
      }
      if (win.confirm("已缓存 " + n + " 篇论文的目录，确认全部清空？")) {
        this._cache = {};
        this._saveCacheFile();
        win.alert("已清空 " + n + " 篇目录缓存。");
      }
    } catch (e) {
      this.log("clearAllCacheUI: " + e);
    }
  },

  _escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  },

  // ── 拼装笔记 HTML（按 level 缩进）───────────────────────
  _renderNote(title, outline) {
    const esc = (s) => this._escapeHtml(s);
    const rows = outline
      .map((s) => {
        const lv = Math.max(1, Math.min(6, parseInt(s.level, 10) || 1));
        const indent = (lv - 1) * 22;
        return (
          `<p style="margin:2px 0 2px ${indent}px">` +
          `<b>${esc(s.title)}</b>` +
          (s.summary ? `<br/><span>${esc(s.summary)}</span>` : "") +
          `</p>`
        );
      })
      .join("\n");
    return (
      `<h1>📑 ${esc(title)} — AI 目录摘要</h1>` +
      `<p><i>由 Paper Outline 生成</i></p>\n${rows}`
    );
  },

  // ── AI 服务商预设（国内主力 + 本地 Ollama + 自定义；全部走 OpenAI 兼容 /chat/completions）──
  // 选定服务商即用其默认 URL/模型；用户在设置里填的 apiUrl/model 非空则覆盖（自定义服务商必填）。
  PROVIDERS: {
    deepseek:    { label: "DeepSeek（默认）",        url: "https://api.deepseek.com/chat/completions",                          model: "deepseek-flash",          json: true,  supportsThinking: true,  thinkingStyle: "thinking_object", contextTokens: 1048576 },
    mimo:        { label: "Xiaomi MiMo",             url: "https://api.xiaomimimo.com/v1/chat/completions",                     model: "mimo-v2.6-flash",         json: true,  supportsThinking: true,  thinkingStyle: "thinking_object", contextTokens: 1048576, completionTokensParam: "max_completion_tokens" },
    moonshot:    { label: "月之暗面 Kimi",           url: "https://api.moonshot.cn/v1/chat/completions",                        model: "kimi-k2.6",               json: true,  supportsThinking: true,  thinkingStyle: "reasoning_effort", contextTokens: 262144 },
    zhipu:       { label: "智谱 GLM",                url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",              model: "glm-4.7-flash",           json: true,  supportsThinking: true,  thinkingStyle: "thinking_object", contextTokens: 200000 },
    qwen:        { label: "通义千问 Qwen",           url: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", model: "qwen-plus",               json: true,  supportsThinking: true,  thinkingStyle: "enable_thinking", contextTokens: 1000000 },
    siliconflow: { label: "硅基流动 SiliconFlow",    url: "https://api.siliconflow.cn/v1/chat/completions",                     model: "deepseek-ai/DeepSeek-V3.2", json: true, supportsThinking: false, thinkingStyle: "none",           contextTokens: 128000 },
    ollama:      { label: "本地 Ollama",             url: "http://localhost:11434/v1/chat/completions",                         model: "qwen3",                   json: true,  supportsThinking: false, thinkingStyle: "none" },
    custom:      { label: "自定义（手填 URL / 模型）", url: "",                                                                  model: "",                        json: false, supportsThinking: false, thinkingStyle: "none" },
  },

  NON_CHAT_MODEL_RE:
    /(embedding|embed|rerank|bge|whisper|speech|tts|asr|voice|audio|moderation|image|dall-e|video|flux|ocr|realtime|transcribe|codex|guard|shield)/i,

  // 家族级上下文窗口规则（不锁死小版本号）；/models 返回的元数据优先级更高。
  MODEL_CONTEXT_WINDOWS: [
    { pattern: /^mimo-v\d/i, tokens: 1048576 },
    { pattern: /^deepseek(?:[-_]|$)/i, tokens: 1048576 },
    { pattern: /^kimi-k3/i, tokens: 1048576 },
    { pattern: /^kimi-k2/i, tokens: 262144 },
    { pattern: /^moonshot-v1-128k/i, tokens: 128000 },
    { pattern: /^moonshot-v1-32k/i, tokens: 32768 },
    { pattern: /^moonshot-v1-8k/i, tokens: 8192 },
    { pattern: /^glm-(?:4\.[5-9]|[5-9])/i, tokens: 200000 },
    { pattern: /^glm-4/i, tokens: 128000 },
    { pattern: /^qwen(?:[-_].*(?:plus|flash|long|turbo|max)|[3-9])/i, tokens: 1000000 },
  ],

  _resolveAI(overrides) {
    overrides = overrides || {};
    const has = (key) => Object.prototype.hasOwnProperty.call(overrides, key);
    const requestedProvider = has("provider") ? overrides.provider : this.pref("provider", "deepseek");
    const p = Object.prototype.hasOwnProperty.call(this.PROVIDERS, requestedProvider)
      ? requestedProvider
      : "deepseek";
    const preset = this.PROVIDERS[p] || this.PROVIDERS.deepseek;
    const stored = this.getProviderConfig(p);
    const customUrl = has("url") ? overrides.url : stored.apiUrl;
    const customModel = has("model") ? overrides.model : stored.model;
    const customKey = has("key") ? overrides.key : stored.apiKey;
    const url = (customUrl || "").trim() || preset.url;
    const model = (customModel || "").trim() || preset.model;
    const key = (customKey || "").trim();
    return {
      provider: p,
      label: preset.label,
      url,
      model,
      key,
      json: preset.json,
      supportsThinking: !!preset.supportsThinking,
      thinkingStyle: preset.thinkingStyle || (preset.supportsThinking ? "thinking_object" : "none"),
      contextTokens: preset.contextTokens || 0,
      completionTokensParam: preset.completionTokensParam || "max_tokens",
      defaultModel: preset.model,
      modelIsCustom: !!(customModel || "").trim(),
    };
  },

  _contextWindowTokens(config) {
    const model = String((config && config.model) || "").trim();
    if (model && this._modelMetaCache && this._modelMetaCache.has(model.toLowerCase())) {
      const meta = this._modelMetaCache.get(model.toLowerCase());
      if (meta && meta.contextTokens > 0) return meta.contextTokens;
    }
    for (const meta of this.MODEL_CONTEXT_WINDOWS) {
      if (meta.pattern.test(model)) return meta.tokens;
    }
    if (config && !config.modelIsCustom && config.contextTokens) {
      return config.contextTokens;
    }
    return 0;
  },

  // 中英加权 token 估算：中文字符按 1.15 token、其他字符按 0.35 token 估算，空串返回 0。
  _estimatePromptTokens(text) {
    const s = String(text || "");
    if (!s) return 0;
    const cjk = s.match(/[\u2e80-\u2eff\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g);
    const cjkCount = cjk ? cjk.length : 0;
    const otherCount = s.length - cjkCount;
    return Math.ceil(cjkCount * 1.15 + otherCount * 0.35);
  },

  _summaryInputLimit(config, systemPrompt, fixedUserText) {
    const contextTokens = this._contextWindowTokens(config);
    if (!contextTokens) return this.SUMMARY_FALLBACK_MAX_CHARS;

    const safeWindow = Math.floor(contextTokens * this.CONTEXT_SAFETY_RATIO);
    const outputReserve = Math.min(
      this.SUMMARY_OUTPUT_RESERVE_TOKENS,
      Math.max(1024, Math.floor(contextTokens * 0.05))
    );
    const promptReserve = this._estimatePromptTokens(systemPrompt) +
      this._estimatePromptTokens(fixedUserText) + 256;
    const available = safeWindow - outputReserve - promptReserve;
    if (available <= 0) {
      throw new Error("总结提示词过长，已超出当前模型可用上下文；请缩短总结提示词或更换长上下文模型。");
    }
    return Math.max(1, Math.floor(available / 1.15));
  },

  _applyThinkingPreference(payload, config, task) {
    if (!payload || !config || !config.supportsThinking) return;
    const style = config.thinkingStyle || "thinking_object";
    if (style === "none") return;
    if (task !== "summary" && task !== "outline" && task !== "test") return;
    const enabled = task === "test" ? false : this.pref("deepThinking", false) === true;
    if (style === "thinking_object") {
      payload.thinking = { type: enabled ? "enabled" : "disabled" };
    } else if (style === "enable_thinking") {
      payload.enable_thinking = !!enabled;
    } else if (style === "reasoning_effort") {
      payload.reasoning_effort = enabled ? "high" : "low";
    }
  },

  _applyTemperature(payload, config, temperature) {
    if (!payload || typeof temperature !== "number") return;
    const model = String((config && config.model) || payload.model || "").trim();
    // 部分推理模型（如 kimi-k3 / o1 / o3 / o4）拒绝自定义 temperature
    if (/^(?:kimi-k3|o[134](?:[-_]|$))/i.test(model)) return;
    payload.temperature = temperature;
  },

  _stripThinkingTags(text) {
    const s = String(text || "");
    if (!s) return "";
    return s.replace(/^\s*(?:<think>[\s\S]*?<\/think>\s*)+/i, "");
  },

  _shortHash(str) {
    const s = String(str || "");
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  },

  _validateUrl(rawUrl, opts) {
    opts = opts || {};
    const raw = String(rawUrl || "").trim();
    if (!raw) throw new Error("请求地址为空。");
    let protocol = "";
    let hostname = "";
    if (typeof URL === "function") {
      try {
        const parsed = new URL(raw);
        protocol = String(parsed.protocol || "").toLowerCase();
        hostname = String(parsed.hostname || "").toLowerCase();
      } catch (e) {
        throw new Error("无效的接口地址：" + raw.slice(0, 80));
      }
    } else {
      const m = raw.match(/^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)/i);
      if (!m) throw new Error("无效的接口地址：" + raw.slice(0, 80));
      protocol = m[1].toLowerCase() + ":";
      hostname = m[2].toLowerCase();
    }
    if (protocol === "https:") return raw;
    const isLoopback =
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]";
    if (protocol === "http:" && opts.allowLocalHttp && isLoopback) {
      return raw;
    }
    throw new Error(
      opts.allowLocalHttp
        ? "出于安全考虑，仅支持 https:// 地址（本地回环 localhost / 127.0.0.1 除外）。"
        : "出于安全考虑，该请求仅支持 https:// 地址。"
    );
  },

  _validateApiUrl(rawUrl) {
    return this._validateUrl(rawUrl, { allowLocalHttp: true });
  },

  _validateHttpsUrl(rawUrl) {
    return this._validateUrl(rawUrl, { allowLocalHttp: false });
  },

  _modelsURL(chatURL) {
    const clean = String(chatURL || "").trim().split(/[?#]/)[0].replace(/\/+$/, "");
    if (!clean) return "";
    if (/\/chat\/completions$/i.test(clean)) {
      return clean.replace(/\/chat\/completions$/i, "/models");
    }
    return "";
  },

  // 从模型名解析语义版本号数组（如 mimo-v2.6-flash → [2,6]、mimo-v3-flash → [3,0]、kimi-k3.1-pro → [3,1]）
  _parseModelVersion(id) {
    const s = String(id || "").trim();
    if (!s) return [0, 0];
    const base = s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
    const toArr = (verStr) => {
      const parts = verStr.split(".").map((n) => parseInt(n, 10) || 0);
      if (parts.length === 1) parts.push(0);
      return parts;
    };
    let m = base.match(/(?:^|[-_])(?:v|k)(\d+(?:\.\d+)*)(?=$|[-_/:])/i);
    if (m) return toArr(m[1]);
    m = base.match(/(?:qwen|glm|llama|mistral|deepseek|mimo|kimi|moonshot|yi|gemma|phi)[-_]?(\d+(?:\.\d+)*)(?=$|[-_/:a-z])/i);
    if (m && parseInt(m[1], 10) < 100) return toArr(m[1]);
    const re = /(?:^|[-_])(\d+(?:\.\d+)*)(?=$|[-_/:])/g;
    while ((m = re.exec(base)) !== null) {
      const nextCh = base.charAt(m.index + m[0].length);
      if (/[bkm]/i.test(nextCh)) continue;
      const major = parseInt(m[1], 10);
      if (major < 100) return toArr(m[1]);
    }
    return [0, 0];
  },

  _compareVersions(a, b) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const av = a[i] || 0;
      const bv = b[i] || 0;
      if (av !== bv) return av - bv;
    }
    return 0;
  },

  _scoreModelCandidate(provider, id) {
    const lower = String(id || "").toLowerCase();
    const isVision = /(?:^|[-_/])(?:vl|vision|omni)(?:$|[-_/:])|\dv(?:$|[-_/:])/i.test(lower) ? -1 : 0;

    let family = 1;
    switch (provider) {
      case "deepseek":
        if (/^deepseek-flash$/i.test(lower)) family = 5;
        else if (/deepseek.*flash/i.test(lower)) family = 4;
        else if (/deepseek.*chat/i.test(lower)) family = 3;
        else if (/deepseek/i.test(lower)) family = 2;
        break;
      case "mimo":
        if (/^mimo-v\d/i.test(lower)) family = 4;
        else if (/mimo/i.test(lower)) family = 3;
        break;
      case "moonshot":
        if (/kimi-k/i.test(lower)) family = 4;
        else if (/kimi/i.test(lower)) family = 3;
        else if (/moonshot/i.test(lower)) family = 2;
        break;
      case "zhipu":
        if (/glm.*flash/i.test(lower)) family = 4;
        else if (/glm/i.test(lower)) family = 3;
        break;
      case "qwen":
        if (/^qwen-flash$/i.test(lower)) family = 5;
        else if (/^qwen-plus$/i.test(lower)) family = 4;
        else if (/qwen/i.test(lower)) family = 3;
        break;
      case "siliconflow":
        if (/deepseek/i.test(lower)) family = 4;
        else if (/qwen/i.test(lower)) family = 3;
        break;
      case "ollama":
        if (/qwen/i.test(lower)) family = 5;
        else if (/deepseek/i.test(lower)) family = 4;
        else if (/llama/i.test(lower)) family = 3;
        else if (/mistral/i.test(lower)) family = 2;
        break;
      default:
        family = 1;
    }

    const version = this._parseModelVersion(id);
    const stability = /(?:^|[-_])(?:preview|exp|alpha|beta|ultraspeed|nightly|test|rc|distill|coder)(?:$|[-_])/i.test(lower)
      ? -1
      : 0;

    let tier = 4; // standard
    if (/(?:^|[-_])(?:flash|turbo|lite|mini|chat)(?:$|[-_])/i.test(lower)) tier = 5;
    else if (/(?:^|[-_])plus(?:$|[-_])/i.test(lower)) tier = 3;
    else if (/(?:^|[-_])pro(?:$|[-_])/i.test(lower)) tier = 2;
    else if (/(?:^|[-_])(?:max|ultra|reasoner|thinking)(?:$|[-_])/i.test(lower)) tier = 1;

    return { isVision, family, version, stability, tier, length: lower.length };
  },

  _chooseAvailableModel(provider, ids, fallback) {
    const models = (ids || [])
      .map((id) => String(id || "").trim())
      .filter(Boolean);
    if (!models.length) return fallback || "";

    const usable = models.filter((id) => !this.NON_CHAT_MODEL_RE.test(id));
    const candidates = usable.length ? usable : models;

    const scored = candidates.map((id, index) => ({
      id,
      index,
      score: this._scoreModelCandidate(provider, id),
    }));
    scored.sort((a, b) => {
      if (a.score.isVision !== b.score.isVision) return b.score.isVision - a.score.isVision;
      if (a.score.family !== b.score.family) return b.score.family - a.score.family;
      const verCmp = this._compareVersions(b.score.version, a.score.version);
      if (verCmp !== 0) return verCmp;
      if (a.score.stability !== b.score.stability) return b.score.stability - a.score.stability;
      if (a.score.tier !== b.score.tier) return b.score.tier - a.score.tier;
      if (a.score.length !== b.score.length) return a.score.length - b.score.length;
      return a.index - b.index;
    });
    return scored[0].id;
  },

  async listAvailableModels(overrides, force) {
    const config = this._resolveAI(overrides);
    const modelsURL = this._modelsURL(config.url);
    if (!modelsURL) {
      return {
        models: [],
        recommended: config.model || "",
        provider: config.provider,
        url: "",
      };
    }
    this._validateApiUrl(modelsURL);
    this._modelListCache = this._modelListCache || new Map();
    this._modelMetaCache = this._modelMetaCache || new Map();
    const cacheKey = config.provider + "|" + modelsURL + "|" + this._shortHash(config.key);
    if (!force && this._modelListCache.has(cacheKey)) {
      const cached = this._modelListCache.get(cacheKey);
      return {
        models: cached.models.slice(),
        recommended: cached.recommended,
        provider: cached.provider,
        url: cached.url,
      };
    }

    const headers = {};
    if (config.key) headers.Authorization = "Bearer " + config.key;
    const xhr = await Zotero.HTTP.request("GET", modelsURL, {
      headers,
      responseType: "text",
      timeout: 20000,
    });
    const result = JSON.parse(xhr.responseText);
    const rawItems = Array.isArray(result && result.data)
      ? result.data
      : Array.isArray(result && result.models)
        ? result.models
        : [];
    const seen = new Set();
    const ids = [];
    for (const item of rawItems) {
      const id = String((item && (item.id || item.name)) || "").trim();
      if (!id) continue;
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
      const ctx = parseInt(
        item.context_length ||
          item.max_model_len ||
          item.context_window ||
          item.input_token_limit ||
          (item.limits && item.limits.context) ||
          0,
        10
      );
      if (ctx >= 1024) {
        this._modelMetaCache.set(id.toLowerCase(), { contextTokens: ctx });
      }
    }
    const usable = ids.filter((id) => !this.NON_CHAT_MODEL_RE.test(id));
    const displayModels = usable.length ? usable : ids;
    const recommended = this._chooseAvailableModel(
      config.provider,
      ids,
      config.defaultModel || config.model
    );
    const entry = {
      models: displayModels,
      recommended,
      provider: config.provider,
      url: modelsURL,
    };
    this._modelListCache.set(cacheKey, entry);
    return {
      models: displayModels.slice(),
      recommended,
      provider: config.provider,
      url: modelsURL,
    };
  },

  async _discoverModel(config, force) {
    if (!config) return "";
    if (config.modelIsCustom && !force) return config.model;
    const modelsURL = this._modelsURL(config.url);
    if (!modelsURL) return config.model;

    try {
      const listed = await this.listAvailableModels(
        {
          provider: config.provider,
          url: config.url,
          key: config.key,
          model: "",
        },
        !!force
      );
      if (listed && listed.recommended) return listed.recommended;
    } catch (e) {
      this.log("model discovery failed, using fallback: " + e);
    }
    return config.model;
  },

  async _prepareAI(overrides, forceDiscovery) {
    const config = this._resolveAI(overrides);
    if (!config.modelIsCustom) {
      config.model = await this._discoverModel(config, !!forceDiscovery);
    }
    return config;
  },

  // 参数级 400 自动降级适配：服务商拒绝某可选参数时自动移除/转换并重试
  _adaptPayloadForError(payload, error) {
    if (!payload || !error) return null;
    const status = error.status || 0;
    if (status !== 400 && status !== 422) return null;
    const low = String(error.body || error.message || "").toLowerCase();
    const next = Object.assign({}, payload);
    let changed = false;

    if (Object.prototype.hasOwnProperty.call(next, "temperature") && low.includes("temperature")) {
      delete next.temperature;
      changed = true;
    }
    if (
      (Object.prototype.hasOwnProperty.call(next, "thinking") ||
        Object.prototype.hasOwnProperty.call(next, "enable_thinking") ||
        Object.prototype.hasOwnProperty.call(next, "reasoning_effort")) &&
      (low.includes("thinking") || low.includes("reasoning_effort") || low.includes("reasoning"))
    ) {
      delete next.thinking;
      delete next.enable_thinking;
      delete next.reasoning_effort;
      changed = true;
    }
    if (
      Object.prototype.hasOwnProperty.call(next, "response_format") &&
      (low.includes("response_format") || low.includes("json_object") || low.includes("structured"))
    ) {
      delete next.response_format;
      changed = true;
    }
    if (
      Object.prototype.hasOwnProperty.call(next, "max_tokens") &&
      (low.includes("max_completion_tokens") || low.includes("max_tokens"))
    ) {
      next.max_completion_tokens = next.max_tokens;
      delete next.max_tokens;
      changed = true;
    } else if (
      Object.prototype.hasOwnProperty.call(next, "max_completion_tokens") &&
      (low.includes("max_tokens") || low.includes("max_completion_tokens"))
    ) {
      next.max_tokens = next.max_completion_tokens;
      delete next.max_completion_tokens;
      changed = true;
    }

    return changed ? next : null;
  },

  _isModelError(error) {
    const status = (error && error.status) || 0;
    const text = String(
      (error && error.body) || (error && error.message) || error || ""
    ).toLowerCase();
    return (
      (status === 400 || status === 404 || text.includes("model")) &&
      (text.includes("model not found") ||
        text.includes("no such model") ||
        text.includes("does not exist") ||
        text.includes("unknown model") ||
        text.includes("invalid model") ||
        text.includes("deprecated") ||
        text.includes("supported api") ||
        (status === 404 && text.includes("model")))
    );
  },

  // 是否需要 API Key（本地 Ollama / 自定义 不强制）
  _needKey(provider) {
    const p = provider || this.pref("provider", "deepseek");
    return p !== "ollama" && p !== "custom";
  },

  _hasRequiredAIKey() {
    const config = this._resolveAI();
    return !this._needKey(config.provider) || !!config.key;
  },

  getMineruTokenStatus(overrides) {
    overrides = overrides || {};
    const token = String(
      overrides.token !== undefined ? overrides.token : this.pref("mineruToken", "")
    ).trim();
    if (!token) {
      return {
        configured: false,
        state: "missing",
        daysLeft: 0,
        expiresAt: 0,
        dateText: "",
      };
    }

    let savedAt = parseInt(this.pref("mineruTokenSavedAt", "0"), 10) || 0;
    if (!savedAt) {
      savedAt = Date.now();
      try {
        Zotero.Prefs.set(
          "extensions.paperoutline.mineruTokenSavedAt",
          String(savedAt),
          true
        );
      } catch (e) {}
    }
    const expiresAt = savedAt + this.MINERU_TOKEN_DAYS * 24 * 60 * 60 * 1000;
    const daysLeft = Math.max(
      0,
      Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000))
    );
    const apiMarkedExpired =
      this.pref("mineruTokenExpired", false) === true ||
      String(this.pref("mineruTokenExpired", false)) === "true";
    const state =
      apiMarkedExpired || Date.now() >= expiresAt
        ? "expired"
        : daysLeft <= this.MINERU_WARNING_DAYS
          ? "warning"
          : "valid";
    return {
      configured: true,
      state,
      daysLeft,
      savedAt,
      expiresAt,
      dateText: this._formatDate(expiresAt),
    };
  },

  _formatDate(timestamp) {
    const date = new Date(timestamp);
    const pad = (value) => String(value).padStart(2, "0");
    return (
      date.getFullYear() +
      "-" +
      pad(date.getMonth() + 1) +
      "-" +
      pad(date.getDate())
    );
  },

  _scheduleMineruExpiryReminder() {
    const showReminder = () => {
      try {
        const status = this.getMineruTokenStatus();
        if (!status.configured || status.state === "valid") return;
        const last = parseInt(this.pref("mineruExpiryReminderAt", "0"), 10) || 0;
        const interval =
          status.state === "expired" ? 3 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
        if (last && Date.now() - last < interval) return;

        if (status.state === "expired") {
          this._toast(
            "MinerU Token 需要更新",
            "Token 可能已到期。重新创建并替换后，扫描 PDF 才能继续识别。"
          );
        } else {
          this._toast(
            "MinerU Token 即将到期",
            "按保存时间估算还剩 " +
              status.daysLeft +
              " 天，请在到期后重新创建 Token。"
          );
        }
        Zotero.Prefs.set(
          "extensions.paperoutline.mineruExpiryReminderAt",
          String(Date.now()),
          true
        );
      } catch (e) {
        this.log("mineru expiry reminder: " + e);
      }
    };

    try {
      this.cancelMineruExpiryReminder();
      const timerHost = this._timerHost();
      const schedule = (delay) => {
        const id = timerHost.setTimeout(() => {
          showReminder();
          schedule(24 * 60 * 60 * 1000);
        }, delay);
        this._mineruReminderTimer = { timerHost, id };
      };
      schedule(3500);
    } catch (e) {}
  },

  cancelMineruExpiryReminder() {
    try {
      const timer = this._mineruReminderTimer;
      if (timer && timer.timerHost && timer.timerHost.clearTimeout) {
        timer.timerHost.clearTimeout(timer.id);
      }
    } catch (e) {}
    this._mineruReminderTimer = null;
  },

  openMineruTokenPage() {
    Zotero.launchURL(this.MINERU_TOKEN_URL);
  },

  async openSettings() {
    const paneID = this._prefPaneID || "paper-outline-prefpane";
    try {
      if (
        Zotero.Utilities &&
        Zotero.Utilities.Internal &&
        typeof Zotero.Utilities.Internal.openPreferences === "function"
      ) {
        await Zotero.Utilities.Internal.openPreferences(paneID);
        return true;
      }
    } catch (e) {
      this.log("open preferences: " + e);
    }
    try {
      const win = Zotero.getMainWindow();
      if (win && typeof win.openPreferences === "function") {
        win.openPreferences(paneID);
        return true;
      }
    } catch (e) {}
    try {
      if (
        Zotero.Utilities &&
        Zotero.Utilities.Internal &&
        typeof Zotero.Utilities.Internal.openPreferences === "function"
      ) {
        await Zotero.Utilities.Internal.openPreferences();
        return true;
      }
    } catch (e) {}
    return false;
  },

  _mineruAuthHeaders(token) {
    return { Authorization: "Bearer " + String(token || "").trim() };
  },

  _parseMineruResponse(text) {
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      return null;
    }
  },

  _mineruErrorMessage(code, message, status) {
    const key = String(code === undefined || code === null ? "" : code);
    if (key === "A0202" || status === 401 || status === 403) {
      return "MinerU Token 无效，请检查是否完整复制。";
    }
    if (key === "A0211") {
      return "MinerU Token 已到期，请重新创建并替换。";
    }
    if (key === "-60005") return "这份 PDF 超过 MinerU 当前允许的文件大小。";
    if (key === "-60006") return "这份 PDF 页数超过 MinerU 当前允许的范围。";
    if (key === "-60009") return "MinerU 当前任务较多，请稍后再试。";
    if (key === "-60018") return "今天的 MinerU 识别额度已用完，请明天再试。";
    if (key === "-60012") return "没有找到这次识别任务，请重新发起。";
    if (key === "-60013") return "识别结果已过期，请重新发起。";
    if (status === 429) return "MinerU 请求较多，请稍后再试。";
    if (status === 0) return "无法连接 MinerU 服务器，请检查网络或代理。";
    if (status >= 500) return "MinerU 服务暂时不可用（HTTP " + status + "），请稍后再试。";
    const brief = String(message || "").replace(/\s+/g, " ").trim().slice(0, 120);
    return brief ? "MinerU 识别失败：" + brief : "MinerU 识别失败，请稍后再试。";
  },

  _markMineruExpired(expired) {
    try {
      Zotero.Prefs.set("extensions.paperoutline.mineruTokenExpired", !!expired, true);
    } catch (e) {}
  },

  async _mineruJSONRequest(method, url, options) {
    options = options || {};
    this._validateHttpsUrl(url);
    let xhr;
    try {
      xhr = await Zotero.HTTP.request(method, url, {
        headers: options.headers || {},
        body: options.body,
        responseType: "text",
        timeout: options.timeout || 60000,
      });
    } catch (error) {
      const raw =
        (error && error.xmlhttp && error.xmlhttp.responseText) ||
        (error && error.message) ||
        "";
      const parsed = this._parseMineruResponse(raw);
      const status =
        (error && error.xmlhttp && error.xmlhttp.status) || (error && error.status) || 0;
      const code =
        parsed && parsed.code !== undefined && parsed.code !== null
          ? parsed.code
          : parsed && parsed.msgCode;
      if (String(code) === "A0211") this._markMineruExpired(true);
      // 断网/超时(status===0)、5xx、非有效 JSON 或未返回合法 MinerU 业务 code 时必须报错，严禁误报连接成功
      const hasValidBusinessCode =
        !!parsed && code !== undefined && code !== null && String(code).trim() !== "";
      if (
        options.acceptNonAuthError &&
        status >= 200 &&
        status < 500 &&
        status !== 401 &&
        status !== 403 &&
        hasValidBusinessCode &&
        String(code) !== "A0202" &&
        String(code) !== "A0211"
      ) {
        return parsed;
      }
      throw new Error(this._mineruErrorMessage(code, (parsed && parsed.msg) || raw, status));
    }

    const status = (xhr && xhr.status) || 200;
    if (status === 0 || status >= 500) {
      throw new Error(this._mineruErrorMessage("", "", status));
    }
    const parsed = this._parseMineruResponse(xhr && xhr.responseText);
    if (!parsed) {
      throw new Error("MinerU 返回的不是有效 JSON 响应，请检查网络或代理。");
    }
    const code =
      parsed.code !== undefined && parsed.code !== null ? parsed.code : parsed.msgCode;
    if (String(code) === "A0211") this._markMineruExpired(true);
    if (String(code) === "A0202" || String(code) === "A0211" || status === 401 || status === 403) {
      throw new Error(this._mineruErrorMessage(code, parsed.msg, status));
    }
    if (
      !options.acceptNonAuthError &&
      code !== undefined &&
      code !== null &&
      String(code) !== "0" &&
      String(code).toLowerCase() !== "success"
    ) {
      throw new Error(this._mineruErrorMessage(code, parsed.msg, status));
    }
    if (
      options.acceptNonAuthError &&
      status !== 200 &&
      (code === undefined || code === null || String(code).trim() === "")
    ) {
      throw new Error(this._mineruErrorMessage(code, parsed.msg, status));
    }
    return parsed;
  },

  async testMineruConnection(overrides) {
    overrides = overrides || {};
    const token = String(
      overrides.token !== undefined ? overrides.token : this.pref("mineruToken", "")
    ).trim();
    if (!token) throw new Error("请先填写 MinerU Token。");

    await this._mineruJSONRequest(
      "GET",
      this.MINERU_API_BASE + "/extract-results/batch/paper-outline-connection-check",
      {
        headers: this._mineruAuthHeaders(token),
        timeout: 30000,
        acceptNonAuthError: true,
      }
    );
    this._markMineruExpired(false);
    const status = this.getMineruTokenStatus({ token });
    return { dateText: status.dateText, daysLeft: status.daysLeft };
  },

  // 设置页「测试连接」：走与正式生成相同的 chat/completions 请求链，仅发送极短消息。
  async testConnection(overrides) {
    const config = await this._prepareAI(overrides, true);
    if (!config.url) throw new Error("请先填写 API URL。");
    this._validateApiUrl(config.url);
    if (!config.model) throw new Error("没有发现可用模型，请填写模型名称后重试。");
    if (this._needKey(config.provider) && !config.key) {
      throw new Error("请先填写 API Key。");
    }

    const headers = {};
    if (config.key) headers.Authorization = "Bearer " + config.key;
    const startedAt = Date.now();
    const payload = {
      model: config.model,
      stream: false,
      messages: [{ role: "user", content: "Reply only with OK." }],
    };
    this._applyTemperature(payload, config, 0);
    payload[config.completionTokensParam || "max_tokens"] = 64;
    this._applyThinkingPreference(payload, config, "test");
    const result = await this._postWithParamFallback(
      config.url,
      headers,
      payload,
      { timeout: 30000, noRetry: true }
    );
    const choice = result.choices && result.choices[0];
    const message = (choice && choice.message) || result.message;
    const valid =
      message &&
      typeof message === "object" &&
      (typeof message.content === "string" || typeof message.reasoning_content === "string");
    if (!valid) {
      throw new Error("接口已连接，但返回格式不是标准的对话结果。请检查接口地址是否兼容 chat/completions。");
    }
    return {
      provider: config.provider,
      label: config.label,
      model: config.model,
      elapsed: Date.now() - startedAt,
    };
  },

  // ── AI 调用：所有服务商统一走 OpenAI 兼容 /chat/completions ───────────────
  // opts.json：是否要求 JSON 输出（目录=true；整篇总结=false，要纯文本）。不传则按服务商预设。
  async callAI(systemPrompt, userPrompt, opts) {
    opts = opts || {};
    let config = opts.config || (await this._prepareAI());
    let { url, model, key, json } = config;
    if (!url) throw new Error("未配置 API URL（自定义服务商需在设置里填写）");
    this._validateApiUrl(url);
    const headers = {};
    if (key) headers.Authorization = "Bearer " + key;
    const payload = {
      model,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    this._applyTemperature(payload, config, 0.2);
    const useJson = opts.json !== undefined ? opts.json : json;
    if (useJson) payload.response_format = { type: "json_object" }; // 多数服务商支持；不支持的预设里关掉或自动降级
    this._applyThinkingPreference(payload, config, opts.task);
    let j;
    try {
      j = await this._postWithParamFallback(url, headers, payload);
    } catch (error) {
      if (!this._isModelError(error)) throw error;
      // 保留当前 provider / url / key 重新发现最新可用模型（即使原模型为手填旧值也可热切换兜底）
      const refreshed = await this._prepareAI(
        { provider: config.provider, url: config.url, key: config.key, model: "" },
        true
      );
      if (!refreshed || !refreshed.model || refreshed.model === model) throw error;
      this.log("模型 " + model + " 不可用，已自动热切换为 " + refreshed.model);
      config = refreshed;
      model = refreshed.model;
      payload.model = model;
      if (/^(?:kimi-k3|o[134](?:[-_]|$))/i.test(model)) delete payload.temperature;
      j = await this._postWithParamFallback(url, headers, payload);
    }
    const resolvedModel =
      (j && typeof j.model === "string" && j.model.trim()) || model || "";
    if (opts.meta && typeof opts.meta === "object") {
      opts.meta.provider = config.provider || "";
      opts.meta.providerLabel = config.label || "";
      opts.meta.requestedModel = model || "";
      opts.meta.model = resolvedModel;
    }
    const rawContent =
      (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) ||
      (j.message && j.message.content) ||
      "";
    return this._stripThinkingTags(rawContent);
  },

  async _postWithParamFallback(url, headers, payload, options) {
    let current = payload;
    let degrades = 0;
    while (true) {
      try {
        return await this._post(url, headers, current, options);
      } catch (error) {
        if (degrades < 2) {
          const adapted = this._adaptPayloadForError(current, error);
          if (adapted) {
            current = adapted;
            degrades++;
            this.log("请求参数自动降级重试 (" + degrades + "/2)");
            continue;
          }
        }
        throw error;
      }
    }
  },

  // 统一的 HTTP POST（用 Zotero.HTTP.request，特权环境、不受网页 CORS 限制；429/502/503/504/超时指数退避重试）
  async _post(url, headers, payload, options) {
    options = options || {};
    this._validateApiUrl(url);
    const maxRetries = options.noRetry ? 0 : 2;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let xhr;
      try {
        xhr = await Zotero.HTTP.request("POST", url, {
          headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
          body: JSON.stringify(payload),
          responseType: "text",
          timeout: options.timeout || 180000,
        });
      } catch (e) {
        const status = (e && e.xmlhttp && e.xmlhttp.status) || (e && e.status) || 0;
        const body = ((e && e.xmlhttp && e.xmlhttp.responseText) || (e && e.message) || "").toString();
        const error = new Error(this._friendlyError(e));
        error.status = status;
        error.body = body;
        lastError = error;
        const retryable =
          status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
        if (retryable && attempt < maxRetries) {
          const waitMs = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
          this.log("_post 重试 (" + (attempt + 1) + "/" + maxRetries + ") status=" + status);
          await this._sleep(waitMs);
          continue;
        }
        throw error;
      }
      try {
        return JSON.parse(xhr.responseText);
      } catch (e) {
        throw new Error("接口已响应，但返回的不是有效 JSON。请检查 API URL 是否为 chat/completions 地址。");
      }
    }
    throw lastError || new Error("AI 接口调用失败。");
  },

  // 把底层报错翻译成人话
  _friendlyError(e) {
    const status = (e && e.xmlhttp && e.xmlhttp.status) || (e && e.status) || 0;
    const body = ((e && e.xmlhttp && e.xmlhttp.responseText) || (e && e.message) || "").toString();
    const low = body.toLowerCase();
    if (low.includes("supported api model names") ||
        low.includes("model not found") ||
        low.includes("no such model"))
      return "服务商已调整可用模型。请把“模型”栏留空后重新测试，插件会自动查询当前可用模型。";
    if (status === 401 || low.includes("invalid api key") || low.includes("incorrect api key") ||
        low.includes("authentication") || low.includes("unauthorized"))
      return "API Key 无效，请检查是否填写正确（设置 → Paper Outline → AI 服务）。";
    if (status === 402 || low.includes("insufficient") || low.includes("balance") ||
        low.includes("欠费") || low.includes("quota") || low.includes("exceeded"))
      return "账户余额 / 额度不足，请到所选服务商充值后再试。";
    if (status === 429 || low.includes("rate limit") || low.includes("too many"))
      return "请求过于频繁（被限流）。可把「设置 → Paper Outline → 高级选项 → 并发数」调小，或稍后再试。";
    if (status === 404 || low.includes("no such model") || low.includes("model not") || low.includes("not found"))
      return "接口地址或模型名不对（404）：请检查「设置 → Paper Outline」中的服务商、模型名与 API URL。";
    if (status === 0 || low.includes("networkerror") || low.includes("timeout") ||
        low.includes("timed out") || low.includes("offline") || low.includes("connection"))
      return "网络连接失败：请检查网络 / 代理，或 API 地址是否可访问。";
    if (status >= 500) return "服务商服务器出错（HTTP " + status + "），请稍后再试。";
    const snip = body.replace(/\s+/g, " ").slice(0, 160);
    return "调用失败" + (status ? "（HTTP " + status + "）" : "") + (snip ? "：" + snip : "");
  },

  // ── 工具函数 ────────────────────────────────────────────
  // 把 AI 返回的 JSON 文本解析成 outline 数组（容错）
  _parseOutline(raw) {
    if (!raw) return [];
    let txt = String(raw).trim();
    // 去掉可能的 ```json ``` 包裹
    txt = txt.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    try {
      const obj = JSON.parse(txt);
      if (Array.isArray(obj)) return obj;
      if (Array.isArray(obj.outline)) return obj.outline;
    } catch (e) {
      // 兜底：从文本里抠出第一个 { ... } 或 [ ... ]
      const m = txt.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
      if (m) {
        try {
          const obj = JSON.parse(m[0]);
          return Array.isArray(obj) ? obj : obj.outline || [];
        } catch (_) {}
      }
    }
    this.log("parseOutline 失败，原文：" + txt.slice(0, 300));
    return [];
  },

  // 按字符数把长文切块，尽量在换行处断开（钳制单块长度 [2000, 200000] 防死循环）
  _splitText(text, maxChars) {
    const str = String(text || "");
    const limit = Math.max(2000, Math.min(200000, parseInt(maxChars, 10) || 40000));
    if (str.length <= limit) return [str];
    const chunks = [];
    let i = 0;
    while (i < str.length) {
      let end = Math.min(i + limit, str.length);
      if (end < str.length) {
        const nl = str.lastIndexOf("\n", end);
        if (nl > i + limit * 0.5) end = nl;
      }
      if (end <= i) end = Math.min(i + limit, str.length);
      if (end <= i) break;
      chunks.push(str.slice(i, end));
      i = end;
    }
    return chunks;
  },

  // 并发池：limit 路并发执行 fn(item, index)，存在失败块时抛出明确错误，禁止静默返回残缺目录
  async _pool(items, limit, fn) {
    const results = new Array(items.length);
    const errors = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        try {
          results[idx] = await fn(items[idx], idx);
        } catch (e) {
          this.log("pool task error [" + idx + "]: " + e);
          errors.push({ idx, error: e });
        }
      }
    };
    const n = Math.max(1, Math.min(parseInt(limit, 10) || 1, items.length));
    await Promise.all(Array.from({ length: n }, worker));
    if (errors.length) {
      errors.sort((a, b) => a.idx - b.idx);
      if (errors.length === 1) throw errors[0].error;
      const firstMsg = (errors[0].error && errors[0].error.message) || String(errors[0].error);
      throw new Error("共 " + errors.length + "/" + items.length + " 个分块分析失败：" + firstMsg);
    }
    return results;
  },

  // Zotero 插件作用域的计时器不会随某个主窗口关闭而失效。
  _timerHost() {
    if (typeof globalThis.setTimeout === "function") return globalThis;
    try {
      return ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    } catch (e) {
      return Zotero.getMainWindow?.();
    }
  },

  _sleep(ms) {
    return new Promise((resolve) => {
      const host = this._timerHost();
      if (host?.setTimeout) host.setTimeout(resolve, ms);
      else resolve();
    });
  },

  // ════════════════════════════════════════════════════════════════
  //  整篇总结（新功能）：通读全文 → 一段概括性中文总结 → 存为子笔记
  // ════════════════════════════════════════════════════════════════

  // 取该条目最合适的 PDF（不弹选择框，供自动/总结用；多 PDF 取第一个）
  async _bestPdf(item) {
    const pdfs = this._pdfAttachments(item);
    if (pdfs.length) return pdfs[0];
    try {
      const a = await item.getBestAttachment();
      if (a && a.isPDFAttachment && a.isPDFAttachment()) return a;
    } catch (e) {}
    return null;
  },

  _hasReadablePdfText(text, pageCount) {
    const compact = String(text || "").replace(/\s+/g, "");
    const meaningful = compact.replace(
      /[^\p{L}\p{N}\u3400-\u9fff]/gu,
      ""
    );
    if (meaningful.length < 80) return false;
    const pages = parseInt(pageCount, 10) || 0;
    if (pages >= 3 && meaningful.length / pages < 35) return false;
    return true;
  },

  _confirmMineru(title, message, win = Zotero.getMainWindow()) {
    try {
      return Services.prompt.confirm(win, title, message);
    } catch (e) {
      try {
        return win.confirm(message);
      } catch (e2) {
        return false;
      }
    }
  },

  async _ensureMineruReady(opts) {
    const isAuto = opts && opts.context === "auto";
    const token = String(this.pref("mineruToken", "") || "").trim();
    if (!token) {
      if (isAuto) return null;
      const open = this._confirmMineru(
        "扫描 PDF 需要文字识别",
        "这份 PDF 没有可读取的文字，Paper Outline 需要先用 MinerU 识别页面内容，才能继续生成总结和目录。\n\n尚未设置 MinerU Token。是否现在打开设置？",
        opts?.reader?._window || opts?.win
      );
      if (open) await this.openSettings();
      throw new Error("扫描 PDF 需要先设置 MinerU Token。");
    }

    const status = this.getMineruTokenStatus({ token });
    if (status.state === "expired") {
      if (isAuto) return null;
      const open = this._confirmMineru(
        "MinerU Token 需要更新",
        "MinerU Token 有效期为 90 天，当前 Token 可能已到期。请重新创建后回到设置中替换。\n\n是否现在前往 MinerU？",
        opts?.reader?._window || opts?.win
      );
      if (open) this.openMineruTokenPage();
      throw new Error("MinerU Token 可能已到期，请重新创建并替换。");
    }

    const autoUpload =
      this.pref("mineruAutoUpload", false) === true ||
      String(this.pref("mineruAutoUpload", false)) === "true";
    if (!autoUpload) {
      if (isAuto) return null; // 自动入库未开启自动上传时静默跳过，严禁弹阻塞确认框
      const confirmed = this._confirmMineru(
        "上传扫描 PDF 进行识别",
        "这份 PDF 没有可读取的文字。继续后，当前 PDF 会发送至 MinerU 完成文字识别，识别结果将用于生成总结和目录。\n\n是否上传并继续？",
        opts?.reader?._window || opts?.win
      );
      if (!confirmed) throw new Error("已取消上传扫描 PDF。");
    }
    return token;
  },

  async _attachmentFilePath(att) {
    let path = "";
    try {
      path = att.getFilePath();
    } catch (e) {}
    if (!path) {
      try {
        path = await att.getFilePathAsync();
      } catch (e) {}
    }
    if (!path || !(await IOUtils.exists(path))) {
      throw new Error("找不到这份 PDF 的本地文件。");
    }
    return path;
  },

  _mineruUploadError(status, responseText) {
    const body = String(responseText || "");
    const codeMatch = body.match(/<Code>\s*([^<]+)\s*<\/Code>/i);
    const code = codeMatch ? codeMatch[1].trim() : "";
    if (status === 413 || code === "EntityTooLarge") {
      return "这份 PDF 超过 MinerU 当前允许的文件大小。";
    }
    if (code === "RequestTimeTooSkewed") {
      return "电脑时间与网络时间相差较大，请校准系统时间后重试。";
    }
    if (
      status === 403 ||
      code === "SignatureDoesNotMatch" ||
      code === "AccessDenied" ||
      code === "InvalidAccessKeyId"
    ) {
      return (
        "MinerU 未接受这次上传" +
        (status ? "（HTTP " + status + (code ? " / " + code : "") + "）" : "") +
        "，请重新发起；如果仍然失败，请检查网络或代理。"
      );
    }
    if (status === 400) {
      return (
        "MinerU 认为上传请求不完整" +
        (code ? "（" + code + "）" : "") +
        "，请重新发起。"
      );
    }
    if (status === 0) return "PDF 上传失败，请检查网络或代理后重试。";
    return (
      "PDF 上传失败" +
      (status ? "（HTTP " + status + (code ? " / " + code : "") + "）" : "") +
      "，请稍后重试。"
    );
  },

  async _uploadMineruFile(uploadUrl, path) {
    this._validateHttpsUrl(uploadUrl);
    const bytes = await IOUtils.read(path);
    // MinerU 的临时上传地址明确要求不要设置 Content-Type。
    // Zotero.HTTP.request() 会在有请求体时自动补上该请求头，因此这里直接使用原生 XHR。
    return await new Promise((resolve, reject) => {
      let xhr;
      try {
        xhr = new XMLHttpRequest({ mozAnon: true });
        xhr.mozBackgroundRequest = true;
        xhr.open("PUT", uploadUrl, true);
        xhr.responseType = "text";
        xhr.timeout = 10 * 60 * 1000;
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
            return;
          }
          const error = new Error(
            this._mineruUploadError(xhr.status, xhr.responseText)
          );
          error.status = xhr.status;
          reject(error);
        };
        xhr.onerror = () => {
          const error = new Error(
            this._mineruUploadError(xhr.status || 0, xhr.responseText)
          );
          error.status = xhr.status || 0;
          reject(error);
        };
        xhr.ontimeout = () => reject(new Error("PDF 上传超时，请检查网络后重试。"));
        xhr.onabort = () => reject(new Error("PDF 上传已取消。"));
        xhr.send(bytes);
      } catch (error) {
        reject(
          new Error(
            this._mineruUploadError(
              (xhr && xhr.status) || 0,
              (xhr && xhr.responseText) || (error && error.message)
            )
          )
        );
      }
    });
  },

  async _waitForMineruResult(batchID, token, onText) {
    const deadline = Date.now() + 20 * 60 * 1000;
    while (Date.now() < deadline) {
      const result = await this._mineruJSONRequest(
        "GET",
        this.MINERU_API_BASE + "/extract-results/batch/" + encodeURIComponent(batchID),
        {
          headers: this._mineruAuthHeaders(token),
          timeout: 60000,
        }
      );
      const tasks =
        (result.data && (result.data.extract_result || result.data.extract_results)) || [];
      const task = tasks[0];
      if (!task) {
        await this._sleep(3000);
        continue;
      }

      const state = String(task.state || task.status || "").toLowerCase();
      if (state === "done" || state === "success") {
        const zipUrl = task.full_zip_url || task.fullZipUrl;
        if (!zipUrl) throw new Error("MinerU 已完成识别，但没有返回可用结果。");
        return zipUrl;
      }
      if (state === "failed" || state === "error") {
        throw new Error(
          this._mineruErrorMessage(task.err_code, task.err_msg || task.error, 0)
        );
      }

      if (onText) {
        const progress = task.extract_progress || task.progress || {};
        const current =
          progress.extracted_pages || progress.current_page || progress.current || 0;
        const total = progress.total_pages || progress.total || 0;
        onText(
          current && total
            ? "MinerU 正在识别扫描页（" + current + "/" + total + "）…"
            : "MinerU 正在识别扫描页…"
        );
      }
      await this._sleep(3000);
    }
    throw new Error("MinerU 识别等待时间较长，请稍后重试。");
  },

  _localFile(path) {
    return Zotero.File.pathToFile(path);
  },

  _mineruBlockText(block) {
    if (block === null || block === undefined) return "";
    if (typeof block === "string" || typeof block === "number") return String(block);
    if (Array.isArray(block)) {
      return block
        .map((value) => this._mineruBlockText(value))
        .filter(Boolean)
        .join("\n");
    }

    const parts = [];
    const seen = new Set();
    const pushPart = (val) => {
      const s = String(val || "").trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        parts.push(s);
      }
    };

    for (const key of ["text", "content", "latex", "html"]) {
      if (typeof block[key] === "string" && block[key].trim()) {
        pushPart(block[key]);
      }
    }
    // 拼接 caption（标题/图注/表注）与 body/table_body/子块，避免丢弃表格或图片的正文或标题
    for (const key of [
      "caption",
      "img_caption",
      "table_caption",
      "table_body",
      "body",
      "blocks",
      "children",
      "para_blocks",
      "table_footnote",
      "img_footnote",
    ]) {
      if (block[key]) {
        const text = this._mineruBlockText(block[key]);
        if (text.trim()) pushPart(text);
      }
    }
    return parts.join("\n");
  },

  _mineruPagesFromContentList(content, fallbackText) {
    const pageMap = new Map();
    const MAX_PAGE_IDX = 5000;
    const visit = (value, inheritedPage) => {
      if (value === null || value === undefined) return;
      if (Array.isArray(value)) {
        for (const child of value) visit(child, inheritedPage);
        return;
      }
      if (typeof value !== "object") return;

      let page = value.page_idx;
      if (page === undefined || page === null) page = value.page_index;
      if (page === undefined || page === null) page = inheritedPage;
      if (page !== undefined && page !== null) {
        const index = parseInt(page, 10);
        if (Number.isFinite(index) && index >= 0 && index <= MAX_PAGE_IDX) {
          const text = this._mineruBlockText(value);
          if (text.trim()) {
            const list = pageMap.get(index) || [];
            list.push(text.trim());
            pageMap.set(index, list);
            return;
          }
        }
      }

      for (const key of ["pages", "blocks", "children", "para_blocks", "body"]) {
        if (value[key]) visit(value[key], page);
      }
    };
    visit(content, undefined);

    if (!pageMap.size) return fallbackText ? [String(fallbackText)] : [];
    const maxPage = Math.min(MAX_PAGE_IDX, Math.max(...pageMap.keys()));
    const pages = [];
    for (let index = 0; index <= maxPage; index++) {
      const values = pageMap.get(index) || [];
      pages.push([...new Set(values)].join("\n\n"));
    }
    return pages;
  },

  async _readMineruZip(arrayBuffer) {
    const maxZipBytes = this.MINERU_MAX_ZIP_BYTES || 100 * 1024 * 1024;
    const nonce = Date.now() + "-" + Math.random().toString(16).slice(2);
    const zipPath = PathUtils.join(PathUtils.tempDir, "paper-outline-mineru-" + nonce + ".zip");
    const extracted = [];
    let reader = null;
    try {
      const bytes =
        arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
      if (bytes.byteLength > maxZipBytes) {
        throw new Error("MinerU 返回的压缩包超过安全大小限制（100 MB）。");
      }
      await IOUtils.write(zipPath, bytes);
      reader = Components.classes["@mozilla.org/libjar/zip-reader;1"].createInstance(
        Components.interfaces.nsIZipReader
      );
      reader.open(this._localFile(zipPath));

      const entries = [];
      const enumeration = reader.findEntries("*");
      while (enumeration.hasMore()) entries.push(enumeration.getNext());
      const markdownEntry =
        entries.find((name) => /(^|\/)full\.md$/i.test(name)) ||
        entries.find((name) => /\.md$/i.test(name));
      const contentEntry =
        entries.find(
          (name) => /_content_list\.json$/i.test(name) && !/_content_list_v2\.json$/i.test(name)
        ) ||
        entries.find((name) => /_content_list_v2\.json$/i.test(name)) ||
        entries.find((name) => /content.*\.json$/i.test(name));

      if (!markdownEntry) throw new Error("MinerU 结果中没有找到识别后的正文。");
      let totalExtractedBytes = 0;
      const extractEntry = async (entry, suffix) => {
        if (!entry || /(?:^|[/\\])\.\.(?:$|[/\\])|^[/\\]/.test(entry)) {
          throw new Error("MinerU 压缩包包含非法文件路径。");
        }
        try {
          if (typeof reader.getEntry === "function") {
            const info = reader.getEntry(entry);
            const realSize = Number((info && info.realSize) || 0);
            if (realSize > maxZipBytes) {
              throw new Error("MinerU 压缩包单文件超出 100 MB 安全上限。");
            }
            if (totalExtractedBytes + realSize > maxZipBytes) {
              throw new Error("MinerU 压缩包总解压体积超出 100 MB 安全上限。");
            }
          }
        } catch (sizeErr) {
          if (sizeErr && /100 MB/.test(String(sizeErr.message || sizeErr))) throw sizeErr;
        }
        const target = PathUtils.join(
          PathUtils.tempDir,
          "paper-outline-mineru-" + nonce + suffix
        );
        reader.extract(entry, this._localFile(target));
        extracted.push(target);
        try {
          if (typeof IOUtils.stat === "function") {
            const st = await IOUtils.stat(target);
            const actualSize = Number((st && st.size) || 0);
            if (actualSize > maxZipBytes || totalExtractedBytes + actualSize > maxZipBytes) {
              throw new Error("MinerU 解压文件超出 100 MB 安全上限。");
            }
            totalExtractedBytes += actualSize;
          }
        } catch (statErr) {
          if (statErr && /100 MB/.test(String(statErr.message || statErr))) throw statErr;
        }
        return await IOUtils.readUTF8(target);
      };

      const markdown = await extractEntry(markdownEntry, ".md");
      let content = null;
      if (contentEntry) {
        try {
          content = JSON.parse(await extractEntry(contentEntry, ".json"));
        } catch (e) {
          this.log("parse MinerU content list: " + e);
        }
      }
      const pages = this._mineruPagesFromContentList(content, markdown);
      return { text: markdown, pages };
    } finally {
      try {
        if (reader) reader.close();
      } catch (e) {}
      for (const path of extracted) {
        try {
          await IOUtils.remove(path);
        } catch (e) {}
      }
      try {
        await IOUtils.remove(zipPath);
      } catch (e) {}
    }
  },

  _mineruDownloadBody(xhr) {
    try {
      if (xhr && xhr.response) {
        return new TextDecoder("utf-8").decode(new Uint8Array(xhr.response));
      }
    } catch (e) {}
    return "";
  },

  _mineruDownloadError(status, responseText) {
    const body = String(responseText || "");
    const codeMatch = body.match(/<Code>\s*([^<]+)\s*<\/Code>/i);
    const code = codeMatch ? codeMatch[1].trim() : "";
    const suffix =
      status || code
        ? "（" +
          (status ? "HTTP " + status : "") +
          (status && code ? " / " : "") +
          (code || "") +
          "）"
        : "";
    if (status === 401 || status === 403) {
      return "MinerU 识别结果链接已失效或被拒绝" + suffix + "，请重新生成。";
    }
    if (status === 404 || code === "NoSuchKey") {
      return "MinerU 识别结果已过期或不存在" + suffix + "，请重新生成。";
    }
    if (status === 429) {
      return "MinerU 结果下载请求较多" + suffix + "，请稍后重试。";
    }
    if (status >= 500) {
      return "MinerU 结果服务器暂时不可用" + suffix + "，请稍后重试。";
    }
    if (status === 0) {
      return "无法连接 MinerU 结果服务器，请检查网络或代理后重试。";
    }
    return "识别结果下载失败" + suffix + "，请稍后重试。";
  },

  _downloadMineruBytes(zipUrl) {
    this._validateHttpsUrl(zipUrl);
    // 结果位于 MinerU CDN。使用匿名原生 XHR，避免携带 Zotero 的 Cookie 或附加请求头。
    return new Promise((resolve, reject) => {
      let xhr;
      const fail = (status, message, retryable) => {
        const error = new Error(
          message || this._mineruDownloadError(status, this._mineruDownloadBody(xhr))
        );
        error.status = status || 0;
        error.retryable = !!retryable;
        reject(error);
      };
      try {
        xhr = new XMLHttpRequest({ mozAnon: true });
        xhr.mozBackgroundRequest = true;
        xhr.open("GET", zipUrl, true);
        xhr.responseType = "arraybuffer";
        xhr.timeout = 10 * 60 * 1000;
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300 && xhr.response) {
            resolve(xhr.response);
            return;
          }
          const retryable =
            xhr.status === 0 ||
            xhr.status === 408 ||
            xhr.status === 429 ||
            xhr.status >= 500;
          fail(xhr.status, "", retryable);
        };
        xhr.onerror = () => fail(xhr.status || 0, "", true);
        xhr.ontimeout = () =>
          fail(0, "MinerU 识别结果下载超时，请检查网络后重试。", true);
        xhr.onabort = () => fail(0, "MinerU 识别结果下载已取消。", false);
        xhr.send();
      } catch (error) {
        fail(
          (xhr && xhr.status) || 0,
          this._mineruDownloadError(
            (xhr && xhr.status) || 0,
            (error && error.message) || ""
          ),
          true
        );
      }
    });
  },

  async _downloadMineruResult(zipUrl, onText) {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const data = await this._downloadMineruBytes(zipUrl);
        if (!data || !data.byteLength) {
          throw new Error("MinerU 返回了空的识别结果，请重新生成。");
        }
        return await this._readMineruZip(data);
      } catch (error) {
        lastError = error;
        if (!error.retryable || attempt >= 3) break;
        if (onText) {
          onText("MinerU 结果暂时无法取回，正在重试（" + attempt + "/2）…");
        }
        await this._sleep(attempt * 2000);
      }
    }
    throw lastError || new Error("识别结果下载失败，请稍后重试。");
  },

  _mineruCacheDir() {
    try {
      return PathUtils.join(Zotero.DataDirectory.dir, "paper-outline-mineru-cache");
    } catch (e) {
      return null;
    }
  },

  _mineruCacheFile(cacheKey) {
    const dir = this._mineruCacheDir();
    if (!dir) return null;
    const safe = String(cacheKey || "item").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    return PathUtils.join(dir, safe + ".json");
  },

  async _readMineruDiskCache(cacheKey) {
    try {
      const file = this._mineruCacheFile(cacheKey);
      if (!file || typeof IOUtils === "undefined" || !(await IOUtils.exists(file))) return null;
      const parsed = JSON.parse(await IOUtils.readUTF8(file));
      if (parsed && typeof parsed.text === "string" && parsed.text.trim()) {
        return {
          text: parsed.text,
          pages: Array.isArray(parsed.pages) ? parsed.pages : null,
        };
      }
    } catch (e) {
      this.log("readMineruDiskCache: " + e);
    }
    return null;
  },

  async _writeMineruDiskCache(cacheKey, result) {
    try {
      const dir = this._mineruCacheDir();
      const file = this._mineruCacheFile(cacheKey);
      if (!dir || !file || typeof IOUtils === "undefined") return;
      if (typeof IOUtils.makeDirectory === "function") {
        await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      }
      const data = JSON.stringify({
        text: result.text,
        pages: result.pages || null,
        savedAt: Date.now(),
      });
      await IOUtils.writeUTF8(file, data, { tmpPath: file + ".tmp" });
    } catch (e) {
      this.log("writeMineruDiskCache: " + e);
    }
  },

  async clearMineruCacheUI(ownerWindow) {
    try {
      const win = ownerWindow || Zotero.getMainWindow();
      const memCount = this._mineruTextCache ? this._mineruTextCache.size : 0;
      let diskFiles = [];
      const dir = this._mineruCacheDir();
      if (dir && typeof IOUtils !== "undefined" && (await IOUtils.exists(dir))) {
        try {
          if (typeof IOUtils.getChildren === "function") {
            diskFiles = await IOUtils.getChildren(dir);
          }
        } catch (e) {}
      }
      const total = Math.max(memCount, diskFiles.length);
      if (!win || win.closed) return;
      if (!total) {
        win.alert("当前没有已缓存的 MinerU 识别结果。");
        return;
      }
      if (!win.confirm("已缓存 " + total + " 份扫描 PDF 的 MinerU 识别结果，确认全部清空？")) {
        return;
      }
      if (this._mineruTextCache) this._mineruTextCache.clear();
      if (dir && typeof IOUtils !== "undefined" && (await IOUtils.exists(dir))) {
        try {
          await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
        } catch (e) {
          for (const f of diskFiles) {
            try { await IOUtils.remove(f, { ignoreAbsent: true }); } catch (e2) {}
          }
        }
      }
      if (!win.closed) win.alert("已清空 " + total + " 份 MinerU 识别缓存。");
    } catch (e) {
      this.log("clearMineruCacheUI: " + e);
    }
  },

  _detectMineruLanguage(att) {
    try {
      const parent = (att && att.parentItem) || att;
      const lang =
        parent && typeof parent.getField === "function"
          ? String(parent.getField("language") || "").trim().toLowerCase()
          : "";
      if (lang) {
        if (/^(?:en|eng|english)\b/.test(lang)) return "en";
        if (/^(?:zh|cn|chs|cht|chinese)\b|中文|汉语/.test(lang)) return "ch";
      }
      const title =
        parent && typeof parent.getField === "function"
          ? String(parent.getField("title") || "")
          : "";
      if (/[\u3400-\u9fff]/.test(title)) return "ch";
      if (/[a-z]{4,}/i.test(title)) return "en";
    } catch (e) {}
    return "ch";
  },

  async _recognizeWithMineru(att, opts) {
    opts = opts || {};
    if (!this._mineruTextCache) this._mineruTextCache = new Map();
    if (!this._mineruInFlight) this._mineruInFlight = new Map();
    const cacheKey = this._itemCacheKey(att);
    if (this._mineruTextCache.has(cacheKey)) {
      return this._mineruTextCache.get(cacheKey);
    }
    const diskCached = await this._readMineruDiskCache(cacheKey);
    if (diskCached) {
      this._mineruTextCache.set(cacheKey, diskCached);
      return diskCached;
    }
    if (this._mineruInFlight.has(cacheKey)) {
      return await this._mineruInFlight.get(cacheKey);
    }

    const token = await this._ensureMineruReady(opts);
    if (!token) {
      return { text: "", pages: null, skipped: true };
    }

    const run = (async () => {
      const path = await this._attachmentFilePath(att);
      try {
        if (typeof IOUtils !== "undefined" && typeof IOUtils.stat === "function") {
          const st = await IOUtils.stat(path);
          const maxBytes = this.MINERU_MAX_UPLOAD_BYTES || 200 * 1024 * 1024;
          if (st && st.size > maxBytes) {
            throw new Error("这份 PDF 超过 200 MB，超出 MinerU 当前允许的文件大小。");
          }
        }
      } catch (sizeErr) {
        if (sizeErr && /200 MB/.test(String(sizeErr.message || sizeErr))) throw sizeErr;
      }

      const filename =
        att.attachmentFilename ||
        (typeof PathUtils.filename === "function" ? PathUtils.filename(path) : "paper.pdf");
      const language = this._detectMineruLanguage(att);
      if (opts.onText) opts.onText("正在准备扫描 PDF…");
      const created = await this._mineruJSONRequest(
        "POST",
        this.MINERU_API_BASE + "/file-urls/batch",
        {
          headers: Object.assign(
            { "Content-Type": "application/json" },
            this._mineruAuthHeaders(token)
          ),
          body: JSON.stringify({
            files: [
              {
                name: filename,
                data_id: cacheKey,
                is_ocr: true,
              },
            ],
            model_version: "vlm",
            enable_formula: true,
            enable_table: true,
            language,
          }),
          timeout: 60000,
        }
      );
      const data = created.data || {};
      const batchID = data.batch_id || data.batchId;
      const uploadUrls = data.file_urls || data.fileUrls || [];
      const uploadUrl =
        (uploadUrls[0] && (uploadUrls[0].url || uploadUrls[0].file_url)) || uploadUrls[0];
      if (!batchID || !uploadUrl) {
        throw new Error("MinerU 没有返回上传地址，请稍后重试。");
      }

      if (opts.onText) opts.onText("正在上传扫描 PDF 至 MinerU…");
      await this._uploadMineruFile(uploadUrl, path);
      const zipUrl = await this._waitForMineruResult(batchID, token, opts.onText);
      if (opts.onText) opts.onText("正在读取识别结果…");
      const result = await this._downloadMineruResult(zipUrl, opts.onText);
      if (!result.text || !result.text.trim()) {
        throw new Error("MinerU 已完成识别，但没有识别出可用文字。");
      }
      this._mineruTextCache.set(cacheKey, result);
      await this._writeMineruDiskCache(cacheKey, result);
      return result;
    })();

    this._mineruInFlight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this._mineruInFlight.delete(cacheKey);
    }
  },

  async _getTextBundleForItem(att, opts) {
    opts = opts || {};
    if (!att) return { text: "", pages: null, source: "empty" };
    try {
      const pages = await this._getWorkerPages(att);
      if (pages && pages.length) {
        const t = pages.join("\n");
        if (this._hasReadablePdfText(t, pages.length)) {
          return { text: t, pages, source: "local" };
        }
      }
    } catch (e) {}
    try {
      const t = (await att.attachmentText) || "";
      if (this._hasReadablePdfText(t)) {
        return { text: t, pages: null, source: "local" };
      }
    } catch (e) {}
    if (opts.allowOCR === false) return { text: "", pages: null, source: "empty" };
    const recognized = await this._recognizeWithMineru(att, opts);
    if (recognized && recognized.skipped) {
      return { text: "", pages: null, source: "skipped" };
    }
    return {
      text: recognized.text,
      pages: recognized.pages,
      source: "mineru",
    };
  },

  // 取附件全文：优先读取 PDF 自带文字；扫描件按设置交给 MinerU 识别。
  async _getFullTextForItem(att, opts) {
    const bundle = await this._getTextBundleForItem(att, opts);
    return bundle.text || "";
  },

  // 总结只喂有效长度；真正超限时等距抽取全文，避免方法、结果等中段全部丢失。
  _textForSummary(fullText, maxChars) {
    const t = String(fullText || "");
    const limit = Math.max(1, Math.floor(maxChars || this.SUMMARY_FALLBACK_MAX_CHARS));
    if (t.length <= limit) return t;

    const segmentCount = 5;
    const marker = "\n\n……（超出当前模型上下文，已等距省略部分原文）……\n\n";
    const contentBudget = Math.max(segmentCount, limit - marker.length * (segmentCount - 1));
    const segmentLength = Math.max(1, Math.floor(contentBudget / segmentCount));
    const lastStart = Math.max(0, t.length - segmentLength);
    const parts = [];
    for (let i = 0; i < segmentCount; i++) {
      const start = i === segmentCount - 1
        ? lastStart
        : Math.floor((lastStart * i) / (segmentCount - 1));
      parts.push(t.slice(start, start + segmentLength));
    }
    return parts.join(marker).slice(0, limit);
  },

  // 裁掉正文后半段（>55%）出现的文末参考文献表，节省上下文与 token 消耗。
  _stripReferencesForAI(text) {
    const s = String(text || "");
    if (s.length < 400) return s;
    const minOffset = Math.floor(s.length * 0.55);
    const re =
      /(?:^|\n)[ \t]*(?:#{1,4}[ \t]+|\*{2})?(?:(?:\d+(?:\.\d+)*|[IVX]+|[一二三四五六七八九十]+)[.、．)\s]+)?(?:References|Bibliography|Works\s+Cited|Literature\s+Cited|参\s*考\s*文\s*献|引\s*用\s*文\s*献|主要参考文献)(?:\*{2})?[ \t]*(?=\n|$)/gi;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index >= minOffset) {
        return s.slice(0, m.index).trimEnd();
      }
    }
    return s;
  },

  _formatItemMetadata(item) {
    const getField = (field, ...args) => {
      try {
        return item && typeof item.getField === "function"
          ? String(item.getField(field, ...args) || "").trim()
          : "";
      } catch (e) {
        return "";
      }
    };
    const lines = [];
    const title = getField("title");
    lines.push("论文标题：" + title);

    let authors = "";
    try {
      if (item && typeof item.getCreators === "function") {
        const creators = item.getCreators() || [];
        const names = creators
          .map((c) => {
            if (!c) return "";
            if (c.name) return String(c.name).trim();
            return [c.lastName, c.firstName].filter(Boolean).join(", ").trim();
          })
          .filter(Boolean);
        if (names.length) {
          authors = names.slice(0, 6).join("；") + (names.length > 6 ? " 等" : "");
        }
      }
    } catch (e) {}
    if (!authors) authors = getField("firstCreator") || String((item && item.firstCreator) || "").trim();
    if (authors) lines.push("作者：" + authors);

    const rawDate = getField("date", true, true) || getField("date");
    const yearMatch = rawDate.match(/(?:^|\D)((?:1[5-9]|20|21)\d{2})(?=\D|$)/);
    if (yearMatch && yearMatch[1] !== "0000") lines.push("年份：" + yearMatch[1]);

    const pub =
      getField("publicationTitle") ||
      getField("bookTitle") ||
      getField("proceedingsTitle") ||
      getField("university");
    if (pub) lines.push("刊物/出处：" + pub);

    const abs = getField("abstractNote");
    if (abs) lines.push("摘要：" + abs.slice(0, 800));

    return lines.join("\n") + "\n\n论文全文：\n\n";
  },

  _resolveSummaryPrompt() {
    const presetKey = String(this.pref("summaryPreset", "humanities") || "humanities").trim();
    const presetPrompt =
      (this.SUMMARY_PROMPT_PRESETS && this.SUMMARY_PROMPT_PRESETS[presetKey]) ||
      this.SUMMARY_PROMPT;
    const stored = this._normalizePromptText(
      Zotero.Prefs.get("extensions.paperoutline.summaryPrompt", true)
    );
    if (!stored) return presetPrompt;
    // 若用户未手动改写（仍等于默认、任一内置预设或历史官方默认词），按当前选定的 summaryPreset 生效
    const builtIns = Object.values(this.SUMMARY_PROMPT_PRESETS || {}).map((p) =>
      this._normalizePromptText(p)
    );
    if (
      stored === this._normalizePromptText(this.SUMMARY_PROMPT) ||
      builtIns.includes(stored) ||
      this._isLegacySummaryPrompt(stored)
    ) {
      return presetPrompt;
    }
    return stored;
  },

  // 生成整篇总结文本（opts.fullText 已有则复用，避免重复抽取；opts.att 指定 PDF；opts.meta 接收实际执行模型信息）
  async generateSummary(item, onText, opts) {
    opts = opts || {};
    let full = opts.fullText;
    if (!full) {
      const att = opts.att || (await this._bestPdf(item));
      if (!att || !att.isPDFAttachment()) throw new Error("没有可用的 PDF 附件");
      if (onText) onText("取 PDF 全文…");
      full = await this._getFullTextForItem(att, {
        context: opts.context || "manual",
        win: opts.win, reader: opts.reader,
        onText,
      });
    }
    if (!full || !full.trim()) throw new Error("没有识别出可用的论文文字。");
    if (this.pref("trimReferences", true) !== false) {
      full = this._stripReferencesForAI(full);
    }
    const sys = this._resolveSummaryPrompt();
    const titlePrefix = this._formatItemMetadata(item);
    const config = opts.config || (await this._prepareAI());
    const maxChars = this._summaryInputLimit(config, sys, titlePrefix);
    const text = this._textForSummary(full, maxChars);
    if (onText) onText("AI 总结中…");
    const callMeta = {};
    const out = await this.callAI(sys, titlePrefix + text, {
      json: false,
      task: "summary",
      config,
      meta: callMeta,
    });
    const finalModel = String(callMeta.model || config.model || "").trim();
    const metaOut = {
      provider: callMeta.provider || config.provider || "",
      providerLabel: callMeta.providerLabel || config.label || "",
      requestedModel: callMeta.requestedModel || config.model || "",
      model: finalModel,
    };
    this._lastSummaryMeta = metaOut;
    if (opts.meta && typeof opts.meta === "object") {
      Object.assign(opts.meta, metaOut);
    }
    const summary = String(out || "").trim();
    if (!summary) throw new Error("AI 未返回总结内容");
    return summary;
  },

  // 拼装总结笔记 HTML（含 SUMMARY_MARKER 供去重识别，并可选记录实际模型名）。总结正文走轻量 Markdown→HTML。
  _renderSummaryNote(title, summary, meta) {
    const esc = (s) => this._escapeHtml(s);
    const modelName = String(
      (meta && typeof meta === "object" ? meta.model : meta) || ""
    ).trim();
    const markerText = modelName
      ? `${this.SUMMARY_MARKER} · 模型：${modelName}`
      : this.SUMMARY_MARKER;
    return (
      `<h1>📝 ${esc(title)} — AI 总结</h1>` +
      `<p style="color:#888"><i>${esc(markerText)}</i></p>` +
      this._mdToNoteHtml(summary)
    );
  },

  // Markdown→HTML（供总结笔记用）：支持标题、表格、引用块、围栏代码块、行内代码、加粗、斜体、分割线与嵌套列表。
  // 先转义 HTML 实体，再在转义后的文本上套标记，安全覆盖 AI 的常见 Markdown 输出。
  _mdToNoteHtml(md) {
    const esc = (s) => this._escapeHtml(s);
    const inline = (s) => {
      const codeTokens = [];
      let text = String(s || "").replace(/`([^`\n]+)`/g, (_, code) => {
        const idx = codeTokens.length;
        codeTokens.push(
          '<code style="background:rgba(127,127,127,.14);padding:1px 4px;border-radius:3px;">' +
            esc(code) +
            "</code>"
        );
        return "\x00CODE" + idx + "\x00";
      });
      text = esc(text)
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
      return text.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codeTokens[parseInt(idx, 10)] || "");
    };

    const parseTableCells = (line) => {
      let s = line.trim();
      if (s.startsWith("|")) s = s.slice(1);
      if (s.endsWith("|")) s = s.slice(0, -1);
      return s.split("|").map((c) => c.trim());
    };
    const isTableSep = (line) =>
      /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim());

    const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    const listStack = []; // [{ type: "ul"|"ol", indent: number }]
    let inQuote = false;
    let inCode = false;
    let codeBuf = [];

    const closeListsTo = (minIndent) => {
      while (listStack.length && listStack[listStack.length - 1].indent >= minIndent) {
        const top = listStack.pop();
        out.push("</" + top.type + ">");
      }
    };
    const closeAllLists = () => closeListsTo(-1);
    const closeQuote = () => {
      if (inQuote) {
        out.push("</blockquote>");
        inQuote = false;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const trimmed = raw.trim();

      // 围栏代码块
      if (/^```/.test(trimmed)) {
        if (!inCode) {
          closeAllLists();
          closeQuote();
          inCode = true;
          codeBuf = [];
        } else {
          out.push(
            '<pre style="background:rgba(127,127,127,.1);padding:8px 10px;border-radius:6px;overflow-x:auto;"><code>' +
              esc(codeBuf.join("\n")) +
              "</code></pre>"
          );
          inCode = false;
          codeBuf = [];
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(raw);
        continue;
      }

      if (!trimmed) {
        closeAllLists();
        closeQuote();
        continue;
      }

      // 分割线
      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        closeAllLists();
        closeQuote();
        out.push("<hr/>");
        continue;
      }

      // Markdown 表格（表头行 + 分隔行 + 数据行）
      if (
        trimmed.includes("|") &&
        i + 1 < lines.length &&
        isTableSep(lines[i + 1])
      ) {
        closeAllLists();
        closeQuote();
        const headers = parseTableCells(trimmed);
        i += 1; // 跳过分隔行
        const bodyRows = [];
        while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes("|")) {
          i += 1;
          bodyRows.push(parseTableCells(lines[i]));
        }
        const cellStyle = 'style="border:1px solid rgba(127,127,127,.35);padding:4px 8px;text-align:left;"';
        let tbl = '<table style="border-collapse:collapse;width:100%;margin:8px 0;"><thead><tr>';
        for (const h of headers) tbl += "<th " + cellStyle + ">" + inline(h) + "</th>";
        tbl += "</tr></thead>";
        if (bodyRows.length) {
          tbl += "<tbody>";
          for (const r of bodyRows) {
            tbl += "<tr>";
            for (let c = 0; c < Math.max(headers.length, r.length); c++) {
              tbl += "<td " + cellStyle + ">" + inline(r[c] || "") + "</td>";
            }
            tbl += "</tr>";
          }
          tbl += "</tbody>";
        }
        tbl += "</table>";
        out.push(tbl);
        continue;
      }

      // 引用块 >
      let m;
      if ((m = trimmed.match(/^>\s?(.*)$/))) {
        closeAllLists();
        if (!inQuote) {
          out.push('<blockquote style="border-left:3px solid #999;margin:6px 0;padding:2px 10px;opacity:.9;">');
          inQuote = true;
        }
        out.push("<p style=\"margin:2px 0;\">" + inline(m[1]) + "</p>");
        continue;
      }
      closeQuote();

      // 标题
      if ((m = trimmed.match(/^(#{1,6})\s+(.*)$/))) {
        closeAllLists();
        // # → h2，## → h3，### 及更深 → h4（笔记标题已占 h1）。
        // 显式字号 + 下限 14px：避免深层标题用默认 h4/h5/h6 渲染得比正文还小、视觉骤降。
        const lvl = Math.min(4, m[1].length + 1);
        const size = { 2: "17px", 3: "15px", 4: "14px" }[lvl];
        const weight = lvl >= 4 ? "600" : "700";
        out.push(
          "<h" + lvl + ' style="font-size:' + size + ";font-weight:" + weight + ';margin:12px 0 4px;">' +
            inline(m[2]) +
            "</h" + lvl + ">"
        );
        continue;
      }

      // 有序 / 无序列表（支持缩进嵌套）
      const leadingSpaces = raw.replace(/\t/g, "  ").match(/^ */)[0].length;
      const ulMatch = trimmed.match(/^(?:[-*+]|•|·)\s+(.*)$/);
      const olMatch = !ulMatch && trimmed.match(/^\d+[.、)]\s+(.*)$/);
      if (ulMatch || olMatch) {
        const listType = ulMatch ? "ul" : "ol";
        const content = (ulMatch || olMatch)[1];
        const indent = Math.floor(leadingSpaces / 2);
        while (listStack.length && listStack[listStack.length - 1].indent > indent) {
          out.push("</" + listStack.pop().type + ">");
        }
        if (
          !listStack.length ||
          listStack[listStack.length - 1].indent < indent ||
          listStack[listStack.length - 1].type !== listType
        ) {
          if (listStack.length && listStack[listStack.length - 1].indent === indent) {
            out.push("</" + listStack.pop().type + ">");
          }
          out.push("<" + listType + ">");
          listStack.push({ type: listType, indent });
        }
        out.push("<li>" + inline(content) + "</li>");
        continue;
      }

      closeAllLists();
      out.push("<p>" + inline(trimmed) + "</p>");
    }

    if (inCode && codeBuf.length) {
      out.push(
        '<pre style="background:rgba(127,127,127,.1);padding:8px 10px;border-radius:6px;overflow-x:auto;"><code>' +
          esc(codeBuf.join("\n")) +
          "</code></pre>"
      );
    }
    closeAllLists();
    closeQuote();
    return out.join("") || "<p>" + esc(md) + "</p>";
  },

  // 查该条目下是否已有本插件生成的总结笔记（按 SUMMARY_MARKER）
  _findSummaryNote(item) {
    try {
      const ids = item.getNotes ? item.getNotes() : [];
      for (const id of ids) {
        const n = Zotero.Items.get(id);
        const html = n && n.getNote ? n.getNote() : "";
        if (html && html.indexOf(this.SUMMARY_MARKER) >= 0) return n;
      }
    } catch (e) {
      this.log("_findSummaryNote: " + e);
    }
    return null;
  },

  // 写入/更新总结子笔记。opts.force=true：已存在则覆盖（手动重做）；否则已存在就跳过（自动）
  async _saveSummaryNote(item, summary, opts) {
    if (this._shuttingDown) return;
    opts = opts || {};
    const existing = this._findSummaryNote(item);
    if (existing && !opts.force) return existing;
    const html = this._renderSummaryNote(
      item.getField("title") || "未命名文献",
      summary,
      opts.meta || opts.model
    );
    if (existing) {
      existing.setNote(html);
      await existing.saveTx();
      return existing;
    }
    const note = new Zotero.Item("note");
    note.libraryID = item.libraryID;
    note.parentID = item.id;
    note.setNote(html);
    await note.saveTx();
    return note;
  },

  // 菜单入口：对选中条目生成整篇总结并存笔记（手动：已有则覆盖）
  async runSummaryOnSelected(event, context) {
    const win = this._commandWindow(event, context);
    const items = this._selectedRegularItems(this._selectedItems(win, context));
    if (!items.length) {
      if (win) win.alert("请先选中至少一篇文献条目。");
      return;
    }
    if (!this._hasRequiredAIKey()) {
      if (win) win.alert("尚未填写 API Key。请到 设置 → Paper Outline 里填写。");
      return;
    }
    const pw = new Zotero.ProgressWindow({ window: win, closeOnClick: false });
    pw.changeHeadline("Paper Outline · 整篇总结");
    pw.show();
    let ok = 0;
    for (const item of items) {
      if (this._shuttingDown) return;
      const line = new pw.ItemProgress(
        item.getImageSrc?.() || "",
        (item.getField("title") || "(无标题)").slice(0, 40) + " …"
      );
      try {
        const meta = {};
        const summary = await this.generateSummary(item, (t) => line.setText(t), { meta, win });
        if (this._shuttingDown) return;
        await this._saveSummaryNote(item, summary, { force: true, meta });
        line.setText("已写入总结笔记");
        line.setProgress(100);
        ok++;
      } catch (e) {
        this.log("summary error: " + e);
        line.setError();
        line.setText("失败：" + String(e).slice(0, 80));
      }
    }
    pw.addDescription(`完成 ${ok}/${items.length}`);
    pw.startCloseTimer(4000);
  },

  // ── 自动模式下生成目录（无 reader）：复用已抽取的 bundle（若有）→ AI → 补页码 → 缓存 ──
  async _buildOutlineAuto(item, att, onText, preExtractedBundle) {
    const bundle =
      preExtractedBundle ||
      (await this._getTextBundleForItem(att, {
        context: "auto",
        onText,
      }));
    const pages = bundle && bundle.pages;
    const pagedText =
      pages && pages.length
        ? pages.map((t, i) => `\n\n===== 第 ${i + 1} 页 =====\n` + t).join("")
        : null;
    const key = this._itemCacheKey(att);
    if (this._outlineJobs.has(key) || this._cachedOutline(item, att)) return null;
    return this.generateOutline(item, onText, {
      pagedText,
      pages,
      fullText: bundle && bundle.text,
      att,
      context: "auto",
    });
  },

  // ════════════════════════════════════════════════════════════════
  //  入库自动处理：监听条目 add 事件 → 队列限流 → 自动总结 / 目录
  // ════════════════════════════════════════════════════════════════
  _notifierID: null,
  _autoQueue: [],
  _autoSet: null,
  _autoRunning: false,

  _autoOutlineOn() {
    return this.pref("autoOutline", true) !== false;
  },
  _autoSummaryOn() {
    return this.pref("autoSummary", true) !== false;
  },

  registerAutoObserver() {
    try {
      if (this._notifierID) return;
      const self = this;
      this._notifierID = Zotero.Notifier.registerObserver(
        {
          notify(event, type, ids, extraData) {
            try {
              self._onNotify(event, type, ids);
            } catch (e) {
              self.log("notify: " + e);
            }
          },
        },
        ["item"],
        "paperoutline-auto"
      );
      this.log("auto observer registered");
    } catch (e) {
      this.log("registerAutoObserver: " + e);
    }
  },

  unregisterAutoObserver() {
    try {
      if (this._notifierID) {
        Zotero.Notifier.unregisterObserver(this._notifierID);
        this._notifierID = null;
      }
    } catch (e) {
      this.log("unregisterAutoObserver: " + e);
    }
    this._autoQueue = [];
    if (this._autoSet) this._autoSet.clear();
  },

  unregisterAuto() {
    this._shuttingDown = true;
    this.unregisterAutoObserver();
  },

  // 仅在 PDF 附件被新增时触发（→ 其父文献条目）。覆盖浏览器抓取 / 拖入 PDF / 按 DOI 添加等。
  _onNotify(event, type, ids) {
    if (this._shuttingDown) return;
    if (event !== "add") return;
    if (!this._autoOutlineOn() && !this._autoSummaryOn()) return; // 两个开关都关 = 不监听
    if (!this._hasRequiredAIKey()) return; // 当前服务商没配 Key 不打扰
    const parents = new Set();
    for (const id of ids || []) {
      try {
        const it = Zotero.Items.get(id);
        if (!it || (it.isFeedItem && it.isFeedItem())) continue; // 跳过 RSS feed 条目
        if (it.isPDFAttachment && it.isPDFAttachment() && it.parentItemID) {
          const p = Zotero.Items.get(it.parentItemID);
          if (p && p.isRegularItem && p.isRegularItem()) parents.add(p.id);
        }
      } catch (e) {}
    }
    for (const pid of parents) this._enqueueAuto(pid);
  },

  _enqueueAuto(itemID) {
    if (this._shuttingDown) return;
    if (!this._autoSet) this._autoSet = new Set();
    if (this._autoSet.has(itemID)) return;
    this._autoSet.add(itemID);
    this._autoQueue.push(itemID);
    this._drainAuto();
  },

  // 顺序处理队列（一次一篇 + 篇间停顿），避免批量导入时并发狂刷 API
  async _drainAuto() {
    if (this._autoRunning) return;
    this._autoRunning = true;
    try {
      while (this._autoQueue.length && !this._shuttingDown) {
        const id = this._autoQueue.shift();
        try {
          await this._autoProcess(id);
        } catch (e) {
          this.log("auto process " + id + ": " + e);
        }
        if (this._autoSet) this._autoSet.delete(id);
        if (this._shuttingDown) break;
        await this._sleep(1200);
      }
    } finally {
      this._autoRunning = false;
    }
  },

  async _autoProcess(itemID) {
    if (this._shuttingDown) return;
    const item = Zotero.Items.get(itemID);
    if (!item || !item.isRegularItem()) return;
    const wantOutline = this._autoOutlineOn();
    const wantSummary = this._autoSummaryOn();
    if (!wantOutline && !wantSummary) return;
    if (!this._hasRequiredAIKey()) return;

    // 先检查总结笔记与目录缓存是否均已存在，已存在直接跳过，避免浪费 PDF 解析与 OCR
    const needSummary = wantSummary && !this._findSummaryNote(item);
    const att = await this._bestPdf(item);
    const needOutline = wantOutline && att && !this._cachedOutline(item, att);
    if (!att || (!needSummary && !needOutline)) return;

    // 等正文就绪：刚入库时文件可能还在写入/抽取，重试几次；单次抽取 bundle 供总结与目录共用
    let bundle = null;
    for (let i = 0; i < 4; i++) {
      if (this._shuttingDown) return;
      bundle = await this._getTextBundleForItem(att, { allowOCR: false });
      if (bundle && bundle.text && bundle.text.trim()) break;
      await this._sleep(3000);
    }
    if (!bundle || !bundle.text || !bundle.text.trim()) {
      if (this._shuttingDown) return;
      bundle = await this._getTextBundleForItem(att, { context: "auto" });
    }
    if (!bundle || !bundle.text || !bundle.text.trim()) return;

    const did = [];
    if (needSummary && !this._shuttingDown) {
      try {
        const meta = {};
        const summary = await this.generateSummary(item, null, {
          att,
          fullText: bundle.text,
          context: "auto",
          meta,
        });
        if (this._shuttingDown) return;
        await this._saveSummaryNote(item, summary, { meta });
        did.push("总结");
      } catch (e) {
        this.log("auto summary " + item.key + ": " + e);
      }
    }
    if (needOutline && !this._shuttingDown) {
      try {
        const o = await this._buildOutlineAuto(item, att, null, bundle);
        if (o && o.length) did.push("目录");
      } catch (e) {
        this.log("auto outline " + item.key + ": " + e);
      }
    }
    if (did.length) this._autoToast(item, did);
  },

  _autoToast(item, did) {
    try {
      const pw = new Zotero.ProgressWindow();
      pw.changeHeadline("Paper Outline · 自动");
      const ip = new pw.ItemProgress(
        item.getImageSrc?.() || "",
        (item.getField("title") || "").slice(0, 32)
      );
      ip.setProgress(100);
      pw.show();
      pw.addDescription("已生成：" + did.join(" + "));
      pw.startCloseTimer(3500);
    } catch (e) {}
  },

  // ════════════════════════════════════════════════════════════════
  //  去除文字空格 —— 中文 PDF 复制后字间空格清理，纯规则、不用 AI
  //  阅读器工具栏放一个「粉色小猫」图标：点它 = 读剪贴板 → 清理 → 写回
  //  开关在「设置 → 高级选项 → 去除文字空格」，默认开（帮助里全称含「（小崔定制）」）
  // ════════════════════════════════════════════════════════════════
  DESPACE_BTN_ID: "paper-outline-despace-btn",
  ANNOT_BTN_ID: "paper-outline-despace-annot-bar",
  READER_INFO_ID: "paper-outline-reader-info",
  READER_INFO_COPY_ID: "paper-outline-reader-info-copy",
  READER_PDF_COPY_ID: "paper-outline-reader-pdf-copy",

  // 读取当前 PDF 对应条目的「题名 - 作者 - 年份」，与 Zotero 标签页提示信息保持一致。
  _getReaderInfoText(reader) {
    try {
      const att = this._getReaderAttachment(reader);
      const item = (att && att.parentItem) || att;
      if (!item) return "";
      const getField = (field, ...args) => {
        try {
          return typeof item.getField === "function" ? item.getField(field, ...args) : "";
        } catch (e) {
          return "";
        }
      };
      const tidy = (value) => String(value || "").replace(/\s+/g, " ").trim();
      let title = tidy(getField("title"));
      if (!title && typeof item.getDisplayTitle === "function") {
        try { title = tidy(item.getDisplayTitle()); } catch (e) {}
      }
      const creator = tidy(getField("firstCreator") || item.firstCreator);
      const date = tidy(getField("date", true, true) || getField("date"));
      const yearMatch = date.match(/(?:^|\D)((?:1[5-9]|20|21)\d{2})(?=\D|$)/);
      const year = yearMatch && yearMatch[1] !== "0000" ? yearMatch[1] : "";
      return [title, creator, year].filter(Boolean).join(" - ");
    } catch (e) {
      this.log("getReaderInfoText: " + e);
      return "";
    }
  },

  copyReaderInfo(reader) {
    try {
      const text = this._getReaderInfoText(reader);
      if (!text) {
        this._toast("文献信息 · 无法复制", "当前 PDF 没有可用的题名、作者或年份", reader?._window);
        return "";
      }
      const UI = Zotero.Utilities && Zotero.Utilities.Internal;
      if (!UI || typeof UI.copyTextToClipboard !== "function") {
        throw new Error("剪贴板接口不可用");
      }
      UI.copyTextToClipboard(text);
      this._toast("文献信息 · 已复制", text, reader?._window);
      return text;
    } catch (e) {
      this.log("copyReaderInfo: " + e);
      this._toast("文献信息 · 复制失败", String(e), reader?._window);
      return "";
    }
  },

  _stopReaderInfoEvent(event) {
    try {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
    } catch (e) {}
  },

  _findReaderInfoActionButton(event, doc) {
    let node = event && event.target;
    while (node && node !== doc) {
      try {
        if (node.getAttribute && node.getAttribute("data-paper-outline-reader-action")) return node;
      } catch (e) {}
      node = node.parentNode;
    }
    return null;
  },

  _handleReaderInfoAction(event, doc, phase) {
    const button = this._findReaderInfoActionButton(event, doc);
    if (!button) return;
    if (phase === "mousedown" && event && typeof event.button === "number" && event.button !== 0) return;
    this._stopReaderInfoEvent(event);
    if (button.disabled) return;

    const action = button.getAttribute("data-paper-outline-reader-action");
    const now = Date.now();
    const state = doc.__paperOutlineReaderInfoActivation;
    if (phase === "click" && state && state.phase === "mousedown" &&
        state.action === action && now - state.at < 1200) {
      return;
    }
    doc.__paperOutlineReaderInfoActivation = { action, phase, at: now };

    const reader = button.__paperOutlineReader;
    if (action === "copy-info") {
      this.copyReaderInfo(reader);
    } else if (action === "copy-pdf") {
      this.copyAttachmentFile(this._getReaderAttachment(reader), reader?._window);
    }
  },

  _ensureReaderInfoEventRouter(doc) {
    if (!doc || typeof doc.addEventListener !== "function" || doc.__paperOutlineReaderInfoRouter) return;
    const root = doc.defaultView && typeof doc.defaultView.addEventListener === "function" ? doc.defaultView : doc;
    const onMouseDown = (event) => !this._shuttingDown && this._handleReaderInfoAction(event, doc, "mousedown");
    const onClick = (event) => !this._shuttingDown && this._handleReaderInfoAction(event, doc, "click");
    root.addEventListener("mousedown", onMouseDown, true);
    root.addEventListener("click", onClick, true);
    doc.__paperOutlineReaderInfoRouter = { root, onMouseDown, onClick };
  },

  _removeReaderInfoEventRouter(doc) {
    const router = doc && doc.__paperOutlineReaderInfoRouter;
    const root = router && router.root;
    if (!router || !root || typeof root.removeEventListener !== "function") return;
    try { root.removeEventListener("mousedown", router.onMouseDown, true); } catch (e) {}
    try { root.removeEventListener("click", router.onClick, true); } catch (e) {}
    try { delete doc.__paperOutlineReaderInfoRouter; } catch (e) {}
    try { delete doc.__paperOutlineReaderInfoActivation; } catch (e) {}
  },

  _makeSvgEl(doc, tag, attrs) {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const el =
      typeof doc.createElementNS === "function"
        ? doc.createElementNS(SVG_NS, tag)
        : doc.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
    }
    return el;
  },

  _makeHtmlEl(doc, tag) {
    return typeof doc.createElementNS === "function"
      ? doc.createElementNS(this.HTML_NS, tag)
      : doc.createElement(tag);
  },

  _makeReaderActionIconElement(doc, action) {
    const svg = this._makeSvgEl(doc, "svg", {
      width: 13,
      height: 13,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
    });
    if (action === "copy-pdf") {
      svg.appendChild(
        this._makeSvgEl(doc, "path", {
          d: "M3.2 2.2h6l3.6 3.6v7.6c0 .7-.6 1.2-1.2 1.2H3.2c-.7 0-1.2-.6-1.2-1.2v-10c0-.7.6-1.2 1.2-1.2Z",
          stroke: "currentColor",
          "stroke-width": "1.25",
        })
      );
      svg.appendChild(
        this._makeSvgEl(doc, "path", {
          d: "M9.2 2.4v3.4h3.4M4.1 11.9V8.1h1.4c.8 0 1.3.4 1.3 1.1s-.5 1.1-1.3 1.1H4.2M8 11.9V8.1h1c1.2 0 2 .7 2 1.9s-.8 1.9-2 1.9H8Z",
          stroke: "currentColor",
          "stroke-width": ".9",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
    } else {
      svg.appendChild(
        this._makeSvgEl(doc, "rect", {
          x: "5.2",
          y: "4.8",
          width: "7.3",
          height: "8",
          rx: "1.4",
          stroke: "currentColor",
          "stroke-width": "1.35",
        })
      );
      svg.appendChild(
        this._makeSvgEl(doc, "path", {
          d: "M10.4 4.8V3.6c0-.8-.6-1.4-1.4-1.4H4.1c-.8 0-1.4.6-1.4 1.4v6.1c0 .8.6 1.4 1.4 1.4h1.1",
          stroke: "currentColor",
          "stroke-width": "1.35",
          "stroke-linecap": "round",
        })
      );
    }
    return svg;
  },

  _makeCatIconElement(doc, size) {
    const px = parseInt(size, 10) || 20;
    const svg = this._makeSvgEl(doc, "svg", {
      width: px,
      height: px,
      viewBox: "0 0 24 24",
      fill: "none",
      "aria-hidden": "true",
    });
    svg.appendChild(
      this._makeSvgEl(doc, "path", {
        d: "M5.3 9.2 4.7 4.6l4.35 2.48A8.7 8.7 0 0 1 12 6.55c1.06 0 2.05.18 2.95.53L19.3 4.6l-.6 4.6c.92 1.06 1.42 2.4 1.42 3.82 0 4-3.5 6.58-8.12 6.58S3.88 17.02 3.88 13.02c0-1.42.5-2.76 1.42-3.82Z",
        fill: "#FF86C2",
        stroke: "#D9438E",
        "stroke-width": "1.35",
        "stroke-linejoin": "round",
      })
    );
    svg.appendChild(
      this._makeSvgEl(doc, "path", {
        d: "m6.15 6.48 1.92 1.1-1.66.94-.26-2.04Zm11.7 0-1.92 1.1 1.66.94.26-2.04Z",
        fill: "#FFD3E8",
      })
    );
    svg.appendChild(
      this._makeSvgEl(doc, "circle", { cx: "8.75", cy: "12.45", r: ".95", fill: "#57354A" })
    );
    svg.appendChild(
      this._makeSvgEl(doc, "circle", { cx: "15.25", cy: "12.45", r: ".95", fill: "#57354A" })
    );
    svg.appendChild(
      this._makeSvgEl(doc, "path", {
        d: "m11.05 14.45.95.72.95-.72",
        stroke: "#B52F78",
        "stroke-width": "1.15",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      })
    );
    svg.appendChild(
      this._makeSvgEl(doc, "path", {
        d: "M12 15.2c-.55.82-1.5 1.03-2.27.46M12 15.2c.55.82 1.5 1.03 2.27.46M7.8 14.65l-2.3-.25m2.42 1.22-2.17.47m10.45-1.44 2.3-.25m-2.42 1.22 2.17.47",
        stroke: "#8F5476",
        "stroke-width": ".75",
        "stroke-linecap": "round",
      })
    );
    return svg;
  },

  _makeReaderInfoPanel(doc, reader) {
    const panel = this._makeHtmlEl(doc, "div");
    panel.id = this.READER_INFO_ID;
    panel.style.cssText =
      "height:26px;display:flex;align-items:center;box-sizing:border-box;overflow:hidden;" +
      "flex:none;min-width:0;margin-left:4px;" +
      "border:1px solid var(--fill-quarternary,#d5d5d5);border-radius:7px;" +
      "background:var(--material-sidepane,rgba(255,255,255,.78));color:var(--fill-primary,#333);";

    const makeActionButton = (id, action, label, ariaLabel, isFirst, isLast) => {
      const button = this._makeHtmlEl(doc, "button");
      button.id = id;
      button.setAttribute("type", "button");
      button.setAttribute("tabindex", "-1");
      button.setAttribute("aria-label", ariaLabel);
      button.setAttribute("data-paper-outline-reader-action", action);
      button.style.cssText =
        "height:24px;flex:none;display:inline-flex;align-items:center;gap:4px;padding:0 8px;" +
        "border:0;border-left:" + (isFirst ? "0" : "1px solid var(--fill-quarternary,#d5d5d5)") + ";" +
        "border-radius:" + (isFirst ? "6px 0 0 6px" : (isLast ? "0 6px 6px 0" : "0")) + ";" +
        "background:transparent;color:var(--accent-blue,#2e7dd1);font-size:11.5px;cursor:pointer;";
      button.appendChild(this._makeReaderActionIconElement(doc, action));
      const span = this._makeHtmlEl(doc, "span");
      span.textContent = label;
      button.appendChild(span);
      button.addEventListener("mouseenter", () => { if (!button.disabled) button.style.background = "rgba(46,125,209,.10)"; });
      button.addEventListener("mouseleave", () => { button.style.background = "transparent"; });
      return button;
    };

    const copyInfo = makeActionButton(
      this.READER_INFO_COPY_ID, "copy-info", "复制信息", "复制题名、作者和年份", true, false
    );
    const copyPdf = makeActionButton(
      this.READER_PDF_COPY_ID, "copy-pdf", "复制 PDF", "复制当前 PDF 文件", false, true
    );

    panel.appendChild(copyInfo);
    panel.appendChild(copyPdf);
    this._updateReaderInfoPanel(panel, reader);
    return panel;
  },

  _updateReaderInfoPanel(panel, reader) {
    if (!panel) return;
    const text = this._getReaderInfoText(reader);
    const copyInfo = panel.querySelector && panel.querySelector("#" + this.READER_INFO_COPY_ID);
    const copyPdf = panel.querySelector && panel.querySelector("#" + this.READER_PDF_COPY_ID);
    if (copyInfo) {
      copyInfo.__paperOutlineReader = reader;
      copyInfo.disabled = !text;
      copyInfo.style.opacity = text ? "1" : ".45";
      copyInfo.style.cursor = text ? "pointer" : "default";
      copyInfo.setAttribute("title", text ? "复制信息：" + text : "当前 PDF 无可复制的题录信息");
    }
    if (copyPdf) {
      const canCopyPdf = !!this._getReaderAttachment(reader) && this.pref("copyFile", true);
      copyPdf.__paperOutlineReader = reader;
      copyPdf.disabled = !canCopyPdf;
      copyPdf.style.opacity = canCopyPdf ? "1" : ".45";
      copyPdf.style.cursor = canCopyPdf ? "pointer" : "default";
      copyPdf.setAttribute("title", canCopyPdf ? "复制当前 PDF 文件" : "当前 PDF 文件不可复制");
    }
  },

  _injectReaderInfoPanel(event) {
    const doc = event && event.doc;
    const reader = event && event.reader;
    if (!doc) return;
    this._ensureReaderInfoEventRouter(doc);
    let panel = doc.getElementById(this.READER_INFO_ID);
    if (!panel) panel = this._makeReaderInfoPanel(doc, reader);
    else this._updateReaderInfoPanel(panel, reader);

    const center = doc.querySelector(".center.tools") || doc.querySelector(".toolbar .center");
    if (center) {
      const cat = doc.getElementById(this.DESPACE_BTN_ID);
      const before = cat && cat.parentNode === center ? cat.nextSibling : center.firstChild;
      if (panel.parentNode === center && before === panel) return;
      center.insertBefore(panel, before);
      return;
    }

    const cat = doc.getElementById(this.DESPACE_BTN_ID);
    if (cat && cat.parentNode) {
      if (panel.parentNode === cat.parentNode && cat.nextSibling === panel) return;
      cat.parentNode.insertBefore(panel, cat.nextSibling);
      return;
    }
    const anchor = doc.getElementById("numPages") || doc.getElementById("pageNumber");
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
    } else if (typeof event.append === "function") {
      event.append(panel);
    }
  },

  // 核心：去掉中文之间、以及中文与英文/数字之间的多余空白。中英之间不留空格。
  cleanSpaces(text) {
    if (text == null) return text;
    let s = String(text).replace(/\r\n?/g, "\n");
    s = s.replace(/[   ]/g, " "); // 不间断空格 / 数字空格 → 普通空格
    // 全角空格 / 不间断空格 → 普通空格，统一处理
    s = s.replace(/[ 　]/g, " ");
    // CJK 字符范围（中日韩文字、假名、各类中文标点、全角/半角符号）
    const C =
      "\\u2E80-\\u2EFF\\u3000-\\u303F\\u3040-\\u30FF\\u31C0-\\u31EF\\u31F0-\\u31FF" +
      "\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF";
    // 1) 中文 ↔ 中文 之间的空格/制表符 → 删除
    s = s.replace(new RegExp("(?<=[" + C + "])[ \\t]+(?=[" + C + "])", "g"), "");
    // 2) 中文 ↔ 英文/数字 之间的空格 → 删除（中英不留空格）
    s = s.replace(new RegExp("(?<=[" + C + "])[ \\t]+(?=[A-Za-z0-9])", "g"), "");
    s = s.replace(new RegExp("(?<=[A-Za-z0-9])[ \\t]+(?=[" + C + "])", "g"), "");
    // 3) 中文行尾因 PDF 换行产生的【单个换行】并回上一行（保留空行＝段落分隔）
    s = s.replace(new RegExp("(?<=[" + C + "])\\n(?!\\n)(?=[" + C + "])", "g"), "");
    // 4) 英文内部 2+ 连续空格压成一个（保住英文单词之间的真空格）
    s = s.replace(/[ \t]{2,}/g, " ");
    // 5) 去掉每行首尾多余空格
    s = s.replace(/[ \t]+$/gm, "").replace(/^[ \t]+/gm, "");
    return s.trim();
  },

  // 顶部小提示（复用 Zotero ProgressWindow）
  _toast(title, desc, win) {
    try {
      if (win?.closed || this._shuttingDown) return;
      const pw = new Zotero.ProgressWindow({ window: win });
      pw.changeHeadline(title);
      pw.show();
      if (desc) pw.addDescription(desc);
      pw.startCloseTimer(2500);
    } catch (e) {}
  },
  _despaceToast(headline, desc, win) { this._toast("去除文字空格 · " + headline, desc, win); },
  _cfToast(headline, desc, win) { this._toast("复制 PDF 文件 · " + headline, desc, win); },

  // 方案A 动作：读剪贴板 → 清理 → 写回
  cleanClipboardSpaces(win) {
    try {
      const UI = Zotero.Utilities.Internal;
      let txt = UI.getClipboard("text/plain");
      if (txt == null) { try { txt = UI.getClipboard("text/unicode"); } catch (e) {} }
      if (txt == null || txt === "") {
        this._despaceToast("剪贴板为空", "请先复制文字，再点这个图标", win);
        return;
      }
      const cleaned = this.cleanSpaces(txt);
      if (cleaned === txt) {
        this._despaceToast("无需处理", "没有发现多余空格", win);
        return;
      }
      UI.copyTextToClipboard(cleaned);
      const removed = txt.length - cleaned.length;
      this._despaceToast("已清理", "去掉了 " + removed + " 处空白，直接粘贴即可", win);
    } catch (e) {
      this.log("cleanClipboardSpaces: " + e);
      this._despaceToast("出错", String(e), win);
    }
  },

  // 统一的小猫图标：轮廓更清楚，在浅色/深色工具栏上都保持辨识度。
  _catIconSVG(size) {
    const px = parseInt(size, 10) || 20;
    return (
      '<svg width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<path d="M5.3 9.2 4.7 4.6l4.35 2.48A8.7 8.7 0 0 1 12 6.55c1.06 0 2.05.18 2.95.53L19.3 4.6l-.6 4.6c.92 1.06 1.42 2.4 1.42 3.82 0 4-3.5 6.58-8.12 6.58S3.88 17.02 3.88 13.02c0-1.42.5-2.76 1.42-3.82Z" fill="#FF86C2" stroke="#D9438E" stroke-width="1.35" stroke-linejoin="round"/>' +
      '<path d="m6.15 6.48 1.92 1.1-1.66.94-.26-2.04Zm11.7 0-1.92 1.1 1.66.94.26-2.04Z" fill="#FFD3E8"/>' +
      '<circle cx="8.75" cy="12.45" r=".95" fill="#57354A"/><circle cx="15.25" cy="12.45" r=".95" fill="#57354A"/>' +
      '<path d="m11.05 14.45.95.72.95-.72" stroke="#B52F78" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M12 15.2c-.55.82-1.5 1.03-2.27.46M12 15.2c.55.82 1.5 1.03 2.27.46M7.8 14.65l-2.3-.25m2.42 1.22-2.17.47m10.45-1.44 2.3-.25m-2.42 1.22 2.17.47" stroke="#8F5476" stroke-width=".75" stroke-linecap="round"/>' +
      '</svg>'
    );
  },

  // 造一个工具栏按钮：新版粉色小猫图标（安全 DOM 构造，不使用 innerHTML）
  _makeDespaceButton(doc, reader) {
    const btn = this._makeHtmlEl(doc, "button");
    btn.id = this.DESPACE_BTN_ID;
    btn.className = "toolbar-button";
    btn.setAttribute("title", "去除文字空格：点我清理刚复制的文字");
    btn.setAttribute("tabindex", "-1");
    btn.appendChild(this._makeCatIconElement(doc, 20));
    btn.addEventListener("click", (e) => {
      try { e.preventDefault(); e.stopPropagation(); } catch (er) {}
      // Zotero 11 拖出标签页会保留按钮，点击时再读取阅读器所在窗口。
      PaperOutline.cleanClipboardSpaces(reader?._window);
    });
    return btn;
  },

  // 把按钮放到中间标注工具组(.center.tools)最前面 —— 用户选定的「中间」位置（标注工具左边）。
  // .center 随工具栏一起渲染，比 #numPages 早且稳，首次渲染即可就位、无需等待。
  _injectDespaceButton(event) {
    const doc = event && event.doc;
    if (!doc) return;
    let existing = doc.getElementById(this.DESPACE_BTN_ID);
    if (!this.pref("despaceButton", true)) { if (existing) existing.remove(); return; } // 关掉则移除
    const center = doc.querySelector(".center.tools") || doc.querySelector(".toolbar .center");
    if (center) {
      // 已在中间组最前 → 稳定，别动（React 重渲后本监听会再触发、自动补回）
      if (existing && existing.parentNode === center && center.firstElementChild === existing) return;
      if (existing) { existing.remove(); existing = null; } // 位置不对就先摘掉再放
      center.insertBefore(this._makeDespaceButton(doc, event.reader), center.firstChild); // 放中间组最前
      return;
    }
    // 中间组还没渲染：先临时放页码后；下次 .center 出现会被上面分支归位
    if (existing) return;
    const anchor = doc.getElementById("numPages") || doc.getElementById("pageNumber");
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(this._makeDespaceButton(doc, event.reader), anchor.nextSibling);
    } else if (typeof event.append === "function") {
      event.append(this._makeDespaceButton(doc, event.reader));
    }
  },

  // 一键清理：把本 PDF 所有标注里的空格去掉（高亮/下划线的文字 + 任意标注的批注），直接改存标注
  async cleanAllAnnotations(reader) {
    try {
      const att = this._getReaderAttachment(reader);
      if (!att || typeof att.getAnnotations !== "function") {
        this._despaceToast("没找到标注", "请在打开的 PDF 阅读器里使用", reader?._window);
        return;
      }
      let annots = [];
      try { annots = att.getAnnotations() || []; } catch (e) { this.log("getAnnotations: " + e); }
      if (!annots.length) { this._despaceToast("没有标注", "本 PDF 暂无标注", reader?._window); return; }
      // 预扫：算出哪些需要改（只改真的有多余空格的）
      const targets = [];
      for (const a of annots) {
        let nt = null, nc = null;
        const type = a.annotationType;
        if ((type === "highlight" || type === "underline") && a.annotationText) {
          const c = this.cleanSpaces(a.annotationText);
          if (c !== a.annotationText) nt = c;
        }
        if (a.annotationComment) {
          const c = this.cleanSpaces(a.annotationComment);
          if (c !== a.annotationComment) nc = c;
        }
        if (nt != null || nc != null) targets.push({ a, nt, nc });
      }
      if (!targets.length) { this._despaceToast("无需处理", "标注里没有多余空格", reader?._window); return; }
      let n = 0;
      for (const t of targets) {
        try {
          if (t.nt != null) t.a.annotationText = t.nt;
          if (t.nc != null) t.a.annotationComment = t.nc;
          await t.a.saveTx();
          n++;
        } catch (e) { this.log("clean annot save: " + e); }
      }
      this._despaceToast("标注已清理", "处理了 " + n + " / " + targets.length + " 条标注", reader?._window);
    } catch (e) {
      this.log("cleanAllAnnotations: " + e);
      this._despaceToast("出错", String(e), reader?._window);
    }
  },

  // 在标注栏（注释列表 #annotations）顶部注入「去除全部标注空格」按钮（粉色小猫，跟随明暗主题）
  _injectAnnotCleanButton(event) {
    if (!this.pref("despaceButton", true)) return;
    const doc = event && event.doc;
    if (!doc) return;
    if (doc.getElementById(this.ANNOT_BTN_ID)) return; // 幂等
    const list = doc.getElementById("annotations"); // 注释列表容器（切到「注释」标签才有）
    if (!list || !list.parentNode) return;
    const bar = this._makeHtmlEl(doc, "div");
    bar.id = this.ANNOT_BTN_ID;
    bar.style.cssText = "display:flex;justify-content:center;padding:7px 8px;box-sizing:border-box;";
    const btn = this._makeHtmlEl(doc, "button");
    const PINK = "#ff3d9a"; // 粉色描边 + 粉色小猫
    btn.style.cssText =
      "width:100%;height:32px;padding:0 12px;gap:7px;display:flex;align-items:center;justify-content:center;" +
      "font-size:13px;font-weight:700;letter-spacing:.5px;" +
      "color:var(--fill-primary,CanvasText);background:var(--material-sidepane,Canvas);border:1.5px solid " + PINK + ";" +
      "border-radius:8px;cursor:pointer;box-shadow:0 1px 4px rgba(255,61,154,.24);";
    btn.onmouseover = () => { btn.style.background = "rgba(255,61,154,.12)"; };
    btn.onmouseout = () => { btn.style.background = "var(--material-sidepane,Canvas)"; };
    btn.setAttribute("title", "把本 PDF 所有标注里的空格一次性去除");
    btn.appendChild(this._makeCatIconElement(doc, 18));
    const span = this._makeHtmlEl(doc, "span");
    span.textContent = "去除全部标注空格";
    btn.appendChild(span);
    btn.addEventListener("click", (e) => {
      try { e.preventDefault(); e.stopPropagation(); } catch (er) {}
      PaperOutline.cleanAllAnnotations(event.reader);
    });
    bar.appendChild(btn);
    list.parentNode.insertBefore(bar, list); // 放到注释列表上方
  },

  // 注册：renderToolbar 时把「粉色小猫」按钮注入工具栏；并给已打开的阅读器补一次
  registerDespace() {
    try {
      if (!(Zotero.Reader && typeof Zotero.Reader.registerEventListener === "function")) return;
      if (!this._despaceToolbarListener) {
        this._despaceToolbarListener = (event) => {
          if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
          try { PaperOutline._injectDespaceButton(event); } catch (e) { PaperOutline.log("despace btn: " + e); }
          try { PaperOutline._injectReaderInfoPanel(event); } catch (e) { PaperOutline.log("reader info: " + e); }
        };
        Zotero.Reader.registerEventListener("renderToolbar", this._despaceToolbarListener, this.id);
      }
      // 标注栏：每次标注渲染时确保「去除全部标注空格」按钮在注释列表顶部
      if (!this._despaceAnnotListener) {
        this._despaceAnnotListener = (event) => {
          if (typeof PaperOutline === "undefined" || PaperOutline._shuttingDown) return;
          try { PaperOutline._injectAnnotCleanButton(event); } catch (e) { PaperOutline.log("annot btn: " + e); }
        };
        Zotero.Reader.registerEventListener(
          "renderSidebarAnnotationHeader",
          this._despaceAnnotListener,
          this.id
        );
      }
      // 已打开的阅读器（重装/启用插件时不一定会重渲）→ 直接对其文档注入一次
      try {
        (Zotero.Reader._readers || []).forEach((r) => {
          try {
            const d = r && r._iframeWindow && r._iframeWindow.document;
            if (d) {
              PaperOutline._injectDespaceButton({ doc: d, reader: r });
              PaperOutline._injectReaderInfoPanel({ doc: d, reader: r });
              PaperOutline._injectAnnotCleanButton({ doc: d, reader: r });
            }
          } catch (e) {}
        });
      } catch (e) {}
      this.log("despace registered (button=" + this.pref("despaceButton", true) + ")");
    } catch (e) {
      this.log("registerDespace: " + e);
    }
  },

  // 关闭插件时清理：注销监听器并移除已注入按钮
  unregisterDespace() {
    try {
      if (Zotero.Reader && typeof Zotero.Reader.unregisterEventListener === "function") {
        if (this._despaceToolbarListener) {
          try { Zotero.Reader.unregisterEventListener("renderToolbar", this._despaceToolbarListener); } catch (e) {}
        }
        if (this._despaceAnnotListener) {
          try { Zotero.Reader.unregisterEventListener("renderSidebarAnnotationHeader", this._despaceAnnotListener); } catch (e) {}
        }
      }
      this._despaceToolbarListener = null;
      this._despaceAnnotListener = null;
      ((Zotero.Reader && Zotero.Reader._readers) || []).forEach((r) => {
        try {
          const d = r && r._iframeWindow && r._iframeWindow.document;
          if (!d) return;
          const b = d.getElementById(this.DESPACE_BTN_ID);
          if (b) b.remove();
          const bar = d.getElementById(this.ANNOT_BTN_ID);
          if (bar) bar.remove();
          const info = d.getElementById(this.READER_INFO_ID);
          if (info) info.remove();
          this._removeReaderInfoEventRouter(d);
        } catch (e) {}
      });
    } catch (e) {}
  },

  // ════════════════════════════════════════════════════════════════
  //  复制 PDF 文件到剪贴板（可直接粘贴到资源管理器/邮件/聊天）
  //  入口：文库右键、文库 Ctrl+C、阅读器标签页右键、阅读器工具栏
  // ════════════════════════════════════════════════════════════════
  COPYFILE_MENU_ID: "paper-outline-copyfile-menu",

  // 解析出可复制的文件附件：附件本身 / 常规条目取最佳 PDF 附件
  async _resolveFileAttachment(itemOrAtt) {
    try {
      const it = itemOrAtt;
      if (!it) return null;
      if (it.isFileAttachment && it.isFileAttachment()) return it;
      if (it.isRegularItem && it.isRegularItem()) {
        const best = await it.getBestAttachment();
        if (best && best.isFileAttachment && best.isFileAttachment()) return best;
      }
    } catch (e) {}
    return null;
  },

  // 单文件：把一个文件放上剪贴板（application/x-moz-file → Windows 转 CF_HDROP，可粘贴成文件）
  _putFileOnClipboard(path) {
    const file = Zotero.File.pathToFile(path);
    const Cc = Components.classes, Ci = Components.interfaces;
    const trans = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
    trans.init(null);
    trans.addDataFlavor("application/x-moz-file");
    trans.setTransferData("application/x-moz-file", file);
    Cc["@mozilla.org/widget/clipboard;1"].getService(Ci.nsIClipboard)
      .setData(trans, null, Ci.nsIClipboard.kGlobalClipboard);
  },

  _buildFileDropBytes(paths) {
    const DROPFILES_SIZE = 20;
    const charCount = paths.reduce((sum, path) => sum + path.length + 1, 1);
    const bytes = new Uint8Array(DROPFILES_SIZE + charCount * 2);
    // DROPFILES.pFiles = 20；fWide = TRUE，其余字段保持 0。
    bytes[0] = DROPFILES_SIZE;
    bytes[16] = 1;
    let offset = DROPFILES_SIZE;
    for (const path of paths) {
      for (let i = 0; i < path.length; i++) {
        const code = path.charCodeAt(i);
        bytes[offset++] = code & 0xff;
        bytes[offset++] = (code >>> 8) & 0xff;
      }
      offset += 2; // 每条路径的 UTF-16 结尾 \0
    }
    // Uint8Array 初始化为 0，末尾会多保留一个 UTF-16 \0，组成双零结尾。
    return bytes;
  },

  // Windows 多文件剪贴板必须写入一个完整的 CF_HDROP 数据块。
  // 直接调用 Win32 剪贴板 API，不依赖 PowerShell、外部程序或本地安全策略。
  async _putFilesOnClipboardWindows(paths) {
    if (!Zotero.isWin) throw new Error("当前系统暂不支持一次复制多份文件");
    const unique = [];
    const seen = new Set();
    for (const path of paths || []) {
      const value = String(path || "").trim();
      const key = value.toLowerCase();
      if (value && !seen.has(key)) {
        seen.add(key);
        unique.push(value);
      }
    }
    if (unique.length < 2) throw new Error("多文件剪贴板至少需要两份文件");
    if (unique.length > 100) throw new Error("一次最多复制 100 份文件");

    let ctypes;
    try {
      ({ ctypes } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs"));
    } catch (e) {
      ({ ctypes } = ChromeUtils.import("resource://gre/modules/ctypes.jsm"));
    }

    const kernel32 = ctypes.open("kernel32.dll");
    const user32 = ctypes.open("user32.dll");
    const shell32 = ctypes.open("shell32.dll");
    let hGlobal = null;
    let clipboardOwnsMemory = false;
    let GlobalFree = null;
    try {
      const GlobalAlloc = kernel32.declare(
        "GlobalAlloc", ctypes.winapi_abi,
        ctypes.voidptr_t, ctypes.uint32_t, ctypes.size_t
      );
      const GlobalLock = kernel32.declare(
        "GlobalLock", ctypes.winapi_abi,
        ctypes.voidptr_t, ctypes.voidptr_t
      );
      const GlobalUnlock = kernel32.declare(
        "GlobalUnlock", ctypes.winapi_abi,
        ctypes.int32_t, ctypes.voidptr_t
      );
      GlobalFree = kernel32.declare(
        "GlobalFree", ctypes.winapi_abi,
        ctypes.voidptr_t, ctypes.voidptr_t
      );
      const OpenClipboard = user32.declare(
        "OpenClipboard", ctypes.winapi_abi,
        ctypes.int32_t, ctypes.voidptr_t
      );
      const EmptyClipboard = user32.declare(
        "EmptyClipboard", ctypes.winapi_abi,
        ctypes.int32_t
      );
      const SetClipboardData = user32.declare(
        "SetClipboardData", ctypes.winapi_abi,
        ctypes.voidptr_t, ctypes.uint32_t, ctypes.voidptr_t
      );
      const GetClipboardData = user32.declare(
        "GetClipboardData", ctypes.winapi_abi,
        ctypes.voidptr_t, ctypes.uint32_t
      );
      const CloseClipboard = user32.declare(
        "CloseClipboard", ctypes.winapi_abi,
        ctypes.int32_t
      );
      const DragQueryFileW = shell32.declare(
        "DragQueryFileW", ctypes.winapi_abi,
        ctypes.uint32_t,
        ctypes.voidptr_t,
        ctypes.uint32_t,
        ctypes.char16_t.ptr,
        ctypes.uint32_t
      );

      const dropBytes = this._buildFileDropBytes(unique);
      const totalBytes = dropBytes.length;
      // GHND = GMEM_MOVEABLE | GMEM_ZEROINIT；SetClipboardData 成功后内存所有权交给系统。
      hGlobal = GlobalAlloc(0x0042, totalBytes);
      if (hGlobal.isNull()) throw new Error("无法分配 Windows 剪贴板内存");
      const locked = GlobalLock(hGlobal);
      if (locked.isNull()) throw new Error("无法写入 Windows 剪贴板内存");
      try {
        const BufferType = ctypes.uint8_t.array(totalBytes);
        const buffer = ctypes.cast(locked, BufferType.ptr).contents;
        for (let i = 0; i < totalBytes; i++) buffer[i] = dropBytes[i];
      } finally {
        GlobalUnlock(hGlobal);
      }

      const CF_HDROP = 15;
      let opened = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        if (OpenClipboard(null)) {
          opened = true;
          break;
        }
        await this._sleep(50 + attempt * 40);
      }
      if (!opened) throw new Error("剪贴板正被其他程序占用，请稍后重试");
      try {
        if (!EmptyClipboard()) throw new Error("无法清空 Windows 剪贴板");
        const stored = SetClipboardData(CF_HDROP, hGlobal);
        if (stored.isNull()) throw new Error("Windows 拒绝写入多文件剪贴板");
        clipboardOwnsMemory = true;
        const actual = GetClipboardData(CF_HDROP);
        const count = actual.isNull()
          ? 0
          : Number(DragQueryFileW(actual, 0xffffffff, null, 0));
        if (count !== unique.length) {
          throw new Error("剪贴板校验失败：应写入 " + unique.length + " 份，实际为 " + count + " 份");
        }
      } finally {
        CloseClipboard();
      }
    } finally {
      if (hGlobal && !hGlobal.isNull() && !clipboardOwnsMemory) {
        try { if (GlobalFree) GlobalFree(hGlobal); } catch (e) {}
      }
      try { shell32.close(); } catch (e) {}
      try { user32.close(); } catch (e) {}
      try { kernel32.close(); } catch (e) {}
    }
  },

  _fileBaseName(path) {
    try { return Zotero.File.pathToFile(path).leafName; } catch (e) { return "PDF"; }
  },

  // 把一个条目对应的 PDF 文件复制到剪贴板（单文件）
  async copyAttachmentFile(itemOrAtt, win) {
    try {
      const att = await this._resolveFileAttachment(itemOrAtt);
      if (!att) { this._cfToast("没有可复制的文件", "该条目没有本地 PDF/文件附件", win); return; }
      let path = null;
      try { path = att.getFilePath(); } catch (e) {}
      if (!path) { try { path = await att.getFilePathAsync(); } catch (e) {} }
      if (!path) { this._cfToast("文件未找到", "附件可能未下载或已丢失", win); return; }
      try { if (!(await IOUtils.exists(path))) { this._cfToast("文件不存在", String(path), win); return; } } catch (e) {}
      this._putFileOnClipboard(path);
      this._cfToast("已复制文件", (att.attachmentFilename || this._fileBaseName(path)) + " · 可粘贴到文件夹/邮件/聊天", win);
    } catch (e) {
      this.log("copyAttachmentFile: " + e);
      this._cfToast("复制失败", String(e), win);
    }
  },

  async copyAttachmentFiles(items, win) {
    try {
      const paths = [];
      let skipped = 0;
      for (const item of items || []) {
        const att = await this._resolveFileAttachment(item);
        if (!att) { skipped++; continue; }
        let path = null;
        try { path = att.getFilePath(); } catch (e) {}
        if (!path) { try { path = await att.getFilePathAsync(); } catch (e) {} }
        if (!path) { skipped++; continue; }
        try {
          if (!(await IOUtils.exists(path))) { skipped++; continue; }
        } catch (e) {}
        paths.push(path);
      }

      const uniquePaths = [];
      const seen = new Set();
      for (const path of paths) {
        const key = Zotero.isWin ? String(path).toLowerCase() : String(path);
        if (!seen.has(key)) {
          seen.add(key);
          uniquePaths.push(path);
        }
      }
      if (!uniquePaths.length) {
        this._cfToast("没有可复制的文件", "所选条目没有已下载到本地的 PDF/文件附件", win);
        return;
      }
      if (uniquePaths.length === 1) {
        this._putFileOnClipboard(uniquePaths[0]);
        const detail = this._fileBaseName(uniquePaths[0]) +
          (skipped ? " · 另有 " + skipped + " 篇没有本地文件" : "") +
          " · 可粘贴到文件夹/邮件/聊天";
        this._cfToast("已复制 1 份文件", detail, win);
        return;
      }

      await this._putFilesOnClipboardWindows(uniquePaths);
      const detail = uniquePaths.length + " 份文件已写入剪贴板" +
        (skipped ? " · 跳过 " + skipped + " 篇无本地文件的条目" : "") +
        " · 可一次粘贴";
      this._cfToast("批量复制成功", detail, win);
    } catch (e) {
      this.log("copyAttachmentFiles: " + e);
      this._cfToast("批量复制失败", String((e && e.message) || e), win);
    }
  },

  // 文库右键菜单调用：单选和多选共用同一条复制流程
  async copySelectedFile(event, context) {
    try {
      const win = this._commandWindow(event, context);
      const items = this._selectedItems(win, context);
      if (!items.length) { this._cfToast("未选中条目", "请先选中文献或其 PDF 附件", win); return; }
      await this.copyAttachmentFiles(items, win);
    } catch (e) { this.log("copySelectedFile: " + e); }
  },

  // 常规条目是否带至少一个文件附件（同步判断，用于决定 Ctrl+C 是否接管）
  _itemHasFileAttachment(it) {
    try {
      const ids = (it && it.getAttachments) ? it.getAttachments() : [];
      for (const id of ids) {
        const a = Zotero.Items.get(id);
        if (a && a.isFileAttachment && a.isFileAttachment()) return true;
      }
    } catch (e) {}
    return false;
  },

  // 文库 Ctrl+C：选中“文件附件”或“带文件附件的常规条目”时复制其 PDF 文件；
  // 否则不拦，交给 Zotero 默认（Quick Copy 题录，取决于快速复制设置）。
  _onLibraryCopyKey(e, win) {
    try {
      if (typeof PaperOutline === "undefined") return;
      if (!((e.key === "c" || e.key === "C") && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey)) return;
      if (!PaperOutline.pref("copyFile", true)) return; // 总开关关 → 放行 Zotero 默认
      // 🔑 只在「文库」标签激活时接管 Ctrl+C；阅读器(或其它)标签激活时一律放行，
      //    否则会把阅读器里"复制选中文字"误劫持成"复制 PDF 文件"。
      if (e.defaultPrevented || !PaperOutline._isLibraryTab(win)) return;
      // 搜索框等控件会把输入事件的 target 重定向到外层组件。
      const t = e.composedPath?.()[0] || e.target;
      const tag = String(t?.localName || t?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "search-textbox" || t?.isContentEditable) return;
      const items = PaperOutline._selectedItems(win);
      if (!items || !items.length) return;
      const hasFile = items.some((it) =>
        (it.isFileAttachment && it.isFileAttachment()) ||
        (it.isRegularItem && it.isRegularItem() && PaperOutline._itemHasFileAttachment(it))
      );
      if (!hasFile) return; // 没有可复制的文件 → 放行 Zotero 默认
      e.preventDefault(); e.stopPropagation();
      PaperOutline.copyAttachmentFiles(items, win);
    } catch (err) { PaperOutline.log("_onLibraryCopyKey: " + err); }
  },

  attachCopyFileToWindow(win) {
    try {
      if (!win || typeof win.addEventListener !== "function") return;
      if (!this._copyFileKeyWindows) this._copyFileKeyWindows = new Map();
      if (this._copyFileKeyWindows.has(win)) return;
      const handler = (e) => PaperOutline._onLibraryCopyKey(e, win);
      win.addEventListener("keydown", handler, true);
      win.__poCopyFileKeyHooked = true;
      this._copyFileKeyWindows.set(win, handler);
    } catch (e) {
      this.log("attachCopyFileToWindow: " + e);
    }
  },

  detachCopyFileFromWindow(win) {
    try {
      if (!win || !this._copyFileKeyWindows || !this._copyFileKeyWindows.has(win)) return;
      const handler = this._copyFileKeyWindows.get(win);
      try { win.removeEventListener("keydown", handler, true); } catch (e) {}
      try { win.__poCopyFileKeyHooked = false; } catch (e) {}
      this._copyFileKeyWindows.delete(win);
    } catch (e) {
      this.log("detachCopyFileFromWindow: " + e);
    }
  },

  registerCopyFile() {
    try {
      // ① PDF 标签页右键。唤起入口不依赖阅读器内的按钮，也不受复制开关影响。
      //    （文库右键的「复制 PDF 文件」已并入 registerMenu 的条目菜单里）
      if (Zotero.MenuManager && typeof Zotero.MenuManager.registerMenu === "function") {
        try {
          this._tabMenuID = Zotero.MenuManager.registerMenu({
            menuID: this.COPYFILE_MENU_ID,
            pluginID: this.id,
            target: "main/tab",
            menus: [{
              menuType: "menuitem",
              label: "复制 PDF 文件",
              onShowing: (event, context) => {
                try {
                  if (context && context.menuElem) context.menuElem.setAttribute("label", "复制 PDF 文件");
                  const it = context && context.items && context.items[0];
                  const ok = it && it.isFileAttachment && it.isFileAttachment();
                  if (context && context.setVisible) context.setVisible(!!ok && PaperOutline.pref("copyFile", true)); // 仅文件附件标签 + 总开关开
                } catch (e) {}
              },
              onCommand: (event, context) => {
                const it = context?.items?.[0];
                if (it) return this.copyAttachmentFile(it, this._commandWindow(event, context));
              },
            }, {
              menuType: "menuitem",
              label: this.REVIVE_MENU_LABEL,
              onShowing: (event, context) => {
                context.menuElem?.setAttribute("label", this.REVIVE_MENU_LABEL);
                context.setVisible(!!(context.tabID && context.items?.[0]?.isPDFAttachment?.()));
              },
              onCommand: (event, context) => this._revivePDFTab(event, context),
            }],
          }) || this.COPYFILE_MENU_ID;
        } catch (e) { this.log("PDF tab menu: " + e); }
      }
      // （阅读器内右键/Ctrl+C 复制已按需求移除，防与阅读器自身复制冲突；保留「标签右键」与「文库」）
      // ② 所有已打开的文库主窗口 Ctrl+C（后续新开窗口由 onMainWindowLoad 绑定）
      try {
        const wins =
          Zotero.getMainWindows && typeof Zotero.getMainWindows === "function"
            ? Zotero.getMainWindows()
            : Zotero.getMainWindow && Zotero.getMainWindow()
              ? [Zotero.getMainWindow()]
              : [];
        for (const win of wins) this.attachCopyFileToWindow(win);
      } catch (e) {}
      this.log("copyfile registered");
    } catch (e) {
      this.log("registerCopyFile: " + e);
    }
  },

  unregisterCopyFile() {
    try {
      if (Zotero.MenuManager && typeof Zotero.MenuManager.unregisterMenu === "function") {
        if (this._tabMenuID) Zotero.MenuManager.unregisterMenu(this._tabMenuID);
      }
    } catch (e) {}
    this._tabMenuID = null;
    try {
      if (this._copyFileKeyWindows) {
        for (const win of [...this._copyFileKeyWindows.keys()]) {
          this.detachCopyFileFromWindow(win);
        }
        this._copyFileKeyWindows.clear();
      }
    } catch (e) {}
  },
};
