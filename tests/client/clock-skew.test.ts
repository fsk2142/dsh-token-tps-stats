import { afterEach, describe, expect, it, vi } from "vitest";

import { observeOutputEvents, type SessionEventSource } from "../../src/client/session-events";
import { countChars, createTpsMeter } from "../../src/client/tps-meter";

const base = 1_790_000_000_000;

function createSource() {
  const listeners = new Set<() => void>();
  let revision = 1;
  let seq = 0;
  let change: { kind: string; entries: readonly unknown[] } = { kind: "replace", entries: [] };
  const source: SessionEventSource = {
    getSnapshot: () => ({ revision, change }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const emit = (entries: { time: number; text: string }[], seqs?: readonly number[]): void => {
    revision += 1;
    change = {
      kind: "append",
      entries: entries.map((item, index) => ({
        type: "transient",
        event: {
          type: "assistant/live-chunk",
          seq: seqs?.[index] ?? ++seq,
          time: item.time,
          data: { chunk: { type: "text-delta", text: item.text } },
        },
      })),
    };
    for (const listener of listeners) listener();
  };
  return { source, emit };
}

afterEach(() => vi.useRealTimers());

describe("宿主-浏览器时钟偏差防护", () => {
  it("宿主时钟慢于浏览器 4 秒时，连续流式输出不会衰减归零", () => {
    vi.useFakeTimers();
    const skewMs = 4_000;
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    // 每 100ms 产生 10 个中文字符（10 token → 100 tok/s），但宿主 event.time 慢了 4 秒
    for (let i = 1; i <= 30; i += 1) {
      const localNow = base + i * 100;
      vi.setSystemTime(localNow);
      emit([{ time: localNow - skewMs, text: "中".repeat(10) }]);
    }
    const reading = meter.reading(base + 30 * 100);
    stop();

    expect(reading).toBeGreaterThan(80);
    expect(reading).toBeLessThan(115);
  });

  it("宿主时钟慢于浏览器 4 秒时，两批短步也不会衰减归零", () => {
    vi.useFakeTimers();
    const skewMs = 4_000;
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    for (let i = 1; i <= 2; i += 1) {
      const localNow = base + i * 100;
      vi.setSystemTime(localNow);
      emit([{ time: localNow - skewMs, text: "中".repeat(10) }]);
    }
    const reading = meter.reading(base + 300);
    stop();

    expect(reading).toBeGreaterThan(0.5);
  });

  it("迟到重放的旧 append 不会锁定偏移或产生当前尖峰", () => {
    vi.useFakeTimers();
    vi.setSystemTime(base + 60_000);
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    emit([{ time: base + 40_000, text: "中".repeat(100) }], [1]);
    emit([{ time: base + 40_100, text: "中".repeat(100) }], [2]);
    emit([{ time: base + 40_200, text: "中".repeat(100) }], [3]);
    expect(meter.reading(base + 60_100)).toBe(0);

    // 新 seq 的正常输出仍能对齐并显示，证明迟到包没有污染状态机。
    vi.setSystemTime(base + 60_200);
    emit([{ time: base + 60_100, text: "中".repeat(10) }], [4]);
    expect(meter.reading(base + 60_300)).toBeGreaterThan(0);
    stop();
  });

  it("连续多批迟到积压包不会由第 2 批劫持 offset 把旧积压搬到当前", () => {
    vi.useFakeTimers();
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    // 先建立正常准点基线（offset = 0）
    vi.setSystemTime(base + 1_000);
    emit([{ time: base + 1_000, text: "中".repeat(10) }], [1]);

    // 标签页卡顿 3 秒后，连续两个回调吐出 3 秒前的旧积压（各 100 token）
    vi.setSystemTime(base + 4_000);
    emit([{ time: base + 1_100, text: "中".repeat(100) }], [2]);
    vi.setSystemTime(base + 4_050);
    emit([{ time: base + 1_200, text: "中".repeat(100) }], [3]);

    // 两批积压都应保持 ~2.85s 迟到衰减，而不是被第 2 批改写 offset 后冲出假尖峰
    expect(meter.reading(base + 4_150)).toBeLessThan(15);
    stop();
  });

  it("被时钟对齐器拒绝的异常超前 seq 不会阻断后续正常批次", () => {
    vi.useFakeTimers();
    const { source, emit } = createSource();
    const batches: number[] = [];
    const stop = observeOutputEvents(source, (batch) => batches.push(batch.tokens));

    vi.setSystemTime(base + 60_000);
    // 严重过期的异常包携带高 seq（999），被 alignClock 拒绝，不应污染 lastSeq
    emit([{ time: base + 1_000, text: "中".repeat(50) }], [999]);
    expect(batches).toEqual([]);

    vi.setSystemTime(base + 60_100);
    emit([{ time: base + 60_100, text: "中".repeat(10) }], [10]);
    expect(batches).toEqual([10]);
    stop();
  });

  it("同一 append 批次混入旧 seq 时只计新条目", () => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const { source, emit } = createSource();
    const batches: number[] = [];
    const stop = observeOutputEvents(source, (batch) => batches.push(batch.tokens));

    emit([{ time: base, text: "中".repeat(10) }], [2]);
    emit([
      { time: base + 100, text: "中".repeat(10) },
      { time: base - 1_000, text: "中".repeat(100) },
    ], [3, 2]);
    expect(batches).toEqual([10, 10]);
    stop();
  });

  it("宿主时钟快于浏览器 4 秒时，多帧批次仍保持区间积分而不退化为点冲激", () => {
    vi.useFakeTimers();
    const skewMs = 4_000;
    vi.setSystemTime(base);
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    // 2 秒跨度内 200 token（真实速率 100 tok/s），但宿主时间比本地快 4 秒
    emit([
      { time: base + skewMs - 2_000, text: "中".repeat(100) },
      { time: base + skewMs, text: "中".repeat(100) },
    ]);
    const reading = meter.reading(base + 100);
    stop();

    expect(reading).toBeGreaterThan(60);
    expect(reading).toBeLessThan(120);
  });

  it("时钟校正后锁定偏移会重估，不停留在旧值", () => {
    vi.useFakeTimers();
    const { source, emit } = createSource();
    const meter = createTpsMeter();
    const stop = observeOutputEvents(source, (batch, receivedAt) => {
      meter.push(batch.tokens, batch.at, receivedAt, batch.from);
    });

    for (let i = 1; i <= 4; i += 1) {
      const localNow = base + i * 100;
      vi.setSystemTime(localNow);
      emit([{ time: localNow + 4_000, text: "中".repeat(10) }]);
    }
    // 宿主时钟向前校正 2 秒：offset 应从 -4000 变为 -2000。
    for (let i = 5; i <= 8; i += 1) {
      const localNow = base + i * 100;
      vi.setSystemTime(localNow);
      emit([{ time: localNow + 2_000, text: "中".repeat(10) }]);
    }
    expect(meter.reading(base + 900)).toBeGreaterThan(20);
    stop();
  });

  it("非有限的 from 参数不会污染速度计状态", () => {
    const meter = createTpsMeter();
    expect(meter.push(50, base, base, Number.NaN)).toBe(false);
    expect(meter.push(50, base, base, -Infinity)).toBe(false);
    expect(meter.push(50, base, base, base + 1)).toBe(false);
    expect(meter.reading(base + 100)).toBe(0);
  });

  it("countChars 零分配实现正确识别 CJK 扩展 B 代理对与 emoji", () => {
    // 𠀀 (U+20000) 是 CJK 扩展 B 汉字（代理对），😀 是 emoji（代理对，非 CJK）
    expect(countChars("𠀀😀中a")).toEqual({ cjk: 2, other: 2 });
  });
});
