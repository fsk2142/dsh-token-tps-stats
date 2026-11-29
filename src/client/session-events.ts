import { countChars, tokensOf } from "./tps-meter";

export interface SessionEventSource {
  getSnapshot(): {
    readonly revision: number;
    readonly change: { readonly kind: string; readonly entries?: readonly unknown[] };
  };
  subscribe(listener: () => void): () => void;
}

export type SessionEventSourceFor = (sessionId: string) => SessionEventSource | undefined;

/** Borrow the feed already opened for this session by DSH. */
export function sessionEventSourceOf(service: unknown, sessionId: string): SessionEventSource | undefined {
  const sessions = service as { binding?(id: string): { eventSource?: SessionEventSource } } | undefined;
  const source = sessions?.binding?.(sessionId)?.eventSource;
  return typeof source?.getSnapshot === "function" && typeof source.subscribe === "function" ? source : undefined;
}

/**
 * 一批增量（**一个回调里的所有 chunk 合并成一次**）。
 *
 * ## 为什么必须合并（2026-11-14 用户报「出现了一个异常峰值」，3925 tok/s）
 *
 * 订阅回调一次可能带来**几百个** chunk：宿主重新订阅、重新基线、页面从后台回来时
 * 会把已累计的整段文本重新 append 一遍。原来的实现是**逐 chunk** 调 `onTokens`，
 * 而 `tps-meter` 的 `push` 在 `from` 缺省时等于 `at` —— 于是每一片都走「点冲激」
 * 分支（`first += tokens/τ`），同一回调里又没有时间流逝，
 * 几百个冲激直接叠加 → 读数冲到几千。
 *
 * 合并之后，这一批 token 带着**真实的起止时间**进入积分分支：
 * `rate = 总 token / (末片时间 - 首片时间)`，于是「重放一段旧文本」只会得到
 * 那段文本的真实速率，而不是无穷大。
 */
export interface OutputBatch {
  /** 这一批合并后的 token 数。 */
  readonly tokens: number;
  /** 首片的源时间（区间起点，已对齐到本地时钟域）。 */
  readonly from: number;
  /** 末片的源时间（区间终点，已对齐到本地时钟域）。 */
  readonly at: number;
}

/** 单批可接受的最大时钟偏差；超过它视为迟到/重放，不把旧输出搬到当前。 */
const MAX_CLOCK_SKEW_MS = 15_000;
/** 源时间大幅回退的容差；宿主事件带单调 seq，正常流不应出现。 */
const SOURCE_REGRESSION_MS = 1_000;
/** 本地接收间隔比源时间间隔多出这么多时，视为网络/主线程迟到包。 */
const DELIVERY_DELAY_MS = 1_500;

/**
 * 把宿主时间域映射到浏览器时间域，同时保留批次内的真实区间跨度。
 *
 * 生产事件带单调 `seq`：旧 seq 直接判为迟到重放。没有 seq 的旧宿主则用源时间
 * 单调性兜底。正向偏差不再等待三批确认，避免两步短输出在确认期归零；但超过
 * {@link MAX_CLOCK_SKEW_MS} 的事件年龄一律拒绝。
 *
 * 迟到包判断同时比对 `delta - offset`（相对已建立时钟偏移的滞后量），且迟到包
 * 不覆盖准点基线（`lastSourceAt`/`lastReceivedAt`），防止多批连续积压里的第 2 批
 * 劫持 `offset` 把陈旧积压搬到当前时刻。
 */
