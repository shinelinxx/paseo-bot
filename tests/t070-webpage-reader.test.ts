import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProactiveEngine } from "../server/engine.ts";
import { classifyMessageTier } from "../server/router.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import {
  extractBalancedElementInnerHtml,
  isPrivateOrReservedIp,
  parseWeChatArticleHtml,
  readWebpage,
  validatePublicWebUrl,
} from "../server/webpage-reader.ts";

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];

test("T-070b: strict SSRF validation blocks private IPs, credentials, non-http protocols, DNS rebinding, and private redirects", async () => {
  const blockedUrls = [
    "file:///etc/passwd",
    "ftp://mp.weixin.qq.com/s/demo",
    "https://user:pass@mp.weixin.qq.com/s/demo",
    "http://localhost:3000/admin",
    "http://127.0.0.1:16789/inbound",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.8/internal",
    "http://[::1]:8080/",
    "http://mybox.local/status",
  ];
  for (const url of blockedUrls) {
    const check = validatePublicWebUrl(url);
    assert.equal(check.ok, false, `Expected ${url} to be blocked`);
    if (!check.ok) {
      assert.equal(check.status, "ssrf_blocked");
    }
  }

  assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);

  // DNS resolving to RFC1918 private IP must be blocked before fetch
  let fetchCalled = 0;
  const dnsBlocked = await readWebpage("https://rebind.example.com/article", {
    dnsLookupImpl: async () => [{ address: "192.168.1.20", family: 4 }],
    fetchImpl: (async () => {
      fetchCalled += 1;
      return new Response("secret");
    }) as typeof fetch,
  });
  assert.equal(dnsBlocked.ok, false);
  assert.equal(dnsBlocked.status, "ssrf_blocked");
  assert.equal(fetchCalled, 0);

  // Redirect to loopback must be blocked
  const redirectBlocked = await readWebpage("https://example.com/go", {
    dnsLookupImpl: PUBLIC_DNS,
    fetchImpl: (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:16789/api/approval" },
      })) as typeof fetch,
  });
  assert.equal(redirectBlocked.ok, false);
  assert.equal(redirectBlocked.status, "ssrf_blocked");
});

