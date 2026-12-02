import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { truncateSafeMarkdown } from "../server/intent.ts";
import {
  PROACTIVE_FULL_MAX_CHARS,
  buildConclusionSummary,
  formatProactiveBubbleText,
} from "../server/router.ts";
import { BotStateStore } from "../server/storage.ts";

function assertBalancedMarkdown(text: string): void {
  // No broken dangling Markdown link like `[PR…` or `[PR #24](https://…`
  assert.doesNotMatch(text, /\[[^\]\n]*…/u, `Must not split inside link label: ${text}`);
  assert.doesNotMatch(text, /\]\([^)\n]*…/u, `Must not split inside link URL: ${text}`);
  // Even number of inline backticks
  const ticks = (text.match(/`/g) ?? []).length;
  assert.equal(ticks % 2, 0, `Unclosed inline code backtick in: ${text}`);
  // Even number of `**` bold delimiters
  const bolds = (text.match(/\*\*/g) ?? []).length;
  assert.equal(bolds % 2, 0, `Unclosed **bold** marker in: ${text}`);
}

const SAMPLE_RELEASE_GUARD_REPORT = [
  "**上游 `demo-org/demo-console` 已发布重大版本 [v0.4.0](https://github.com/demo-org/demo-console/releases/tag/v0.4.0)（`57a39e0`，49 文件 `+8315/-1400`），且导致我们在途的 [PR #24](https://github.com/demo-org/demo-console/pull/24) 出现合并冲突，暂未自动覆盖线上插件。**",
  "",
  "### 核心变更与状态",
  "- **上游 `v0.4.0` 重点更新**：",
  "  - **Sidebar 配额弹窗重构**：按侧边栏行宽自适应、去除冗余标题、顶部紧凑操作栏。",
  "  - **存储与凭证隔离加固**：增加 `.bak` 轮转与损坏自动恢复、异步登录防超时。",
  "  - **智能路由与工作区默认账号**：统一多池门禁、支持工作区级默认账号。",
  "  - **用量统计升级与单测**：新增增量步长读取与一键复制 CSV。",
  "- **PR / Issue 动态**：",
  "  - **[PR #24](https://github.com/demo-org/demo-console/pull/24)**：仍为 `OPEN`，因 `v0.4.0` 重构已变为 **`CONFLICTING`**。",
  "  - **PR #19** 保持 `CLOSED`，暂无需要回复作者的草稿。",
  "",
  "### 建议下一步",
  "1. 确认升级本地线上插件至官方 `v0.4.0`，并核对持久化需求是否已覆盖。",
  "2. 在 `v0.4.0` 上实测移动端侧边栏表现，决定重新 rebase 还是关闭 PR #24。",
].join("\n");

test("T-073: formatProactiveBubbleText preserves full ~1500-char guard/release reports intact without chopping into invisible details", () => {
  assert.ok(SAMPLE_RELEASE_GUARD_REPORT.length > 500 && SAMPLE_RELEASE_GUARD_REPORT.length < PROACTIVE_FULL_MAX_CHARS);
  const formatted = formatProactiveBubbleText(SAMPLE_RELEASE_GUARD_REPORT);
  assert.equal(formatted.truncated, false);
  assert.equal(formatted.details, undefined);
  assert.equal(formatted.text, SAMPLE_RELEASE_GUARD_REPORT);
  assert.ok(formatted.text.includes("[PR #24](https://github.com/demo-org/demo-console/pull/24)"));
  assert.ok(formatted.text.includes("建议下一步"));
  assertBalancedMarkdown(formatted.text);
});

test("T-073: truncateSafeMarkdown and buildConclusionSummary NEVER split [label](url), `code`, or leave unclosed **bold**", () => {
  const headline = SAMPLE_RELEASE_GUARD_REPORT.split("\n")[0];
  // Probe a sweep of tight limits that land right across `[PR #24](...)`, `` `+8315/-1400` ``, and `**bold**`
  for (const cap of [120, 150, 174, 185, 200, 220]) {
    const cut = truncateSafeMarkdown(headline, cap);
    assertBalancedMarkdown(cut);
    assert.ok(!cut.includes("[PR…"), `Broken link at cap=${cap}: ${cut}`);
  }

  // buildConclusionSummary(220) also keeps Markdown syntax intact
  const condensed = buildConclusionSummary(SAMPLE_RELEASE_GUARD_REPORT, "上游守卫", 220);
  assertBalancedMarkdown(condensed.text);
  assert.ok(!condensed.text.includes("[PR…"));
});

test("T-073: oversized >1600-char proactive report caps cleanly on Markdown-safe boundary and preserves details", () => {
  const repeatedSections = Array.from({ length: 6 }, (_, idx) =>
    [
      `### 第 ${idx + 1} 部分变更`,
      `- **模块 ${idx + 1}** 关联 [PR #${100 + idx}](https://github.com/demo-org/demo-console/pull/${100 + idx})，变更摘要 \`sha_${idx}abcde\`，核心改动覆盖配额统计、缓存持久化与异常处理。`,
      `- 建议在灰度验证通过后再推进正式发布，确保老版本配置 100% 向后兼容。`,
    ].join("\n"),
  ).join("\n\n");
  const giant = `${SAMPLE_RELEASE_GUARD_REPORT}\n\n${repeatedSections}`;
  assert.ok(giant.length > PROACTIVE_FULL_MAX_CHARS);

  const formatted = formatProactiveBubbleText(giant);
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.details, giant);
  assert.ok(formatted.text.length <= PROACTIVE_FULL_MAX_CHARS + 4);
  assertBalancedMarkdown(formatted.text);
});

