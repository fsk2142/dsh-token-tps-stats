import { describe, expect, it } from "vitest";

import { createTokenCalibrator, TOKEN_CALIBRATOR_CONSTANTS } from "../../src/client/token-calibrator";

function assistantNode(turn: number, step: number, outputTokens: number, blocks?: readonly unknown[]) {
  return { kind: "assistant", turn, step, usage: { outputTokens }, ...(blocks === undefined ? {} : { blocks }) };
}

describe("在线 Token 系数自适应校准", () => {
  it("初始校准系数为 1.0", () => {
    const calibrator = createTokenCalibrator();
    expect(calibrator.scale()).toBe(1);
  });

  it("连续多步结算后按 EWMA 收敛到真实分词比率", () => {
    const calibrator = createTokenCalibrator();
    // 假设中文 BPE 实际产出仅为启发式估算的 0.65 倍
    for (let step = 1; step <= 8; step += 1) {
      calibrator.recordEstimate(1, step, 100);
      calibrator.observeCompleted([assistantNode(1, step, 65)]);
    }
    expect(calibrator.scale()).toBeLessThan(0.72);
    expect(calibrator.scale()).toBeGreaterThan(0.64);
  });

  it("忽略极短步（小于最小样本阈值）避免噪声拉偏", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 10);
    calibrator.observeCompleted([assistantNode(1, 1, 20)]);
    expect(calibrator.scale()).toBe(1);
  });

  it("跳过疑似包含不可见工具调用参数的异常高比率步骤", () => {
    const calibrator = createTokenCalibrator();
    // 可见正文估算 50 token，但结算含大量工具 JSON 共 300 token（比值 6.0 > 2.2）
    calibrator.recordEstimate(1, 1, 50);
    calibrator.observeCompleted([assistantNode(1, 1, 300)]);
    expect(calibrator.scale()).toBe(1);
  });

  it("含工具调用块的步骤不参与可见文本校准", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([
      assistantNode(1, 1, 120, [
        { kind: "text", text: "可见正文" },
        { kind: "tool-call", callId: "call-1", name: "read", argsRaw: "{}" },
      ]),
    ]);
    expect(calibrator.scale()).toBe(1);
  });

  it("修订快照补出 tool-call 或把 usage 更正到非法范围时，撤销旧样本", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([assistantNode(1, 1, 65)]);
    expect(calibrator.scale()).toBeLessThan(1);

    // 修订后该步补出了 tool-call 块，应撤回样本回到 1.0
    calibrator.observeCompleted([
      assistantNode(1, 1, 65, [
        { kind: "text", text: "可见正文" },
        { kind: "tool-call", callId: "call-1", name: "read", argsRaw: "{}" },
      ]),
    ]);
    expect(calibrator.scale()).toBe(1);

    // 另一步先合法校准，后被更正为越界 usage，也应撤回回到 1.0
    calibrator.recordEstimate(1, 2, 100);
    calibrator.observeCompleted([assistantNode(1, 2, 70)]);
    expect(calibrator.scale()).toBeLessThan(1);
    calibrator.observeCompleted([assistantNode(1, 2, 500)]);
    expect(calibrator.scale()).toBe(1);
  });

  it("结算 usage 被更正时会按新值重新校准", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([assistantNode(1, 1, 50)]);
    const first = calibrator.scale();
    expect(first).toBeLessThan(1);

    calibrator.observeCompleted([assistantNode(1, 1, 80)]);
    expect(calibrator.scale()).toBeGreaterThan(first);
  });

  it("重试文本变短时替换旧估算，而不是保留历史最大值", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 1_000);
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([assistantNode(1, 1, 65)]);
    expect(calibrator.scale()).toBeLessThan(0.9);
  });

  it("重试使旧校准样本失效，新样本非法时回到未校准", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([assistantNode(1, 1, 65)]);
    expect(calibrator.scale()).toBeLessThan(1);

    calibrator.recordEstimate(1, 1, 50);
    calibrator.observeCompleted([assistantNode(1, 1, 500)]);
    expect(calibrator.scale()).toBe(1);
  });

  it("结算后估算被更正时会重新评估同一样本", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    calibrator.observeCompleted([assistantNode(1, 1, 30)]);
    expect(calibrator.scale()).toBe(1);

    calibrator.recordEstimate(1, 1, 40);
    calibrator.observeCompleted([assistantNode(1, 1, 30)]);
    expect(calibrator.scale()).toBeLessThan(1);
  });

  it("系数始终钳在安全区间内，且同一步不重复计入", () => {
    const calibrator = createTokenCalibrator();
    calibrator.recordEstimate(1, 1, 100);
    const nodes = [assistantNode(1, 1, 200)];
    calibrator.observeCompleted(nodes);
    const afterFirst = calibrator.scale();
    // 传入新数组引用但包含同一步，不应二次叠加
    calibrator.observeCompleted([...nodes]);
    expect(calibrator.scale()).toBe(afterFirst);
    expect(afterFirst).toBeLessThanOrEqual(TOKEN_CALIBRATOR_CONSTANTS.maxScale);
    expect(afterFirst).toBeGreaterThanOrEqual(TOKEN_CALIBRATOR_CONSTANTS.minScale);
  });
});
