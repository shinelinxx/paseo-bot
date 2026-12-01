import assert from "node:assert/strict";
import test from "node:test";
import { FALLBACK_PROMPT_TEMPLATES } from "../server/prompts.ts";
import {
  applySensorWatermarkAndL0Filter,
  classifyL0EmailNoise,
  isBrokerHighRiskEmail,
  isBrokerRoutineEmail,
  type SensorMailEvent,
} from "../server/sensors.ts";

test("T-054: L0 broker routine filter drops monthly/daily statements, trade confirmations, and routine pushes at 0 Token", () => {
  const routineCases: SensorMailEvent[] = [
    {
      id: "b_monthly_demobroker",
      from: "service@broker-example.com",
      subject: "示例证券 2026年11月月结单通知",
      snippet: "尊敬的客户，您的2026年11月电子月结单已生成，请登录App查看。",
    },
    {
      id: "b_daily_statement",
      from: "statement@securities.example.com",
      subject: "每日日结单与交割单已发送",
      snippet: "您今日的证券交割单与交易确认单已备妥，请查阅附件。",
    },
    {
      id: "b_electronic_statement_with_bill_word",
      from: "notice@futu-example.com",
      subject: "富途证券 电子对账单通知",
      snippet: "您的11月电子对账单及持仓明细已生成，包含本月资产与分红记录。",
    },
    {
      id: "b_routine_promo_and_dividend",
      from: "news@securities.example.com",
      subject: "华盛证券：港美股收盘行情周报与免佣活动",
      snippet: "新股打新礼遇与例行市场资讯推送，点击查看详情。",
    },
    {
      id: "b_english_trade_confirm",
      from: "noreply@quant-example.com",
      subject: "Interactive Brokers Activity Statement & Trade Confirmation",
      snippet: "Your monthly account statement and dividend advice are ready.",
    },
  ];

  for (const mail of routineCases) {
    assert.equal(
      isBrokerRoutineEmail(mail),
      true,
      `Expected routine broker mail ${mail.id} to match isBrokerRoutineEmail`,
    );
    assert.equal(
      classifyL0EmailNoise(mail, []),
      "l0_broker_routine",
      `Expected routine broker mail ${mail.id} to be filtered at L0`,
    );
  }
});

test("T-054: High-risk circuit breaker NEVER swallows margin calls, liquidations, freezes, defaults, payment failures, or security alerts", () => {
  const highRiskCases: SensorMailEvent[] = [
    {
      id: "hr_margin_call",
      from: "no-reply@broker-example.com",
      subject: "示例证券追保通知（Margin Call）",
      snippet: "您的账户维持保证金不足，附日结单明细，请于今日前补仓。unsubscribe",
    },
    {
      id: "hr_liquidation",
      from: "risk@securities.example.com",
      subject: "紧急：账户面临强平/爆仓风险提醒",
      snippet: "如未及时补充资金将触发强制平仓。",
    },
    {
      id: "hr_frozen_restricted",
      from: "compliance@quant-example.com",
      subject: "Interactive Brokers: Account Restricted / 账户冻结通知",
      snippet: "您的证券账户目前处于受限状态，已暂停交易。",
    },
    {
      id: "hr_default_payment_failed",
      from: "billing@broker-example.com",
      subject: "证券账户扣款失败及欠款违约提醒",
      snippet: "您的融资利息扣款失败，请尽快处理以免产生违约记录。",
    },
    {
      id: "hr_unusual_login",
      from: "no-reply@securities.example.com",
      subject: "示例证券安全提醒：检测到异地登录",
      snippet: "检测到新设备异常登录，如非本人操作请立即修改密码（月结单服务）。",
    },
  ];

  for (const mail of highRiskCases) {
    assert.equal(
      isBrokerHighRiskEmail(mail),
      true,
      `Expected high-risk mail ${mail.id} to trigger circuit breaker`,
    );
    assert.equal(
      isBrokerRoutineEmail(mail),
      false,
      `Expected high-risk mail ${mail.id} NOT to be classified as routine`,
    );
    assert.equal(
      classifyL0EmailNoise(mail, []),
      null,
      `Expected high-risk mail ${mail.id} to pass through L0 to L1`,
    );
  }
});

test("T-054: Non-broker bills and credit card statements are NOT falsely swallowed by broker filter", () => {
  const nonBrokerCases: SensorMailEvent[] = [
    {
      id: "nb_credit_card_cn",
      from: "creditcard@bank.example.com",
      subject: "招商银行信用卡 2026年11月电子对账单",
      snippet: "本期应还金额 ¥5,200.00，最后还款日 12月15日。",
    },
    {
      id: "nb_credit_card_hk",
      from: "cards@hsbc.example.com",
      subject: "信用卡月结单已备妥",
      snippet: "请于到期日前完成最低还款或全额还款。",
    },
    {
      id: "nb_stripe_invoice",
      from: "billing@stripe.com",
      subject: "Your Stripe Invoice #8821",
      snippet: "Your card was charged $42.00.",
    },
  ];

  for (const mail of nonBrokerCases) {
    assert.equal(
      isBrokerRoutineEmail(mail),
      false,
      `Expected non-broker mail ${mail.id} NOT to match broker routine filter`,
    );
    assert.equal(
      classifyL0EmailNoise(mail, []),
      null,
      `Expected non-broker high-value mail ${mail.id} to pass through L0`,
    );
  }
});

test("T-054: applySensorWatermarkAndL0Filter filters routine broker batch at 0 Token while passing high-risk alert", () => {
  const stage1 = applySensorWatermarkAndL0Filter(
    {
      watermark: "seen_0",
      seenIds: ["seen_0"],
      muteRules: [],
    },
    [
      {
        id: "m_broker_monthly",
        from: "service@broker.example.com",
        subject: "示例证券 11月月结单",
        snippet: "请查收您的月结单。",
      },
      {
        id: "m_broker_margin",
        from: "risk@broker.example.com",
        subject: "示例证券追保通知 Margin Call",
        snippet: "保证金不足面临强平风险，请及时补仓。",
      },
      {
        id: "seen_0",
        from: "old@example.com",
        subject: "Old",
        snippet: "Old",
      },
    ],
  );

  assert.equal(stage1.initialWatermarkInitialized, false);
  assert.equal(stage1.l0FilteredCount, 1);
  assert.equal(stage1.filterReasons["m_broker_monthly"], "l0_broker_routine");
  assert.deepEqual(
    stage1.candidates.map((c) => c.id),
    ["m_broker_margin"],
  );
});

test("T-054: Fallback email-sensor-triage prompt documents broker routine silence and high-risk override", () => {
  const fallback = FALLBACK_PROMPT_TEMPLATES["email-sensor-triage"];
  assert.match(fallback, /月结单/);
  assert.match(fallback, /日结单/);
  assert.match(fallback, /交割单/);
  assert.match(fallback, /追保/);
  assert.match(fallback, /强平/);
});
