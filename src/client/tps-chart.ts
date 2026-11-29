/**
 * **折线图弹层**（2026-11-12，第 3 步）。
 *
 * ## 挂在哪、为什么不挂在胶囊里面
 *
 * 胶囊在 `conversation.composer.dock` —— 输入框下方、处在会滚动/被裁剪的容器里。
 * 把弹层画在那里，浮层会被那一行切掉（胶囊自己只有 20px 高）。所以弹层注册进
 * `shell.overlay`：宿主对它的描述是「横贯整帧的浮层，在所有列之上，也不在它们的
 * 滚动容器里」，正是浮层该待的地方。
 *
 * 两者不共享 React 树，只通过 {@link module:./chart-store} 交换「开没开 / 锚点 /
 * 时长」三个纯数据。
 *
 * ## 为什么弹层是 `position: fixed` + 每次重画都重算坐标
 *
 * `shell.overlay` 本身是个不占位的层。弹层摆在胶囊**正上方**（上方空间不够时摆到
 * 下方），坐标来自胶囊自己的 `getBoundingClientRect()`。弹层开着时用户可能滚动
 * 页面或拖动窗口，所以**每次重画都重新读一次**（读自己的元素是允许的；不是去读
 * 别人的 DOM 来「猜」排版）。
 *
 * ## 表面与刷新
 *
 * 弹层用宿主 `bg-base` 的不透明卡片 + elevation，字体与官方胶囊同一套变量。
 * 实时页每 500ms 推进时间轴；滚动/缩放用 rAF 合并成一次位置重算，且忽略弹层自身
 * 的内部滚动，避免滚动表格时反复重渲染。
 *
 * @module dsh-token-tps-stats/src/client/tps-chart
 */

import { createElement, useEffect, useState, type ReactElement, type ReactNode } from "react";

import { axisScale, buildGeometry } from "./chart-geometry";
import {
  closeChart,
  focusPillElement,
  getChartState,
  readPillRect,
  setChartSeconds,
  setChartSteps,
  setChartTab,
  subscribeChart,
  type ChartAnchor,
  type ChartState,
  type ChartTab,
} from "./chart-store";
import type { DshEvent } from "./dom";
import { PANEL_ATTRIBUTE, PILL_ATTRIBUTE } from "./dom-attributes";
import { formatRatio, formatRate, formatRateWithUnit, formatTokens } from "./format";
import { HELP_LABEL, HELP_SECTIONS } from "./help";
import {
  BUTTON_MARGIN_TOP,
  BUTTON_WIDTH,
  CHART_SVG_HEIGHT,
  HEADER_BUTTON_SIZE,
  PANEL_PADDING_BOTTOM,
  PANEL_PADDING_TOP,
  PANEL_PADDING_X,
  PANEL_WIDTH,
} from "./panel-metrics";
import { panelMaxHeight, panelMinHeightFor, panelPlacement } from "./panel-placement";
import type { SessionStream } from "./session-store";
import { TPS_STEP_RANGES, type StepRow, type TpsStepRange } from "./step-history";
import { HAIRLINE, INK, INK_STRONG, SURFACE, TYPO } from "./styles";
import { TPS_CHART_RANGES, type TpsChartRange, type TpsSeriesPoint, type TpsSeriesSummary } from "./tps-history";

/** 绘图区高度（SVG 单位）：随 {@link CHART_SVG_HEIGHT} 一起放大，用掉多出来的空间。 */
const PLOT_HEIGHT = 99;

/** 绘图区最小左边距：给纵轴刻度标签留位（3 位数以下保持 32px，4~5 位数动态扩宽避免裁切）。 */
const MIN_PLOT_LEFT = 32;

/** 绘图区上边距。 */
const PLOT_TOP = 8;

/** 整个 SVG 的 viewBox 宽（= 弹层内容宽，所以横向不会拉伸变形）。 */
const SVG_WIDTH = PANEL_WIDTH - 2 * PANEL_PADDING_X;

/**
 * 整个 SVG 的 viewBox 高（含底部横轴标签）。
 *
 * **这个数由 {@link CHART_SVG_HEIGHT} 决定**，不是随便挑的：它让时间页的高度
 * 恰好等于「5 步」时的步数页。
 */
