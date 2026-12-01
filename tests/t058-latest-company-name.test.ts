import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

async function writeAgentCard(projectDir: string, company: string, mtimeBumpMs = 0): Promise<string> {
  const companyDir = path.join(projectDir, ".company");
  await fs.mkdir(companyDir, { recursive: true });
  const cardPath = path.join(companyDir, "agent-card.json");
  await fs.writeFile(
    cardPath,
    JSON.stringify(
      {
        version: 1,
        company,
        summary: `${company} 专属管家团队`,
        tags: ["测试", "管家"],
      },
      null,
      2,
    ),
    "utf8",
  );
  if (mtimeBumpMs > 0) {
    const future = new Date(Date.now() + mtimeBumpMs);
    await fs.utimes(cardPath, future, future);
  }
  return cardPath;
}

test("T-058: resolveLatestProjectGroupName strictly enforces agent-card > workspace title > labels.company > dir basename and hot-reloads on mtime change", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t058-"));
  const homeDir = path.join(rootDir, "home");
  const projCardDir = path.join(rootDir, "chat-companion-bot");
  const projWsOnlyDir = path.join(rootDir, "legacy-repo");
  const projLabelOnlyDir = path.join(rootDir, "label-repo");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(projCardDir, { recursive: true });
  await fs.mkdir(projWsOnlyDir, { recursive: true });
  await fs.mkdir(projLabelOnlyDir, { recursive: true });

  await writeAgentCard(projCardDir, "ChatCompanion · 社区伴侣");

  const store = new BotStateStore(rootDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });

  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "lead_chatcompanion",
              workspaceId: "wks_chatcompanion",
              cwd: projCardDir,
              title: "项目负责人",
              status: "idle",
              archivedAt: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              labels: {
                company: "旧社区机器人工作室 · LegacyChat",
                dept: "lead",
                role: "lead",
                lifecycle: "core",
              },
            },
          },
        ],
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          agent: {
            id,
            workspaceId: "wks_chatcompanion",
            cwd: projCardDir,
            title: "项目负责人",
            status: "idle",
            archivedAt: null,
            provider: "antigravity",
            model: "gemini-4-neon",
            labels: {
              company: "旧社区机器人工作室 · LegacyChat",
              dept: "lead",
              role: "lead",
              lifecycle: "core",
            },
          },
        }),
        send: async () => {},
        archive: async () => {},
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "wks_chatcompanion",
            title: "旧工作区名称",
            projectRootPath: projCardDir,
            workspaceDirectory: projCardDir,
          },
          {
            id: "wks_ws_only",
            title: "星辰研究工作室",
            projectRootPath: projWsOnlyDir,
            workspaceDirectory: projWsOnlyDir,
          },
        ],
      }),
    },
  };

  try {
    await engine.start(
      { addHook: () => () => {} } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: homeDir,
            memoryFilePath: path.join(rootDir, "MEMORY.md"),
            approvalPublicBaseUrl: "https://approve.example.test",
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );
    engine.attachPaseo(fakePaseo as never);

    // 1) `.company/agent-card.json` overrides both stale Workspace title and stale `labels.company`
    const resolvedFromCard = await engine.resolveLatestProjectGroupName(projCardDir, {
      workspaceId: "wks_chatcompanion",
      labelsCompany: "旧社区机器人工作室 · LegacyChat",
      fallbackTitle: "项目负责人",
    });
    assert.equal(resolvedFromCard, "社区伴侣项目组");
    assert.doesNotMatch(resolvedFromCard, /旧社区机器人工作室/);

    // 2) `resolveCompanyCoordinator` & `handoffToProjectLead` inherit the latest agent-card name
    const coord = await engine.resolveCompanyCoordinator(projCardDir);
    assert.ok(coord);
    assert.equal(coord.projectGroupName, "社区伴侣项目组");

    const handoff = await engine.handoffToProjectLead({
      targetProject: projCardDir,
      title: "核对持仓词表",
      findings: "只读核查完成",
      requestedAction: "请更新词表",
    });
    assert.equal(handoff.ok, true);
    assert.equal(handoff.leadTitle, "社区伴侣项目组");

    // 3) Hot rename `.company/agent-card.json` (mtime changes) takes effect immediately
    await writeAgentCard(projCardDir, "社区伴侣新工作室 · ChatCompanion Next", 5_000);
    const resolvedAfterRename = await engine.resolveLatestProjectGroupName(projCardDir, {
      workspaceId: "wks_chatcompanion",
      labelsCompany: "旧社区机器人工作室 · LegacyChat",
    });
    assert.equal(resolvedAfterRename, "社区伴侣新工作室");

    const coordAfterRename = await engine.resolveCompanyCoordinator(projCardDir);
    assert.ok(coordAfterRename);
    assert.equal(coordAfterRename.projectGroupName, "社区伴侣新工作室");

    // 4) `createApproval` Magic Link uses the latest agent-card name as sourceGroup
    await engine.createApproval({
      title: "发布新版本",
      actionSummary: "方案 A（推荐）：立即发布\n方案 B：暂缓发布",
      riskLevel: "medium",
      followUpPrompt: "按老板选择的方案继续执行发布。",
      cwd: projCardDir,
      triggerName: "旧社区机器人工作室",
    });
    const approvalMsg = store.get().messages.at(-1)?.text ?? "";
    assert.match(approvalMsg, /社区伴侣新工作室/);
    assert.doesNotMatch(approvalMsg, /旧社区机器人工作室/);
    const tokenMatch = approvalMsg.match(/https:\/\/approve\.example\.test\/a\/([A-Za-z0-9_-]+)/);
    assert.ok(tokenMatch, `Expected magic link URL in: ${approvalMsg}`);
    const linkRec = await engine.approvalLinks.getByToken(tokenMatch[1]);
    assert.ok(linkRec);
    assert.equal(linkRec.sourceGroup, "社区伴侣新工作室");

    // 5) Without agent-card.json, Paseo Workspace title overrides stale `labels.company`
    const resolvedFromWs = await engine.resolveLatestProjectGroupName(projWsOnlyDir, {
      workspaceId: "wks_ws_only",
      labelsCompany: "过期标签公司",
    });
    assert.equal(resolvedFromWs, "星辰研究工作室");

    // 6) Without agent-card.json and without workspace title, falls back to `labels.company` -> dir basename
    const resolvedFromLabel = await engine.resolveLatestProjectGroupName(projLabelOnlyDir, {
      labelsCompany: "回退标签团队",
    });
    assert.equal(resolvedFromLabel, "回退标签团队");

    const resolvedFromBasename = await engine.resolveLatestProjectGroupName(projLabelOnlyDir);
    assert.equal(resolvedFromBasename, "label-repo项目组");
  } finally {
    await engine.stop();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
