import type { Monaco } from "@monaco-editor/react";

const PROVIDER_DISPOSABLE_KEY = "__sophoraSandboxPythonCompletionDisposable__";
const MODULE_INSTANCE_MARKER = Symbol("sophora-sandbox-completions");

interface MemberSpec {
  label: string;
  typeHint: string;
  doc: string;
}

const TARGET_MEMBERS: MemberSpec[] = [
  {
    label: "pages",
    typeHint: "list[Page]",
    doc: "页面列表：PDF 全部物理页对象集合（可迭代 `for page in target.pages:`）",
  },
  {
    label: "fonts",
    typeHint: "list[FontInfo]",
    doc: "字体列表：文档使用的全部字体名、子集标记与嵌入状态",
  },
  {
    label: "images",
    typeHint: "list[ImageInfo]",
    doc: "位图及 DPI 列表：文档全部位图的像素尺寸、有效 DPI、色彩空间（CMYK/RGB）与 bbox",
  },
  {
    label: "word_count",
    typeHint: "int",
    doc: "字数：上游文稿去除空白与标记后的有效正文总字数",
  },
  {
    label: "paragraphs",
    typeHint: "list[Paragraph]",
    doc: "段落数组：文稿各段落对象（含段落序号 `index`、文本 `text` 与字数 `word_count`）",
  },
];

const PAGE_MEMBERS: MemberSpec[] = [
  {
    label: "page_num",
    typeHint: "int",
    doc: "页码：当前页在交付 PDF 中的序号（从 1 开始）",
  },
  {
    label: "trim_box",
    typeHint: "Box | list[float]",
    doc: "裁切框：页面净成品裁切边界（TrimBox 坐标或宽高）",
  },
  {
    label: "bleed_box",
    typeHint: "Box | list[float]",
    doc: "出血框：含出血边距的页面边界（BleedBox 坐标或宽高）",
  },
  {
    label: "text_blocks",
    typeHint: "list[TextBlock]",
    doc: "文本块及 bbox：页面所有文字块内容、字号与归一化坐标框 `[x0, y0, x1, y1]`",
  },
  {
    label: "images",
    typeHint: "list[ImageInfo]",
    doc: "页面位图列表：当前页嵌入位图的有效 DPI、色彩空间与归一化 `bbox`",
  },
];

const CONTEXT_MEMBERS: MemberSpec[] = [
  {
    label: "issue_name",
    typeHint: "str",
    doc: "刊期名：当前在编刊期全称（如「2026 冬季刊」）",
  },
  {
    label: "spine_width_mm",
    typeHint: "float",
    doc: "书脊厚度：当前刊期书脊厚度（单位 mm，用于跨页外封总宽校验）",
  },
  {
    label: "section_name",
    typeHint: "str",
    doc: "栏目名：当前坑位所属栏目名称（如「风物志」「卷首语」）",
  },
  {
    label: "slot_type",
    typeHint: '"cover" | "front_matter" | "toc" | "article"',
    doc: "坑位类型：外封 (`cover`) / 前置占页 (`front_matter`) / 目录 (`toc`) / 正文栏目 (`article`)",
  },
  {
    label: "expected_pages",
    typeHint: "int",
    doc: "期望页数：当前坑位规划的基础占页数",
  },
  {
    label: "bleed_mm",
    typeHint: "float",
    doc: "出血阈值：当前刊期标准印前出血要求（单位 mm，通常为 3.0）",
  },
];

const AST_WHITELIST_MODULES: Array<{ name: string; desc: string }> = [
  { name: "re", desc: "正则表达式匹配、搜索与文本清洗" },
  { name: "math", desc: "数学函数与几何容差计算" },
  { name: "datetime", desc: "日期、时间解析与格式化" },
  { name: "json", desc: "JSON 序列化与反序列化" },
  { name: "statistics", desc: "均值、中位数、标准差等统计计算" },
  { name: "collections", desc: "Counter / defaultdict / deque 等高效容器" },
  { name: "itertools", desc: "排列组合、分组与高效迭代器工具" },
];

const FINDING_SNIPPET =
  '{"level": "${1|ERROR,WARNING|}", "location": "${2:第1页}", "bbox": [${3:x0}, ${4:y0}, ${5:x1}, ${6:y1}], "message": "${7}", "suggestion": "${8}"}';

const FINDING_PREVIEW_DOC = [
  "标准沙箱体检告警字典模板：",
  "```python",
  '{"level": "ERROR", "location": "第1页", "bbox": [x0, y0, x1, y1], "message": "", "suggestion": ""}',
  "```",
].join("\n");

interface StoredRegistration {
  marker: symbol;
  disposable: { dispose: () => void };
}

interface TextModelLike {
  getWordUntilPosition(position: PositionLike): {
    word: string;
    startColumn: number;
    endColumn: number;
  };
  getValueInRange(range: {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  }): string;
}

interface PositionLike {
  lineNumber: number;
  column: number;
}

/**
 * Register Sophora preflight sandbox Python completions on a Monaco instance.
 * Idempotent per Monaco instance (and safely replaces prior registrations across HMR reloads).
 */