const SVG_HEIGHT = CHART_SVG_HEIGHT;

/**
 * 按纵轴最大刻度的位数计算绘图区左边距，避免 4–5 位数刻度超出 `x = 0` 被裁切。
 * @param maxTick - 纵轴最大值。
 * @returns 像素宽度（不小于 {@link MIN_PLOT_LEFT}）。
 */
export function plotLeftOf(maxTick: number): number {
  const digits = formatRate(maxTick).length;
  return Math.max(MIN_PLOT_LEFT, digits * 7 + 10);
}

/**
 * 在按 x 单调递增的点列里找距给定横坐标最近的点下标。
 * @param points - 绘图区内部坐标点列。
 * @param x - 相对绘图区左缘的横坐标。
 * @returns 最近点下标；点列为空时返回 `undefined`。
 */
export function nearestPointIndex(
  points: readonly { readonly x: number; readonly y: number }[],
  x: number,
): number | undefined {
  if (points.length === 0 || !Number.isFinite(x)) return undefined;
  let best = 0;
  let bestDist = Math.abs(points[0]!.x - x);
  for (let i = 1; i < points.length; i += 1) {
    const dist = Math.abs(points[i]!.x - x);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/**
 * 「每步」表格的列宽：步 · 读取 · 输入 · 输出 · 命中 · 速度。
 *
 * 留 20px 余量给经典滚动条：六列 376 + 5 个 4px 间隙 = 396px ≤ 399px。
 */
const STEP_GRID = "40px 74px 74px 54px 58px 76px";

/** 弹层打开时的刷新间隔（毫秒）：时间轴在走，即使没有新帧也要重画。 */
const OPEN_TICK_MS = 500;

/** `?` 展开的那块说明的 id（供 `aria-controls` 指向它）。 */
const HELP_REGION_ID = "token-tps-help";

/** 传给 body 包装层的 flex 样式：保持 `key` 稳定的同时不打断外层 flex 高度拉伸。 */
const BODY_WRAPPER_STYLE = {
  display: "flex",
  flexDirection: "column",
  flex: "1",
  minHeight: 0,
} as const;

/**
 * 找到弹层根节点（`[PANEL_ATTRIBUTE]` 那个）。
 */
function findPanelElement(): { scrollTop: number } | undefined {
  const root = (window as unknown as { document?: { querySelector?: (selector: string) => unknown } }).document;
  if (root === undefined || typeof root.querySelector !== "function") return undefined;
  const found = root.querySelector(`[${PANEL_ATTRIBUTE}]`) as { scrollTop?: number } | null | undefined;
  return found !== null && found !== undefined && typeof found.scrollTop === "number" ? (found as { scrollTop: number }) : undefined;
}

/**
 * 事件目标是否落在带某个标记属性的元素内。
 */
function insideAttribute(target: unknown, attribute: string): boolean {
  let current = target as { parentNode?: unknown; hasAttribute?: (name: string) => boolean } | null;
  let guard = 0;
  while (current !== null && typeof current === "object" && guard < 64) {
    guard += 1;
    if (typeof current.hasAttribute === "function" && current.hasAttribute(attribute)) return true;
    current = current.parentNode as typeof current;
  }
  return false;
}

/**
 * 分段按钮的样式：**选中态**比未选中深一档（否则看不出当前选的是哪个）。
 */
function rangeButtonStyle(active: boolean, width?: number): Record<string, string | number> {
  return {
    border: `1px solid ${active ? INK_STRONG : HAIRLINE}`,
    background: "transparent",
    color: active ? INK_STRONG : INK,
    borderRadius: "6px",
    padding: width === undefined ? "0 8px" : "0 6px",
    height: "22px",
    fontFamily: TYPO.fontFamily,
    fontSize: "11px",
    lineHeight: "20px",
    cursor: "pointer",
    ...(width === undefined ? {} : { width: `${width}px`, boxSizing: "border-box", textAlign: "center" }),
  };
}

/**
 * 时长按钮的显示文案。
 */
function rangeLabel(seconds: TpsChartRange): string {
  if (seconds >= 300) return "5 分钟";
  return seconds >= 180 ? "3 分钟" : "1 分钟";
}

/**
 * 折线图弹层本体。
 *
 * 关闭时返回 `null`（不占位、不注册任何监听）。
 * @returns 元素或 `null`。
 */
export function TpsChart(): unknown {
  const [state, setState] = useState(() => getChartState());
  /** 每次重画的触发器；读数据时再取最新的 `Date.now()`。 */
  const [, setTick] = useState(0);
  /** 口径说明是否展开（**组件本地状态**，不进 `chart-store`）。 */
  const [helpOpen, setHelpOpen] = useState(false);
  /** 实时曲线悬停点下标（`undefined` = 未悬停）。 */
  const [hoverIndex, setHoverIndex] = useState<number | undefined>(undefined);

  useEffect(() => subscribeChart(() => setState(getChartState())), []);

  // 面板关闭或切走页签时清掉悬停态，避免残留旧下标。
  useEffect(() => {
    if (!state.open || state.tab !== "time") setHoverIndex(undefined);
  }, [state.open, state.tab]);

  /*
   * **焦点管理**（2026-11-14 补）：打开时聚焦关闭按钮，关闭时把焦点还给胶囊。
   */
  useEffect(() => {
    if (!state.open) return;
    const element = findPanelElement() as { querySelector?: (selector: string) => { focus?(): void } | null } | undefined;
    const close = element?.querySelector?.('[aria-label="关闭折线图"]');
    if (typeof close?.focus === "function") close.focus();
    return () => focusPillElement(state.stream);
  }, [state.open, state.stream]);

  useEffect(() => {
    if (!state.open) return;
    const refresh = (): void => setTick((tick) => tick + 1);
    if (state.tab === "time") {
      const timer = setInterval(refresh, OPEN_TICK_MS);
      return () => clearInterval(timer);
    }

    // Coalesce rapid step updates.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      if (pending !== undefined) return;
      pending = setTimeout(() => {
        pending = undefined;
        refresh();
      }, OPEN_TICK_MS);
    };
    const stop = state.stream?.steps.subscribe(schedule);
    refresh();
    return () => {
      stop?.();
      if (pending !== undefined) clearTimeout(pending);
    };
  }, [state.open, state.tab, state.stream]);

  useEffect(() => {
    if (!state.open) return;
    const onKey = (event: DshEvent): void => {
      if (event.key !== "Escape") return;
      if (insideAttribute(event.target, PANEL_ATTRIBUTE)) event.stopPropagation?.();
      closeChart();
    };
    const onPointerDown = (event: DshEvent): void => {
      if (insideAttribute(event.target, PANEL_ATTRIBUTE)) return;
      if (insideAttribute(event.target, PILL_ATTRIBUTE)) return;
      closeChart();
    };

    // 两个页签共用 rAF 节流的位置跟随监听；跳过弹层自身的内部滚动，避免无意义重渲染。
    let rafId: number | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleReposition = (): void => {
      if (rafId !== undefined || fallbackTimer !== undefined) return;
      if (typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(() => {
          rafId = undefined;
          setTick((tick) => tick + 1);
        });
      } else {
        fallbackTimer = setTimeout(() => {
          fallbackTimer = undefined;
          setTick((tick) => tick + 1);
        }, 16);
      }
    };
    const onScroll = (event: DshEvent): void => {
      if (insideAttribute(event.target, PANEL_ATTRIBUTE)) return;
      scheduleReposition();
    };
    const onResize = (): void => scheduleReposition();

    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      if (rafId !== undefined && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    };
  }, [state.open]);

  const toggleHelp = (): void => {
    setHelpOpen((open) => !open);
    const element = findPanelElement();
    if (element !== undefined && element.scrollTop > 0) element.scrollTop = 0;
  };

  if (!state.open) return null;
  return renderPanel(state, readPillRect(state.stream) ?? state.anchor, { helpOpen, toggleHelp }, { hoverIndex, setHoverIndex });
}

interface HoverControls {
  readonly hoverIndex: number | undefined;
  readonly setHoverIndex: (index: number | undefined) => void;
}

/**
 * 渲染弹层内容。
 */
function renderPanel(
  state: ChartState,
  anchor: ChartAnchor | undefined,
  help: { helpOpen: boolean; toggleHelp: () => void },
  hover: HoverControls,
): ReactElement {
  const now = Date.now();
  const stream = state.stream;
  const timeView = state.tab === "time" ? timeSeriesOf(stream, now, state.seconds) : undefined;
  const placement = panelPlacement(anchor, state.tab, state.steps, undefined, help.helpOpen);
  const seconds = state.seconds;
  const steps = state.steps;

  return createElement(
    "div",
    {
      [PANEL_ATTRIBUTE]: "",
      role: "dialog",
      "aria-label":
        state.tab === "time"
          ? `实时输出速度（TPS），最近 ${rangeLabel(seconds)}`
          : `每步输出统计，最近 ${stepLabel(steps)}`,
      style: {
        position: "fixed",
        left: `${placement.left}px`,
        top: `${placement.top}px`,
        transform: placement.below ? "none" : "translateY(-100%)",
        width: `${PANEL_WIDTH}px`,
        // 两页共享最小外高；body 包装层用 flex 撑满，档位按钮才能压在同一条底线。
        minHeight: `${panelMinHeightFor(placement.topEdge, placement.innerHeight)}px`,
        boxSizing: "border-box",
        // 矮窗口里由面板自己滚；表头和吸底按钮行在滚动时保持可见。
        maxHeight: `${panelMaxHeight(placement.topEdge, placement.innerHeight)}px`,
        overflowY: "auto",
        overflowX: "hidden",
        padding: `${PANEL_PADDING_TOP}px ${PANEL_PADDING_X}px ${PANEL_PADDING_BOTTOM}px`,
        display: "flex",
        flexDirection: "column",
        ...SURFACE,
        borderRadius: "12px",
        fontFamily: TYPO.fontFamily,
        fontSize: TYPO.fontSize,
        lineHeight: TYPO.lineHeight,
        fontVariantNumeric: TYPO.fontVariantNumeric,
        zIndex: 1,
      },
    },
    renderHeader(state.tab, help),
    help.helpOpen ? renderHelp() : null,
    timeView !== undefined
      ? createElement(
          "div",
          {
            key: `body-${state.tab}`,
            style: BODY_WRAPPER_STYLE,
          },
          renderColumn({
            title: `实时速度 · 最近 ${rangeLabel(seconds)}`,
            subtitle: `当前 ${formatRateWithUnit(timeView.summary.latest)} · 平均 ${formatRateWithUnit(timeView.summary.average)} · 峰值 ${formatRateWithUnit(timeView.summary.peak)}`,
            geometry: timeView.geometry,
            scale: timeView.scale,
            points: timeView.points,
            now: timeView.now,
            plotLeft: timeView.plotLeft,
            plotWidth: timeView.plotWidth,
            emptyText: timeView.summary.peak < 0.5 ? "这段时间还没有输出" : undefined,
            axisStart: `${seconds} 秒前`,
            axisEnd: "现在",
            buttons: renderRangeButtons(seconds),
            hover,
          }),
        )
      : createElement(
          "div",
          { key: "body-steps", style: BODY_WRAPPER_STYLE },
          renderStepTable(stream?.steps.rows(steps) ?? [], steps),
        ),
  );
}

/** 实时速度页的取数结果。 */
interface TimeView {
  readonly geometry: ReturnType<typeof buildGeometry>;
  readonly scale: ReturnType<typeof axisScale>;
  readonly summary: TpsSeriesSummary;
  readonly points: readonly TpsSeriesPoint[];
  readonly now: number;
  readonly plotLeft: number;
  readonly plotWidth: number;
}

/**
 * 取「实时速度」这一页的数据。
 */
function timeSeriesOf(stream: SessionStream | undefined, now: number, seconds: TpsChartRange): TimeView {
  const viewed = stream?.history.view(now, seconds) ?? {
    points: [],
    summary: { average: 0, peak: 0, latest: 0 },
  };
  let points = viewed.points;
  let summary = viewed.summary;
  // 若主线程短时卡顿超过 MAX_HOLD_MS，history.view 的 latest 可能短暂掉回 0；直接回退到速度计实时读数保持与胶囊一致。
  const liveLatest = stream !== undefined ? stream.meter.reading(now) : 0;
  if (summary.latest === 0 && liveLatest > 0) {
    summary = {
      latest: liveLatest,
      average: summary.average,
      peak: Math.max(summary.peak, liveLatest),
    };
    if (points.length > 0) {
      points = [...points.slice(0, -1), { at: now, value: liveLatest }];
    }
  }
  const scale = axisScale(summary.peak);
  const plotLeft = plotLeftOf(scale.max);
  const plotWidth = SVG_WIDTH - plotLeft;
  const span = seconds * 1_000;
  const geometry = buildGeometry(
    points.map((point) => point.value),
    {
      width: plotWidth,
      height: PLOT_HEIGHT,
      max: scale.max,
      positions: points.map((point) => (point.at - now + span) / span),
    },
  );
  return { geometry, scale, summary, points, now, plotLeft, plotWidth };
}

/**
 * 渲染「每步」这一页：**一张表**，每行一步。
 */
function renderStepTable(rows: readonly StepRow[], steps: TpsStepRange): ReactElement {
  const header = createElement(
    "div",
    {
      style: {
        display: "grid",
        gridTemplateColumns: STEP_GRID,
        gap: "0 4px",
        padding: "0 0 3px",
        fontSize: "11px",
        lineHeight: "16px",
        color: INK,
      },
    },
    createElement("span", null, "步"),
    createElement("span", { style: { textAlign: "end" } }, "读取"),
    createElement("span", { style: { textAlign: "end" } }, "输入"),
    createElement("span", { style: { textAlign: "end" } }, "输出"),
    createElement("span", { style: { textAlign: "end" } }, "命中"),
    createElement("span", { style: { textAlign: "end" } }, "速度"),
  );

  const body = rows.map((row) =>
    createElement(
      "div",
      {
        key: `${row.turn}:${row.step}`,
        style: {
          display: "grid",
          gridTemplateColumns: STEP_GRID,
          gap: "0 4px",
          padding: "2px 0",
          fontSize: "11px",
          lineHeight: "16px",
          color: INK,
          opacity: row.running ? 0.6 : 1,
        },
      },
      createElement("span", { style: { whiteSpace: "nowrap" } }, `#${row.turn}.${row.step}`),
      createElement("span", { style: { textAlign: "end", whiteSpace: "nowrap" } }, formatTokens(row.cacheReadTokens)),
      createElement("span", { style: { textAlign: "end", whiteSpace: "nowrap" } }, formatTokens(row.inputTokens)),
      createElement("span", { style: { textAlign: "end", whiteSpace: "nowrap" } }, formatTokens(row.outputTokens)),
      createElement(
        "span",
        { style: { textAlign: "end", whiteSpace: "nowrap" } },
        row.hitRatio === undefined ? "—" : formatRatio(row.hitRatio),
      ),
      createElement(
        "span",
        { style: { textAlign: "end", whiteSpace: "nowrap" } },
        row.speed === undefined ? "—" : formatRateWithUnit(row.speed),
      ),
    ),
  );

  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        width: "100%",
        flex: "1",
      },
    },
    createElement(
      "span",
      {
        style: {
          fontSize: "12px",
          lineHeight: "17px",
          color: INK,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        },
      },
      `每步输出 · 最近 ${stepLabel(steps)}`,
    ),
    header,
    body.length === 0
      ? createElement(
          "div",
          {
            style: {
              padding: "26px 0",
              textAlign: "center",
              fontSize: "11px",
              color: INK,
            },
          },
          "这一步还没有输出",
        )
      : createElement("div", { style: { display: "flex", flexDirection: "column" } }, ...body),
    renderStepButtons(steps),
  );
}

