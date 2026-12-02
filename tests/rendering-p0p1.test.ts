import assert from "node:assert/strict";
import test from "node:test";
import { ChatMessageSchema } from "../shared/contracts.ts";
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
