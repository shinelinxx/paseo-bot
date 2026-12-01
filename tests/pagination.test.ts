import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BotSnapshotSchema,
  ListChatMessagesOutputSchema,
} from "../shared/contracts.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";

test("T-028: getSnapshot returns latest 20 messages with hasMoreMessages/totalMessageCount and listChatMessages paginates backwards cleanly", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-pagination-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({ store });

  const total = 55;
  await store.mutate((draft) => {
    for (let i = 1; i <= total; i += 1) {
      draft.messages.push({
        id: `msg_${String(i).padStart(3, "0")}`,
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        role: i % 2 === 1 ? "user" : "assistant",
        kind: "chat",
        text: `Message #${i}`,
        ...(i === 10 ? { details: "D".repeat(3200) } : {}),
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        unread: false,
      });
    }
  });

  // 1. Initial snapshot returns only latest 20 messages (msg_036 .. msg_055)
  const snap = BotSnapshotSchema.parse(await engine.getSnapshot({ includeMemory: false }));
  assert.equal(snap.messages.length, 20);
  assert.equal(snap.messages[0].id, "msg_036");
  assert.equal(snap.messages[19].id, "msg_055");
  assert.equal(snap.hasMoreMessages, true);
  assert.equal(snap.totalMessageCount, 55);

  // 2. Page 2: before msg_036, limit 20 -> msg_016 .. msg_035
  const page2 = ListChatMessagesOutputSchema.parse(
    await engine.listChatMessages({ beforeId: snap.messages[0].id, limit: 20 }),
  );
  assert.equal(page2.messages.length, 20);
  assert.equal(page2.messages[0].id, "msg_016");
  assert.equal(page2.messages[19].id, "msg_035");
  assert.equal(page2.oldestId, "msg_016");
  assert.equal(page2.hasMore, true);
  assert.equal(page2.totalCount, 55);

  // 3. Page 3: before msg_016, limit 20 -> msg_001 .. msg_015 (reaches oldest)
  const page3 = ListChatMessagesOutputSchema.parse(
    await engine.listChatMessages({ beforeId: page2.oldestId, limit: 20 }),
  );
  assert.equal(page3.messages.length, 15);
  assert.equal(page3.messages[0].id, "msg_001");
  assert.equal(page3.messages[14].id, "msg_015");
  assert.equal(page3.hasMore, false);

  // Oversized historical details (>2500 chars) are safely trimmed
  const msg10 = page3.messages.find((m) => m.id === "msg_010");
  assert.ok(msg10?.details && msg10.details.length < 2600);

  // 4. Combined chronological history matches 1..55 with zero duplicates or gaps
  const combined = [...page3.messages, ...page2.messages, ...snap.messages];
  assert.equal(combined.length, 55);
  assert.deepEqual(
    combined.map((m) => m.id),
    Array.from({ length: 55 }, (_, i) => `msg_${String(i + 1).padStart(3, "0")}`),
  );

  // 5. Edge cases: before oldest or unknown beforeId
  const beforeOldest = await engine.listChatMessages({ beforeId: "msg_001", limit: 20 });
  assert.equal(beforeOldest.messages.length, 0);
  assert.equal(beforeOldest.hasMore, false);

  const unknownCursor = await engine.listChatMessages({ beforeId: "msg_does_not_exist", limit: 20 });
  assert.equal(unknownCursor.messages.length, 0);
  assert.equal(unknownCursor.hasMore, false);

  await engine.stop();
});