/**
 * 口径说明面板（`?` 点开时显示）。
 */
function renderHelp(): ReactElement {
  return createElement(
    "div",
    {
      key: "help",
      id: HELP_REGION_ID,
      role: "region",
      "aria-label": HELP_LABEL,
      style: { display: "flex", flexDirection: "column", gap: "6px", marginBottom: "8px" },
    },
    ...HELP_SECTIONS.map((section, index) =>
      createElement(
        "div",
        { key: `help-${index}`, style: { display: "flex", flexDirection: "column", gap: "1px" } },
        createElement(
          "span",
          { style: { fontSize: "11px", lineHeight: "16px", color: INK_STRONG, fontWeight: 600 } },
          section.title,
        ),
        ...section.lines.map((line, lineIndex) =>
          createElement(
            "span",
            { key: `help-${index}-${lineIndex}`, style: { fontSize: "11px", lineHeight: "16px", color: INK } },
            `· ${line}`,
          ),
        ),
      ),
    ),
  );
}

/**
 * 头部右侧那个**方形图标按钮**的样式（`?` 与 `×` 共用）。
 */
function iconButtonStyle(active: boolean): Record<string, string | number> {
  return {
    ...rangeButtonStyle(active),
    width: `${HEADER_BUTTON_SIZE}px`,
    height: `${HEADER_BUTTON_SIZE}px`,
    padding: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    lineHeight: `${HEADER_BUTTON_SIZE - 2}px`,
  };
}

