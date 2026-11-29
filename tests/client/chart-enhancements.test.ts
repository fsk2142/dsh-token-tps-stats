import { beforeEach, describe, expect, it } from "vitest";

import {
  clearPillElement,
  getChartState,
  readPillRect,
  resetChartStateForTests,
  setPillElement,
  toggleChart,
  type ChartAnchor,
  type PillElementLike,
} from "../../src/client/chart-store";
import type { SessionStream } from "../../src/client/session-store";
import { nearestPointIndex, plotLeftOf } from "../../src/client/tps-chart";

const anchorA: ChartAnchor = { left: 100, top: 200, right: 260, bottom: 220 };
const anchorB: ChartAnchor = { left: 500, top: 200, right: 660, bottom: 220 };
const streamA = { sessionKey: "sA" } as unknown as SessionStream;
const streamB = { sessionKey: "sB" } as unknown as SessionStream;

beforeEach(() => {
  resetChartStateForTests();
});

describe("折线图布局与交互辅助函数", () => {
  it("plotLeftOf 在 3 位数以下保持 32px，4–5 位数自动扩宽防裁切", () => {
    expect(plotLeftOf(50)).toBe(32);
    expect(plotLeftOf(500)).toBe(32);
    expect(plotLeftOf(2_500)).toBeGreaterThanOrEqual(38);
    expect(plotLeftOf(50_000)).toBeGreaterThanOrEqual(45);
  });

  it("nearestPointIndex 准确匹配最近数据点并处理空数组", () => {
    expect(nearestPointIndex([], 10)).toBeUndefined();
    const pts = [
      { x: 0, y: 80 },
      { x: 50, y: 40 },
      { x: 100, y: 20 },
    ];
    expect(nearestPointIndex(pts, 12)).toBe(0);
    expect(nearestPointIndex(pts, 48)).toBe(1);
    expect(nearestPointIndex(pts, 95)).toBe(2);
    expect(nearestPointIndex(pts, Number.NaN)).toBeUndefined();
  });
});

describe("多实例/分屏安全", () => {
  it("clearPillElement 只清理匹配的元素，不误清其他胶囊的 ref", () => {
    const elA = { getBoundingClientRect: () => anchorA };
    const elB = { getBoundingClientRect: () => anchorB };
    setPillElement(elA);
    setPillElement(elB);
    clearPillElement(elA);
    expect(readPillRect()).toEqual(anchorB);
    clearPillElement(elB);
    expect(readPillRect()).toBeUndefined();
  });

  it("弹层已打开时点击另一会话胶囊，直接切换到新会话而非先关闭", () => {
    toggleChart(anchorA, streamA);
    expect(getChartState().open).toBe(true);
    expect(getChartState().stream).toBe(streamA);

    toggleChart(anchorB, streamB);
    expect(getChartState().open).toBe(true);
    expect(getChartState().stream).toBe(streamB);
    expect(getChartState().anchor).toEqual(anchorB);
  });

  it("按会话保存胶囊引用，旧实例卸载不影响当前会话", () => {
    const elA: PillElementLike = { getBoundingClientRect: () => anchorA };
    const elB: PillElementLike = { getBoundingClientRect: () => anchorB };
    setPillElement(elA, streamA);
    setPillElement(elB, streamB);
    expect(readPillRect(streamA)).toEqual(anchorA);
    expect(readPillRect(streamB)).toEqual(anchorB);

    clearPillElement(elA, streamA);
    expect(readPillRect(streamA)).toBeUndefined();
    expect(readPillRect(streamB)).toEqual(anchorB);
  });
});