function createClockAligner(): (
  from: number,
  at: number,
  receivedAt: number,
  seq?: number,
) => { from: number; at: number } | undefined {
  let offset = 0;
  let lastSeq: number | undefined;
  let lastSourceAt: number | undefined;
  let lastReceivedAt: number | undefined;

  return (from, at, receivedAt, seq) => {
    if (![from, at, receivedAt].every(Number.isFinite) || from > at) return undefined;
    if (seq !== undefined && lastSeq !== undefined && seq <= lastSeq) return undefined;

    const delta = receivedAt - at;
    if (Math.abs(delta) > MAX_CLOCK_SKEW_MS) return undefined;

    const first = lastSourceAt === undefined || lastReceivedAt === undefined;
    const sourceGap = lastSourceAt === undefined ? 0 : at - lastSourceAt;
    const localGap = lastReceivedAt === undefined ? 0 : receivedAt - lastReceivedAt;
    const regressed = sourceGap < -SOURCE_REGRESSION_MS;
    if (regressed && seq === undefined) return undefined;

    // seq 仍单调但源时间回退，视为宿主时钟校正；没有 seq 时已在上面拒绝。
    const delayed =
      !first &&
      !regressed &&
      (delta - offset > DELIVERY_DELAY_MS || localGap - sourceGap > DELIVERY_DELAY_MS);
    if (!delayed) {
      offset = delta;
      lastSourceAt = regressed ? at : Math.max(lastSourceAt ?? at, at);
      lastReceivedAt = receivedAt;
    }

    if (seq !== undefined) lastSeq = Math.max(lastSeq ?? seq, seq);
    const alignedAt = at + offset;
    const alignedFrom = from + offset;
    if (![alignedFrom, alignedAt].every(Number.isFinite)) return undefined;
    return { from: alignedFrom, at: alignedAt };
  };
}

/** Consume only new live appends. Initial history, reconnect snapshots and settlements can repeat chunks. */
export function observeOutputEvents(
  source: SessionEventSource,
  onBatch: (batch: OutputBatch, receivedAt: number) => void,
): () => void {
  let revision = source.getSnapshot().revision;
  if (!Number.isSafeInteger(revision)) throw new TypeError("Unsupported DSH event source");
  const alignClock = createClockAligner();
  let lastSeq: number | undefined;
  return source.subscribe(() => {
    const { revision: next, change } = source.getSnapshot();
    const consecutive = next === revision + 1;
    revision = next;
    if (!consecutive || change?.kind !== "append" || !Array.isArray(change.entries)) return;
    const receivedAt = Date.now();
    let tokens = 0;
    let from: number | undefined;
    let at: number | undefined;
    let batchSeq: number | undefined;
    let batchSeenSeq = lastSeq;
    for (const raw of change.entries) {
      const entry = raw as {
        type?: unknown;
        event?: {
          type?: unknown; time?: unknown; seq?: unknown;
          data?: { chunk?: { type?: unknown; text?: unknown } };
        };
      } | null;
      const event = entry?.event;
      if (entry?.type !== "transient" || event?.type !== "assistant/live-chunk") continue;
      const chunk = event.data?.chunk;
      if (chunk?.type !== "text-delta" && chunk?.type !== "reasoning-delta") continue;
      if (typeof chunk.text !== "string" || chunk.text === "") continue;
      const time = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : undefined;
      const seq = typeof event.seq === "number" && Number.isSafeInteger(event.seq) && event.seq >= 0
        ? event.seq
        : undefined;
      if (seq !== undefined && batchSeenSeq !== undefined && seq <= batchSeenSeq) continue;
      tokens += tokensOf(countChars(chunk.text));
      if (seq !== undefined) {
        batchSeenSeq = Math.max(batchSeenSeq ?? seq, seq);
        batchSeq = Math.max(batchSeq ?? seq, seq);
      }
      if (time === undefined) continue;
      if (from === undefined || time < from) from = time;
      if (at === undefined || time > at) at = time;
    }
    if (tokens <= 0) return;
    const aligned =
      from !== undefined && at !== undefined
        ? alignClock(from, at, receivedAt, batchSeq)
        : { from: receivedAt, at: receivedAt };
    if (aligned === undefined) return;
    if (batchSeenSeq !== undefined) lastSeq = batchSeenSeq;
    onBatch({ tokens, from: aligned.from, at: aligned.at }, receivedAt);
  });
}