/**
 * 头部：**左上角两个页签** + 右侧 `?` 与关闭按钮。
 */
function renderHeader(tab: ChartTab, help: { helpOpen: boolean; toggleHelp: () => void }): ReactElement {
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        position: "sticky",
        top: `-${PANEL_PADDING_TOP}px`,
        zIndex: 1,
        background: SURFACE.background,
        marginTop: `-${PANEL_PADDING_TOP}px`,
        paddingTop: `${PANEL_PADDING_TOP}px`,
        marginBottom: "6px",
      },
    },
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "6px", flex: "1", minWidth: "0" } },
      renderTabButton("time", "实时速度", tab),
      renderTabButton("steps", "每步平均", tab),
    ),
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "6px", flex: "none" } },
      createElement(
        "button",
        {
          type: "button",
          "aria-label": HELP_LABEL,
          "aria-expanded": help.helpOpen,
          "aria-controls": help.helpOpen ? HELP_REGION_ID : undefined,
          title: HELP_LABEL,
          onClick: () => help.toggleHelp(),
          style: iconButtonStyle(help.helpOpen),
        },
        "?",
      ),
      createElement(
        "button",
        {
          type: "button",
          "aria-label": "关闭折线图",
          onClick: () => closeChart(),
          style: iconButtonStyle(false),
        },
        "×",
      ),
    ),
  );
}

