import assert from "node:assert/strict";
import test from "node:test";
import {
  computeHiddenPinnedProjects,
  encodeSidebarProjectGroupKey,
  shouldHideSidebarProjectGroup,
} from "../client/sidebar-filter.ts";

test("computeHiddenPinnedProjects hides only projects with pinned workspaces and zero unpinned workspaces", () => {
  const hostId = "srv_cawFlHelfpWp";
  const kbKey = encodeSidebarProjectGroupKey(
    hostId,
    "prj_kb",
    "/home/demo/Documents/KnowledgeBase",
  );
  const mpKey = encodeSidebarProjectGroupKey(
    hostId,
    "prj_mp",
    "/home/demo/Documents/AlphaCommerce",
  );
  const genKey = encodeSidebarProjectGroupKey(
    hostId,
    "prj_gen",
    "/home/demo/Documents/General",
  );
  const quantKey = encodeSidebarProjectGroupKey(
    hostId,
    "prj_quant",
    "/home/demo/Documents/quant-studio",
  );
  const botKey = encodeSidebarProjectGroupKey(
    hostId,
    "prj_bot",
    "/home/demo/Documents/paseo/paseo-bot",
  );

  const spec = computeHiddenPinnedProjects({
    projectGroups: [
      { key: kbKey, title: "KnowledgeBase" },
      { key: mpKey, title: "AlphaCommerce" },
      { key: genKey, title: "General" },
      { key: quantKey, title: "quant-studio" },
      { key: botKey, title: "paseo-bot" },
    ],
    pinnedWorkspaceGroups: [
      { key: kbKey, title: "KnowledgeBase" },
      { key: mpKey, title: "AlphaCommerce" },
      { key: genKey, title: "General" },
    ],
    unpinnedWorkspaceGroups: [
      { key: genKey, title: "General" },
      { key: quantKey, title: "quant-studio" },
    ],
  });

  // AlphaCommerce & KnowledgeBase are pinned with 0 unpinned workspaces -> hidden
  assert.equal(spec.safeDisplayNames.has("AlphaCommerce"), true);
  assert.equal(spec.safeDisplayNames.has("KnowledgeBase"), true);
  assert.equal(
    spec.viewKeys.has(`host:${hostId}:/home/demo/Documents/AlphaCommerce`),
    true,
  );
  assert.equal(spec.viewKeys.has(JSON.stringify([hostId, "prj_mp"])), true);

  // General still has an unpinned workspace -> stays visible
  assert.equal(spec.safeDisplayNames.has("General"), false);
  assert.equal(spec.viewKeys.has(JSON.stringify([hostId, "prj_gen"])), false);

  // quant-studio is unpinned, paseo-bot has 0 pinned -> stay visible
  assert.equal(spec.safeDisplayNames.has("quant-studio"), false);
  assert.equal(spec.safeDisplayNames.has("paseo-bot"), false);

  // Git project matched via safeDisplayNames (viewKey is remote:...)
  assert.equal(
    shouldHideSidebarProjectGroup({
      viewKey: "remote:github.com/demouser/knowledgebase",
      groupLabel: "KnowledgeBase",
      hasVisibleWorkspaceRow: false,
      spec,
    }),
    true,
  );

  // Safety DOM guard: never hide if a visible unpinned workspace row is present
  assert.equal(
    shouldHideSidebarProjectGroup({
      viewKey: `host:${hostId}:/home/demo/Documents/AlphaCommerce`,
      groupLabel: "AlphaCommerce",
      hasVisibleWorkspaceRow: true,
      spec,
    }),
    false,
  );
});

test("computeHiddenPinnedProjects avoids hiding by displayName when two projects share a name and one is visible", () => {
  const hiddenKey = encodeSidebarProjectGroupKey("srv_1", "prj_a", "/tmp/work/app");
  const visibleKey = encodeSidebarProjectGroupKey("srv_2", "prj_b", "/tmp/other/app");

  const spec = computeHiddenPinnedProjects({
    projectGroups: [
      { key: hiddenKey, title: "app" },
      { key: visibleKey, title: "app" },
    ],
    pinnedWorkspaceGroups: [{ key: hiddenKey, title: "app" }],
    unpinnedWorkspaceGroups: [{ key: visibleKey, title: "app" }],
  });

  assert.equal(spec.safeDisplayNames.has("app"), false);
  assert.equal(
    shouldHideSidebarProjectGroup({
      viewKey: "host:srv_1:/tmp/work/app",
      groupLabel: "app",
      hasVisibleWorkspaceRow: false,
      spec,
    }),
    true,
  );
  assert.equal(
    shouldHideSidebarProjectGroup({
      viewKey: "host:srv_2:/tmp/other/app",
      groupLabel: "app",
      hasVisibleWorkspaceRow: false,
      spec,
    }),
    false,
  );
});