export function registerSandboxPythonCompletions(monaco: Monaco): void {
  const host = monaco as unknown as Record<string, StoredRegistration | undefined>;
  const existing = host[PROVIDER_DISPOSABLE_KEY];

  if (existing) {
    if (existing.marker === MODULE_INSTANCE_MARKER) {
      return;
    }
    existing.disposable.dispose();
  }

  const disposable = monaco.languages.registerCompletionItemProvider("python", {
    triggerCharacters: ["."],
    provideCompletionItems(model: TextModelLike, position: PositionLike) {
      const word = model.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };

      const lineBeforeWord = model.getValueInRange({
        startLineNumber: position.lineNumber,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: word.startColumn,
      });

      const buildMemberItems = (owner: string, members: MemberSpec[]) =>
        members.map((m, idx) => ({
          label: m.label,
          kind: monaco.languages.CompletionItemKind.Property,
          detail: `${owner}.${m.label}: ${m.typeHint}`,
          documentation: { value: m.doc },
          insertText: m.label,
          sortText: `0_${String(idx).padStart(2, "0")}_${m.label}`,
          range,
        }));

      // 1. target.*
      if (/(?:^|[^\w])target\.$/.test(lineBeforeWord)) {
        return { suggestions: buildMemberItems("target", TARGET_MEMBERS) };
      }

      // 2. page.*
      if (/(?:^|[^\w])page\.$/.test(lineBeforeWord)) {
        return { suggestions: buildMemberItems("page", PAGE_MEMBERS) };
      }

      // 3. context.*
      if (/(?:^|[^\w])context\.$/.test(lineBeforeWord)) {
        return { suggestions: buildMemberItems("context", CONTEXT_MEMBERS) };
      }

      // Ignore arbitrary attribute access on other objects
      if (/\.$/.test(lineBeforeWord)) {
        return { suggestions: [] };
      }

      const isImportClause = /(?:^|;)\s*(?:import\s+[\w,\s]*|from\s+)$/.test(lineBeforeWord);

      // 5. AST whitelist module completions
      const moduleItems = AST_WHITELIST_MODULES.map((mod, idx) => ({
        label: mod.name,
        kind: monaco.languages.CompletionItemKind.Module,
        detail: "AST 白名单标准库模块",
        documentation: { value: `**${mod.name}**（允许在无网沙箱中导入）：${mod.desc}` },
        insertText: mod.name,
        sortText: `${isImportClause ? "0" : "2"}_${String(idx).padStart(2, "0")}_${mod.name}`,
        range,
      }));

      if (isImportClause) {
        return { suggestions: moduleItems };
      }

      // 4. Finding dict snippets (`issue` / `ret`)
      const snippetItems = (["issue", "ret"] as const).map((trigger, idx) => ({
        label: trigger,
        kind: monaco.languages.CompletionItemKind.Snippet,
        detail: "沙箱标准体检返回值字典模板",
        documentation: { value: FINDING_PREVIEW_DOC },
        insertText: FINDING_SNIPPET,
        insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
        sortText: `0_${idx}_${trigger}`,
        range,
      }));

      // Top-level sandbox contract objects
      const contractVars = [
        {
          label: "target",
          kind: monaco.languages.CompletionItemKind.Variable,
          detail: "SandboxTarget (PDF / Doc)",
          documentation: {
            value: "沙箱体检目标对象：输入 `target.` 可补全 `pages` / `fonts` / `images` / `word_count` / `paragraphs`",
          },
          insertText: "target",
          sortText: "1_01_target",
          range,
        },
        {
          label: "page",
          kind: monaco.languages.CompletionItemKind.Variable,
          detail: "PdfPage",
          documentation: {
            value: "单页 PDF 对象：输入 `page.` 可补全 `page_num` / `trim_box` / `bleed_box` / `text_blocks` / `images`",
          },
          insertText: "page",
          sortText: "1_02_page",
          range,
        },
        {
          label: "context",
          kind: monaco.languages.CompletionItemKind.Variable,
          detail: "SandboxContext",
          documentation: {
            value: "刊期与坑位上下文：输入 `context.` 可补全 `issue_name` / `spine_width_mm` / `section_name` / `slot_type` / `expected_pages` / `bleed_mm`",
          },
          insertText: "context",
          sortText: "1_03_context",
          range,
        },
      ];

      return {
        suggestions: [...snippetItems, ...contractVars, ...moduleItems],
      };
    },
  });

  host[PROVIDER_DISPOSABLE_KEY] = {
    marker: MODULE_INSTANCE_MARKER,
    disposable,
  };
}

/** Dispose registered Sophora sandbox Python completions on a Monaco instance. */
export function disposeSandboxPythonCompletions(monaco: Monaco | null | undefined): void {
  if (!monaco) return;
  const host = monaco as unknown as Record<string, StoredRegistration | undefined>;
  const existing = host[PROVIDER_DISPOSABLE_KEY];
  if (existing) {
    existing.disposable.dispose();
    delete host[PROVIDER_DISPOSABLE_KEY];
  }
}