/**
 * 造一个页签按钮。
 */
function renderTabButton(value: ChartTab, text: string, current: ChartTab): ReactElement {
  return createElement(
    "button",
    {
      key: value,
      type: "button",
      "aria-pressed": value === current,
      onClick: () => setChartTab(value),
      style: rangeButtonStyle(value === current),
    },
    text,
  );
}

/** 一页图的参数。 */
interface ColumnOptions {
  readonly title: string;
  readonly subtitle: string;
  readonly geometry: ReturnType<typeof buildGeometry>;
  readonly scale: ReturnType<typeof axisScale>;
  readonly points: readonly TpsSeriesPoint[];
  readonly now: number;
  readonly plotLeft: number;
  readonly plotWidth: number;
  readonly emptyText: string | undefined;
  readonly axisStart: string;
  readonly axisEnd: string;
  readonly buttons: ReactNode;
  readonly hover: HoverControls;
}

/**
 * 渲染**当前页**（标题 + 副标题 + SVG + 档位按钮）。
 */
function renderColumn(options: ColumnOptions): ReactElement {
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        width: "100%",
        flex: "1",
      },
    },
    createElement(
      "span",
      {
        style: {
          fontSize: "12px",
          lineHeight: "17px",
          color: INK,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        },
      },
      options.title,
    ),
    createElement(
      "span",
      {
        style: {
          fontSize: "11px",
          lineHeight: "16px",
          color: INK,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        },
      },
      options.subtitle,
    ),
    renderChart(options),
    options.buttons,
  );
}

