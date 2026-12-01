import assert from "node:assert/strict";
import test from "node:test";
import { detectPendingDecisionFromReply } from "../server/bridge.ts";

test("T-059: incident 8234 conditional future callback commitments NEVER trigger pending decision", () => {
  const incident8234 =
    "已立即派发实盘执行组按方案 B 执行，正在核对下单与风控限额；若满额将立即回传请您确认撤单。";
  assert.equal(detectPendingDecisionFromReply(incident8234), false);

  const incident8234WithComma =
    "已立即派发实盘执行组按方案 B 执行。若检测到库存或配额满额，将立即回传请您确认撤单。";
  assert.equal(detectPendingDecisionFromReply(incident8234WithComma), false);

  const deferredCondition =
    "已启动后台巡检，如遇异常波动届时会再通知您确认是否降频。";
  assert.equal(detectPendingDecisionFromReply(deferredCondition), false);

  const onceCondition =
    "已在途执行增量同步，一旦触发风控阈值随后会立即上报请您确认处理。";
  assert.equal(detectPendingDecisionFromReply(onceCondition), false);
});

test("T-059: incident 9290 technical '在 /spc 支付选卡' prose and pure dispatch acks NEVER trigger pending decision", () => {
  const incident9290 =
    "收到两项批示，已按增量派发推进：1）已调整支付风控白名单；2）在 /spc 支付选卡阶段增加自动重试与日志打点，结果返回后第一时间汇报。";
  assert.equal(detectPendingDecisionFromReply(incident9290), false);

  const bareTechProse =
    "当前自动化脚本在 /spc 支付选卡步骤完成信用卡匹配，然后进入确认页核对金额。";
  assert.equal(detectPendingDecisionFromReply(bareTechProse), false);

  const pureDispatchAck =
    "收到您的批示，已按增量派发后台研发组与实盘执行组同步推进，已在途执行，结果返回后立即汇报。";
  assert.equal(detectPendingDecisionFromReply(pureDispatchAck), false);
});

test("T-059: real A/B decisions (including T-056 Markdown bold) and direct single-choice approvals STILL trigger 100%", () => {
  const realT056BoldAB = [
    "已完成只读排查，给出两个可选方案：",
    "- **方案 A（推荐）**：接入本机共享词表真源并热加载。",
    "- **方案 B**：维持现有静态配置不变。",
    "请回复 **「方案 A / 方案 B」**，批复后立即启动实施。",
  ].join("\n");
  assert.equal(detectPendingDecisionFromReply(realT056BoldAB), true);

  const realExplicitChoose =
    "当前有两套可行路径，请您从方案 A 和方案 B 中选一个继续推进。";
  assert.equal(detectPendingDecisionFromReply(realExplicitChoose), true);

  const realConditionalNow =
    "如果没问题，请老板拍板是否现在合并上线。";
  assert.equal(detectPendingDecisionFromReply(realConditionalNow), true);

  const realSingleApproval =
    "检测到该订单已超单日预算上限，请您确认是否立即执行撤单？";
  assert.equal(detectPendingDecisionFromReply(realSingleApproval), true);

  const realEscalate =
    "[ESCALATE] 涉及外发邮件动作，请老板批示是否放行。";
  assert.equal(detectPendingDecisionFromReply(realEscalate), true);
});
