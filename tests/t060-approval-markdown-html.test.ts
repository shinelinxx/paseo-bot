import assert from "node:assert/strict";
import test from "node:test";
import {
  renderApprovalPendingHtml,
  renderSafeInlineMarkdownHtml,
  renderSafeMarkdownHtml,
  type ApprovalMagicLinkRecord,
} from "../server/approval-links.ts";

test("T-060: renderSafeMarkdownHtml renders H1-H4, lists, quotes, hr, code blocks, GFM tables, https links, and file:/// downgrade", () => {
  const md = [
    "# 一级标题",
    "## 二级标题",
    "### 三级标题",
    "#### 四级标题",
    "",
    "第一行**加粗**、*斜体*、~~删除线~~与行内代码 `const a = **1**;`。",
    "第二行带外链 [查看文档](https://example.com/docs?a=1&b=2) 与本地文件 [approval-links.ts](file:///home/demo/server/approval-links.ts#L10-L20)。",
    "",
    "> 引用说明：支持 **强调** 展示",
    "",
    "---",
    "",
    "- 无序项一",
    "- 无序项二 `code`",
    "",
    "1. 有序项一",
    "2. 有序项二",
    "",
    "| 方案 | 风险 | 说明 |",
    "| --- | --- | --- |",
    "| **方案 A** | 低 | 推荐灰度 |",
    "| 方案 B | 中 | 全量发布 |",
    "",
    "```ts",
    "const html = '<script>alert(1)</script>';",
    "```",
  ].join("\n");

  const html = renderSafeMarkdownHtml(md);

  assert.match(html, /<h1 class="md-h1">一级标题<\/h1>/);
  assert.match(html, /<h2 class="md-h2">二级标题<\/h2>/);
  assert.match(html, /<h3 class="md-h3">三级标题<\/h3>/);
  assert.match(html, /<h4 class="md-h4">四级标题<\/h4>/);
  assert.match(html, /<strong>加粗<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<del>删除线<\/del>/);
  // Inline code protects **1** from bold parsing
  assert.match(html, /<code>const a = \*\*1\*\*;<\/code>/);
  // Safe https link with noopener noreferrer
  assert.match(
    html,
    /<a href="https:\/\/example\.com\/docs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">查看文档<\/a>/,
  );
  // file:/// link degrades to inline filename <code> and NEVER emits <a href="file://...">
  assert.match(html, /<code class="md-file">approval-links\.ts<\/code>/);
  assert.doesNotMatch(html, /href="file:/i);
  assert.match(html, /<blockquote class="md-quote"><p>引用说明：支持 <strong>强调<\/strong> 展示<\/p><\/blockquote>/);
  assert.match(html, /<hr class="md-hr">/);
  assert.match(html, /<ul class="md-list"><li>无序项一<\/li><li>无序项二 <code>code<\/code><\/li><\/ul>/);
  assert.match(html, /<ol class="md-list"><li>有序项一<\/li><li>有序项二<\/li><\/ol>/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table"><thead><tr><th>方案<\/th><th>风险<\/th><th>说明<\/th><\/tr><\/thead>/);
  assert.match(html, /<td><strong>方案 A<\/strong><\/td><td>低<\/td><td>推荐灰度<\/td>/);
  assert.match(html, /<pre class="md-pre"><code>const html = &#39;&lt;script&gt;alert\(1\)&lt;\/script&gt;&#39;;<\/code><\/pre>/);
});

test("T-060 XSS red-team: blocks <script>, <img onerror>, javascript:/data:/vbscript:, attribute breakout, table/code injection, and external <img>", () => {
  const maliciousInputs = [
    `<script>alert('xss')</script>`,
    `<img src=x onerror=alert(1)>`,
    `<svg/onload=alert(1)>`,
    `[点我](javascript:alert(1))`,
    `[混合大小写](JaVaScRiPt:alert(2))`,
    `[数据协议](data:text/html,<script>alert(3)</script>)`,
    `[VB协议](vbscript:msgbox(4))`,
    `[属性逃逸](https://example.com/" onclick="alert(5))`,
    `![外链图片](https://evil.example.com/pixel.png)`,
    `| 字段 | 值 |\n| --- | --- |\n| <img src=x onerror=alert(6)> | [bad](javascript:alert(7)) |`,
    "```\n</pre><script>alert(8)</script>\n```",
    `伪造占位符 \u0000TOK0\u0000 与 \`safe\``,
  ];

  for (const payload of maliciousInputs) {
    const blockHtml = renderSafeMarkdownHtml(payload);
    const inlineHtml = renderSafeInlineMarkdownHtml(payload);
    for (const out of [blockHtml, inlineHtml]) {
      assert.doesNotMatch(out, /<script/i, `Raw <script> leaked for: ${payload}`);
      assert.doesNotMatch(out, /<img/i, `Raw <img> leaked for: ${payload}`);
      assert.doesNotMatch(out, /<svg/i, `Raw <svg> leaked for: ${payload}`);
      assert.doesNotMatch(out, /href="javascript:/i, `javascript: href leaked for: ${payload}`);
      assert.doesNotMatch(out, /href="data:/i, `data: href leaked for: ${payload}`);
      assert.doesNotMatch(out, /href="vbscript:/i, `vbscript: href leaked for: ${payload}`);
      assert.doesNotMatch(out, /<[^>]+on(?:click|error|load)\s*=/i, `HTML event handler leaked for: ${payload}`);
    }
  }
});

test("T-060: renderApprovalPendingHtml strips ** in title/h1, renders inline/block Markdown, widens .wrap to 640px, and keeps zero external CDNs", () => {
  const now = Date.now();
  const record: ApprovalMagicLinkRecord = {
    token: "tok_safe_markdown_test_1234567890",
    itemId: "dec_test_1",
    kind: "decision",
    shortCode: "4321",
    title: "**灰度发布** 新版策略 <script>alert(1)</script>",
    sourceGroup: "Paseo 管家工作室",
    riskLevel: "medium",
    summary: "建议先采用 **方案 A** 灰度，详见 [发布说明](https://example.com/release)。",
    details: [
      "## 变更对比",
      "",
      "| 方案 | 影响面 |",
      "| --- | --- |",
      "| 方案 A | 仅 **10%** 流量 |",
      "| 方案 B | 100% 全量 |",
      "",
      "- 涉及文件：[approval-links.ts](file:///home/demo/server/approval-links.ts)",
    ].join("\n"),
    options: [
      {
        id: "A",
        label: "**方案 A**",
        description: "先灰度 **10%**，观察 `24h` 无异常再放量",
        recommended: true,
      },
      {
        id: "B",
        label: "方案 B",
        description: "维持现状，[恶意链接](javascript:alert(1))",
        recommended: false,
      },
    ],
    status: "pending",
    originChannel: "wechat",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
  };

  const html = renderApprovalPendingHtml(record, "nonce_abc123", now);

  // Title & H1 strip ** and escape <script>
  assert.match(html, /<title>灰度发布 新版策略 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/);
  assert.match(html, /<h1>灰度发布 新版策略 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
  assert.doesNotMatch(html, /<title>[^<]*\*\*/);
  assert.doesNotMatch(html, /<h1>[^<]*\*\*/);

  // Summary & option descriptions render inline Markdown safely
  assert.match(html, /<div class="summary md-inline">建议先采用 <strong>方案 A<\/strong> 灰度，详见 <a href="https:\/\/example\.com\/release" target="_blank" rel="noopener noreferrer">发布说明<\/a>。<\/div>/);
  assert.match(html, /<p class="opt-desc md-inline">先灰度 <strong>10%<\/strong>，观察 <code>24h<\/code> 无异常再放量<\/p>/);
  assert.match(html, /<p class="opt-desc md-inline">维持现状，恶意链接<\/p>/);
  assert.doesNotMatch(html, /href="javascript:/i);

  // Details renders block Markdown (headings, GFM table, file:/// code badge)
  assert.match(html, /<div class="details md-body"><h2 class="md-h2">变更对比<\/h2>/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /<code class="md-file">approval-links\.ts<\/code>/);

  // Responsive 640px wrap, dark theme support, zero external CDN scripts/stylesheets
  assert.match(html, /\.wrap\{max-width:640px/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.doesNotMatch(html, /<script\s+src=/i);
  assert.doesNotMatch(html, /<link\s+[^>]*href=/i);
});