/** 折线图参数。 */
interface ChartViewOptions {
  readonly geometry: ReturnType<typeof buildGeometry>;
  readonly scale: ReturnType<typeof axisScale>;
  readonly points: readonly TpsSeriesPoint[];
  readonly now: number;
  readonly plotLeft: number;
  readonly plotWidth: number;
  readonly emptyText: string | undefined;
  readonly axisStart: string;
  readonly axisEnd: string;
  readonly hover: HoverControls;
}

function formatAgo(now: number, at: number): string {
  const diffSec = Math.max(0, Math.round((now - at) / 1_000));
  return diffSec === 0 ? "现在" : `${diffSec} 秒前`;
}

/**
 * 折线图本体（SVG + 悬停十字线/Tooltip + 空态提示）。
 */
function renderChart(options: ChartViewOptions): ReactElement {
  const { geometry, scale, points, now, plotLeft, plotWidth, emptyText, axisStart, axisEnd, hover } = options;
  const max = scale.max;
  const ticks = scale.ticks;
  const gridlines = ticks.map((tick, index) => {
    const y = PLOT_TOP + (PLOT_HEIGHT - (tick / max) * PLOT_HEIGHT);
    return createElement("line", {
      key: `grid-${index}`,
      x1: plotLeft,
      x2: plotLeft + plotWidth,
      y1: y,
      y2: y,
      stroke: HAIRLINE,
      strokeWidth: 1,
      strokeDasharray: index === 0 || index === ticks.length - 1 ? undefined : "3 3",
    });
  });
  const tickLabels = ticks.map((tick, index) => {
    const y = PLOT_TOP + (PLOT_HEIGHT - (tick / max) * PLOT_HEIGHT) + 3;
    return createElement(
      "text",
      {
        key: `tick-${index}`,
        x: plotLeft - 6,
        y,
        textAnchor: "end",
        fontSize: 10,
        fill: INK,
        style: { fontVariantNumeric: "tabular-nums" },
      },
      formatRate(tick),
    );
  });
  const last = geometry.points.length > 0 ? geometry.points[geometry.points.length - 1]! : undefined;
  const canHover = emptyText === undefined && geometry.points.length > 0;
  const activeIdx =
    canHover && hover.hoverIndex !== undefined && hover.hoverIndex < geometry.points.length
      ? hover.hoverIndex
      : undefined;
  const hoveredGeom = activeIdx !== undefined ? geometry.points[activeIdx] : undefined;
  const hoveredSample = activeIdx !== undefined ? points[activeIdx] : undefined;

  const onMouseMove = (event: {
    clientX?: unknown;
    currentTarget?: { getBoundingClientRect?: () => { left: number; width: number } } | null;
  }): void => {
    if (!canHover || typeof event.clientX !== "number") return;
    const rect = event.currentTarget?.getBoundingClientRect?.();
    if (rect === undefined || rect.width <= 0) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * SVG_WIDTH;
    const plotX = svgX - plotLeft;
    if (plotX < -6 || plotX > plotWidth + 6) {
      hover.setHoverIndex(undefined);
      return;
    }
    const clampedX = Math.min(plotWidth, Math.max(0, plotX));
    hover.setHoverIndex(nearestPointIndex(geometry.points, clampedX));
  };

  return createElement(
    "div",
    {
      style: { position: "relative" },
      onMouseMove: canHover ? onMouseMove : undefined,
      onMouseLeave: canHover ? () => hover.setHoverIndex(undefined) : undefined,
    },
    createElement(
      "svg",
      {
        viewBox: `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`,
        preserveAspectRatio: "xMidYMid meet",
        width: "100%",
        height: `${SVG_HEIGHT}px`,
        "aria-hidden": "true",
        focusable: "false",
        style: { display: "block", width: "100%", height: `${SVG_HEIGHT}px` },
      },
      ...gridlines,
      ...tickLabels,
      geometry.line === ""
        ? null
        : createElement(
            "g",
            { transform: `translate(${plotLeft} ${PLOT_TOP})` },
            createElement("path", {
              d: geometry.line,
              fill: "none",
              stroke: INK,
              strokeWidth: 1.5,
              strokeLinejoin: "round",
            }),
            hoveredGeom === undefined
              ? null
              : createElement("line", {
                  x1: hoveredGeom.x,
                  x2: hoveredGeom.x,
                  y1: 0,
                  y2: PLOT_HEIGHT,
                  stroke: HAIRLINE,
                  strokeWidth: 1,
                  strokeDasharray: "2 2",
                }),
            last === undefined
              ? null
              : createElement("circle", { cx: last.x, cy: last.y, r: 2.5, fill: INK }),
            hoveredGeom === undefined
              ? null
              : createElement("circle", { cx: hoveredGeom.x, cy: hoveredGeom.y, r: 3, fill: INK_STRONG }),
          ),
      createElement(
        "text",
        {
          x: plotLeft,
          y: SVG_HEIGHT - 2,
          fontSize: 10,
          textAnchor: "start",
          fill: INK,
        },
        axisStart,
      ),
      createElement(
        "text",
        {
          x: plotLeft + plotWidth,
          y: SVG_HEIGHT - 2,
          fontSize: 10,
          textAnchor: "end",
          fill: INK,
        },
        axisEnd,
      ),
    ),
    hoveredGeom !== undefined && hoveredSample !== undefined
      ? createElement(
          "div",
          {
            style: {
              position: "absolute",
              top: "2px",
              ...(hoveredGeom.x > plotWidth / 2
                ? { left: `${plotLeft + 4}px` }
                : { right: "4px" }),
              padding: "1px 6px",
              borderRadius: "4px",
              border: `1px solid ${HAIRLINE}`,
              background: SURFACE.background,
              color: INK_STRONG,
              fontSize: "10px",
              lineHeight: "14px",
              fontVariantNumeric: "tabular-nums",
              whiteSpace: "nowrap",
              pointerEvents: "none",
            },
          },
          `${formatAgo(now, hoveredSample.at)} · ${formatRateWithUnit(hoveredSample.value)}`,
        )
      : null,
    emptyText === undefined
      ? null
      : createElement(
          "div",
          {
            style: {
              position: "absolute",
              left: `${((plotLeft + plotWidth / 2) / SVG_WIDTH) * 100}%`,
              top: `${((PLOT_TOP + PLOT_HEIGHT / 2) / SVG_HEIGHT) * 100}%`,
              transform: "translate(-50%, -50%)",
              color: INK,
              fontSize: "11px",
              whiteSpace: "nowrap",
              pointerEvents: "none",
            },
          },
          emptyText,
        ),
  );
}