test("T-073: BotStateStore.load preserves 240..1600-char proactive messages intact and caps >1600-char safely with origin link", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t073-storage-"));
  try {
    const oversized = `${SAMPLE_RELEASE_GUARD_REPORT}\n\n${"这是一段用于验证超长防爆屏安全截断的补充说明，包含 [链接](https://example.com/doc) 与 **加粗强调**。\n".repeat(30)}`;
    assert.ok(oversized.length > PROACTIVE_FULL_MAX_CHARS);

    const statePath = path.join(tmpDir, "state.json");
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        messages: [
          {
            id: "msg_normal_900",
            createdAt: "2026-12-02T09:05:51.000Z",
            role: "assistant",
            kind: "proactive",
            text: SAMPLE_RELEASE_GUARD_REPORT,
            agentId: "agent_guard_1",
            links: [],
            status: "done",
          },
          {
            id: "msg_giant_2500",
            createdAt: "2026-12-02T09:06:00.000Z",
            role: "assistant",
            kind: "proactive",
            text: oversized,
            agentId: "agent_guard_2",
            links: [],
            status: "done",
          },
        ],
      }),
      "utf8",
    );

    const store = new BotStateStore(tmpDir);
    const loaded = await store.load();

    const normalMsg = loaded.messages.find((m) => m.id === "msg_normal_900");
    assert.ok(normalMsg);
    assert.equal(normalMsg.text, SAMPLE_RELEASE_GUARD_REPORT, "Normal ~600-1600 char proactive message must NOT be re-chopped on load");
    assert.equal(normalMsg.details, undefined);
    assert.ok(normalMsg.links.some((l) => l.url === "paseo://agent/agent_guard_1"));

    const giantMsg = loaded.messages.find((m) => m.id === "msg_giant_2500");
    assert.ok(giantMsg);
    assert.ok(giantMsg.text.length <= PROACTIVE_FULL_MAX_CHARS + 4);
    assertBalancedMarkdown(giantMsg.text);
    assert.equal(giantMsg.details, oversized.trim());
    assert.ok(giantMsg.links.some((l) => l.url === "paseo://agent/agent_guard_2"));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
