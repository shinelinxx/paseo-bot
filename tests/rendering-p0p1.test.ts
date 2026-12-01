import assert from "node:assert/strict";
import test from "node:test";
import { ChatMessageSchema } from "../shared/contracts.ts";
import { isExplicitFullLengthRequest, splitReplyIntoPreviewAndDetails } from "../server/intent.ts";
import { ensureAgentJumpLink } from "../server/router.ts";
import {
  createControlledImageThumbnail,
  MAX_CONTROLLED_THUMBNAIL_DATA_URI_CHARS,
  sanitizeChatMessageForStorage,
} from "../server/storage.ts";

test("T-023 P0: controlled thumbnail previewUri is preserved (<=24 KiB) while oversized raw base64 is still stripped", async () => {
  const smallPngB64 = Buffer.from("small-preview-bytes").toString("base64");
  const thumb = await createControlledImageThumbnail(smallPngB64, "image/png");
  assert.ok(thumb && thumb.startsWith("data:image/png;base64,"));
  assert.ok(thumb.length <= MAX_CONTROLLED_THUMBNAIL_DATA_URI_CHARS);

  const kept = sanitizeChatMessageForStorage({
    id: "msg_thumb_ok",
    createdAt: new Date().toISOString(),
    role: "user",
    kind: "chat",
    text: "请看图",
    images: [{ mimeType: "image/png", name: "shot.png", previewUri: thumb }],
    links: [],
    quickActions: [],
    status: "done",
    unread: false,
  });
  assert.equal(kept.images[0].previewUri, thumb);

  const stripped = sanitizeChatMessageForStorage({
    id: "msg_thumb_big",
    createdAt: new Date().toISOString(),
    role: "user",
    kind: "chat",
    text: "超大原图",
    images: [
      {
        mimeType: "image/png",
        name: "huge.png",
        previewUri: `data:image/png;base64,${"A".repeat(40_000)}`,
      },
    ],
    links: [],
    quickActions: [],
    status: "done",
    unread: false,
  });
  assert.equal(stripped.images[0].previewUri, undefined);
});

test("T-023 P1: splitReplyIntoPreviewAndDetails enforces ~220-char soft cap for single long lines, tables, and file lists while honoring explicit full-length requests", () => {
  // 1. 650-char single line without newlines
  const longSingleLine = "这是一段没有换行的超长核查总结，包含多个关键数据与结论。".repeat(25);
  assert.ok(longSingleLine.length > 600);
  const splitLine = splitReplyIntoPreviewAndDetails(longSingleLine);
  assert.ok(splitLine.summary.length <= 225);
  assert.equal(splitLine.details, longSingleLine);

  // 2. Markdown table deferred to details
  const withTable = [
    "巡检完成，共发现 2 项待处理事项。",
    "",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| A | 异常 |",
    "| B | 正常 |",
  ].join("\n");
  const splitTable = splitReplyIntoPreviewAndDetails(withTable);
  assert.ok(!splitTable.summary.includes("| --- |"));
  assert.equal(splitTable.details, withTable);

  // 3. Long file checklist deferred to details
  const withFiles = [
    "已更新以下 4 个核心文件：",
    "- server/engine.ts",
    "- server/bridge.ts",
    "- server/router.ts",
    "- server/storage.ts",
  ].join("\n");
  const splitFiles = splitReplyIntoPreviewAndDetails(withFiles);
  assert.equal(splitFiles.details, withFiles);
  assert.ok(splitFiles.summary.length < withFiles.length);

  // 4. Explicit full-length request preserves full reply
  assert.equal(isExplicitFullLengthRequest("请给我输出完整报告，不要折叠"), true);
  assert.equal(isExplicitFullLengthRequest("帮我查一下今天邮箱"), false);
  const preserved = splitReplyIntoPreviewAndDetails(longSingleLine, 220, 4, { preserveFull: true });
  assert.equal(preserved.summary, longSingleLine);
  assert.equal(preserved.details, undefined);
});

test("T-023 P1: ChatMessageSchema supports optional originChannel and ensureAgentJumpLink reserves slot against 6 file links", () => {
  const parsedWithOrigin = ChatMessageSchema.parse({
    id: "msg_ext_1",
    createdAt: new Date().toISOString(),
    role: "user",
    text: "查下进度",
    originChannel: "external:im",
  });
  assert.equal(parsedWithOrigin.originChannel, "external:im");

  const parsedLegacy = ChatMessageSchema.parse({
    id: "msg_legacy_1",
    createdAt: new Date().toISOString(),
    role: "user",
    text: "旧消息",
  });
  assert.equal(parsedLegacy.originChannel, undefined);

  const sixFileLinks = Array.from({ length: 6 }, (_, i) => ({
    label: `file${i + 1}.ts`,
    url: `file:///tmp/file${i + 1}.ts`,
    kind: "file" as const,
  }));
  const ensured = ensureAgentJumpLink(sixFileLinks, "agt_origin_99", "后台研发组");
  assert.equal(ensured.length, 6);
  assert.ok(ensured.some((l) => l.url === "paseo://agent/agt_origin_99"));
});