/**
 * 左块的档位按钮：1 / 3 / 5 分钟。
 */
function renderRangeButtons(seconds: TpsChartRange): ReactElement {
  return renderButtonRow(
    TPS_CHART_RANGES.map((range) =>
      createElement(
        "button",
        {
          key: `range-${range}`,
          type: "button",
          "aria-pressed": range === seconds,
          onClick: () => setChartSeconds(range),
          style: rangeButtonStyle(range === seconds, BUTTON_WIDTH),
        },
        rangeLabel(range),
      ),
    ),
  );
}

/**
 * 右块的档位按钮：5 / 10 / 20 步。
 */
function renderStepButtons(steps: TpsStepRange): ReactElement {
  return renderButtonRow(
    TPS_STEP_RANGES.map((count) =>
      createElement(
        "button",
        {
          key: `step-${count}`,
          type: "button",
          "aria-pressed": count === steps,
          onClick: () => setChartSteps(count),
          style: rangeButtonStyle(count === steps, BUTTON_WIDTH),
        },
        stepLabel(count),
      ),
    ),
  );
}

/**
 * 一排档位按钮（两块共用同一套外观与布局）。
 *
 * 补齐 `background: SURFACE.background` 与 `zIndex: 1`，确保溢出滚动时
 * 吸底按钮行不会透明露出下方表格文字。
 */
function renderButtonRow(buttons: ReactNode[]): ReactElement {
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: "6px",
        marginTop: "auto",
        paddingTop: `${BUTTON_MARGIN_TOP}px`,
        position: "sticky",
        bottom: `-${PANEL_PADDING_BOTTOM}px`,
        zIndex: 1,
        background: SURFACE.background,
        marginBottom: `-${PANEL_PADDING_BOTTOM}px`,
        paddingBottom: `${PANEL_PADDING_BOTTOM}px`,
      },
    },
    ...buttons,
  );
}

/**
 * 步数档的显示文案。
 */
function stepLabel(steps: TpsStepRange): string {
  return `${steps} 步`;
}