test("T-070b: balanced-div extractor reads deeply nested WeChat #js_content, metadata, and image-heavy fallback", async () => {
  const nestedHtml = `
    <html>
      <head>
        <meta property="og:title" content="测试公众号深度文章 &amp; 指南" />
        <meta property="og:description" content="文章简要摘要" />
        <meta name="author" content="开源技术周刊" />
      </head>
      <body>
        <script>var ct = "1764207564";</script>
        <div id="js_content" style="visibility: hidden;">
          <section>
            <div class="inner-box">
              <p>第一段：嵌套 div 后的正文内容必须完整保留。</p>
            </div>
            <div><p>第二段：包含关键结论与配图说明。</p></div>
            <img data-src="https://mmbiz.qpic.cn/demo1.png" />
            <img data-src="https://mmbiz.qpic.cn/demo2.png" />
          </section>
        </div>
        <div id="js_tags">底部无关标签</div>
      </body>
    </html>
  `;

  const inner = extractBalancedElementInnerHtml(nestedHtml, "js_content");
  assert.ok(inner && inner.includes("第二段：包含关键结论与配图说明"));
  assert.ok(!inner.includes("底部无关标签"));

  const parsed = await readWebpage("https://mp.weixin.qq.com/s/demoArticle123", {
    dnsLookupImpl: PUBLIC_DNS,
    fetchImpl: (async () =>
      new Response(nestedHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.sourceType, "wechat_mp");
  assert.equal(parsed.title, "测试公众号深度文章 & 指南");
  assert.equal(parsed.author, "开源技术周刊");
  assert.ok(parsed.publishedAt?.startsWith("2025-11-27"));
  assert.equal(parsed.imageCount, 2);
  assert.equal(parsed.imageHeavy, false);
  assert.ok(parsed.content?.includes("第一段：嵌套 div 后的正文内容必须完整保留。"));
  assert.ok(parsed.content?.includes("第二段：包含关键结论与配图说明。"));

  // Image-heavy poster article falls back cleanly to og:description
  const posterHtml = `
    <html>
      <head>
        <meta property="og:title" content="周年庆海报活动" />
        <meta property="og:description" content="限时福利活动海报说明" />
        <meta name="author" content="示例助手" />
      </head>
      <body>
        <div id="js_content"><section><img data-src="https://mmbiz.qpic.cn/poster.jpg" /></section></div>
      </body>
    </html>
  `;
  const posterRes = parseWeChatArticleHtml(posterHtml, "https://mp.weixin.qq.com/s/poster1");
  assert.equal(posterRes.ok, true);
  assert.equal(posterRes.imageHeavy, true);
  assert.equal(posterRes.imageCount, 1);
  assert.ok(posterRes.content?.includes("限时福利活动海报说明"));
});

test("T-070b: WeChat captcha/deleted degrade honestly with zero retries; Xiaohongshu recommends paseo_browser with zero HTTP calls", async () => {
  // 1. Captcha blocked -> zero retry
  let captchaCalls = 0;
  const captchaRes = await readWebpage("https://mp.weixin.qq.com/s/captchaDemo", {
    dnsLookupImpl: PUBLIC_DNS,
    fetchImpl: (async () => {
      captchaCalls += 1;
      return new Response(
        "<html><body><script>location.href='/mp/wappoc_appmsgcaptcha?secitptpage=1'</script></body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as typeof fetch,
  });
  assert.equal(captchaRes.ok, false);
  assert.equal(captchaRes.status, "captcha_blocked");
  assert.equal(captchaCalls, 1, "Must NEVER retry on captcha");

  // 2. Deleted article -> zero retry
  let deletedCalls = 0;
  const deletedRes = await readWebpage("https://mp.weixin.qq.com/s/deletedDemo", {
    dnsLookupImpl: PUBLIC_DNS,
    fetchImpl: (async () => {
      deletedCalls += 1;
      return new Response("<html><body><p>该内容已被发布者删除</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch,
  });
  assert.equal(deletedRes.ok, false);
  assert.equal(deletedRes.status, "deleted");
  assert.equal(deletedCalls, 1);

  // 3. Xiaohongshu / xhslink -> immediately returns login_required + recommendedStrategy: "paseo_browser" with 0 fetch calls
  let xhsFetchCalls = 0;
  for (const xhsUrl of [
    "https://www.xiaohongshu.com/explore/6741234567890abcdef",
    "http://xhslink.com/a/DemoShortCode",
  ]) {
    const xhsRes = await readWebpage(xhsUrl, {
      dnsLookupImpl: PUBLIC_DNS,
      fetchImpl: (async () => {
        xhsFetchCalls += 1;
        return new Response("should not be called");
      }) as typeof fetch,
    });
    assert.equal(xhsRes.ok, false);
    assert.equal(xhsRes.status, "login_required");
    assert.equal(xhsRes.sourceType, "xiaohongshu");
    assert.equal(xhsRes.recommendedStrategy, "paseo_browser");
    assert.ok(xhsRes.message.includes("browser_new_tab"));
  }
  assert.equal(xhsFetchCalls, 0);
});

test("T-070b: generic webpage extraction, butler-general compact tool injection, and L2 router classification", async () => {
  const html = `
    <html>
      <head><title>Open Source Release Notes</title></head>
      <body>
        <nav>Navigation Menu</nav>
        <article>
          <h1>Release v2.0</h1>
          <p>Added zero-dependency article extraction and strict SSRF guardrails.</p>
        </article>
        <footer>Copyright Footer</footer>
      </body>
    </html>
  `;
  const webRes = await readWebpage("https://example.org/release", {
    dnsLookupImpl: PUBLIC_DNS,
    fetchImpl: (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });
  assert.equal(webRes.ok, true);
  assert.equal(webRes.sourceType, "generic");
  assert.equal(webRes.title, "Open Source Release Notes");
  assert.ok(webRes.content?.includes("Added zero-dependency article extraction"));
  assert.ok(!webRes.content?.includes("Navigation Menu"));

  // Router sends WeChat/Xiaohongshu/forwarded-card messages directly to L2
  for (const msg of [
    "帮我总结一下 https://mp.weixin.qq.com/s/demo123",
    "mp.weixin.qq.com/s/demo456 讲了啥",
    "看看这篇小红书 xhslink.com/a/abc123",
    "[分享文章卡片] 标题：示例文章｜来源：示例公众号",
  ]) {
    const tier = classifyMessageTier({ text: msg });
    assert.equal(tier.tier, "L2", `Expected L2 routing for: ${msg}`);
  }

  // Tool registration injects paseo_bot_read_webpage into butler-general while keeping compact 8-tool cap
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t070-tools-"));
  try {
    const store = new BotStateStore(tmpDir);
    await store.load();
    const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
    type HookCallback = (
      ev: { request: Record<string, unknown> },
      ctx: { paseo: unknown },
    ) => Promise<Record<string, unknown> | undefined>;
    const hooks: HookCallback[] = [];
    const fakeServer = {
      addHook: (_name: string, fn: HookCallback) => {
        hooks.push(fn);
        return () => undefined;
      },
    };
    registerBotAgentTools(
      fakeServer as unknown as Parameters<typeof registerBotAgentTools>[0],
      engine,
    );
    assert.ok(hooks.length > 0);
    const out = await hooks[0](
      {
        request: {
          purpose: "chat",
          cwd: tmpDir,
          labels: { "paseo-bot/role": "butler-general", "paseo-bot/tier": "L2" },
          tools: [],
          appendSystemPrompt: [],
        },
      },
      { paseo: null },
    );
    const tools = (out?.tools ?? []) as Array<{ name: string }>;
    const toolNames = tools.map((t) => t.name);
    assert.ok(toolNames.length <= 8, `butler-general tool list must stay compact (got ${toolNames.length})`);
    assert.ok(toolNames.includes("paseo_bot_list_projects"));
    assert.ok(toolNames.includes("paseo_bot_handoff_to_project_lead"));
    assert.ok(toolNames.includes("paseo_bot_request_approval"));
    assert.ok(toolNames.includes("paseo_bot_read_webpage"));
    await engine.stop();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
