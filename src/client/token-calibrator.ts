/**
 * **在线 Token 换算系数自适应校准**。
 *
 * 实时速度基于字符启发式估算（CJK 1.0、其它 4.2），但不同模型分词器与内容类型
 * （纯中文、代码、JSON）的真实比率差异明显。宿主在每步结算时会通过 `legacy.nodes`
 * 给出精确的 `usage.outputTokens`；本模块将每步观测到的原始估算值与真实结算值对比，
 * 用限幅 EWMA 维护会话级校准系数，让实时 TPS 逐步收敛到当前模型的真实分词率。
 *
 * 保护边界：
 * - 样本过小（原始估算或结算输出 < 30 token）不参与校准，避免极短步放大噪声；
 * - 含 `tool-call` 块的步骤不参与校准，避免工具参数污染可见文本 TPS；
 * - 比值超出 `[0.4, 2.2]` 跳过本次校准；
 * - 校准系数本身钳在 `[0.5, 2.0]`，且平滑步长 `alpha = 0.3`，单步异常不会拉偏读数。
 *
 * @module dsh-token-tps-stats/src/client/token-calibrator
 */

import { streamKeyOf, type StreamKey } from "./progress";

const MIN_SAMPLE_TOKENS = 30;
const MIN_RATIO_SAMPLE = 0.4;
const MAX_RATIO_SAMPLE = 2.2;
const MIN_SCALE = 0.5;
const MAX_SCALE = 2.0;
const EWMA_ALPHA = 0.3;
const MAX_TRACKED_ESTIMATES = 24;
const MAX_CALIBRATED_STEPS = 64;
const MAX_SCANNED_ASSISTANTS = 64;

export interface TokenCalibrator {
  /** 当前校准系数（初始为 1.0）。 */
  scale(): number;
  /** 记录某一步累计的**原始**（未校准）估算输出 token 数。 */
  recordEstimate(turn: number, step: number, rawEstimatedTokens: number): void;
  /** 消费宿主结算节点列表，匹配已记录的估算并更新校准系数。 */
  observeCompleted(nodes: readonly unknown[]): void;
}

function countOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 创建会话级 Token 校准器。 */
export function createTokenCalibrator(): TokenCalibrator {
  let factor = 1;
  const estimates = new Map<StreamKey, number>();
  const consumed = new Map<StreamKey, number>();
  /** 已实际参与 EWMA 的样本；usage 更正时替换或撤销同 key 的旧比值。 */
  const samples = new Map<StreamKey, number>();
  let lastNodes: readonly unknown[] | undefined;
  let dirty = false;

  const recompute = (): void => {
    let next = 1;
    for (const ratio of samples.values()) next = next * (1 - EWMA_ALPHA) + ratio * EWMA_ALPHA;
    factor = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
  };

  const dropSample = (key: StreamKey): void => {
    if (samples.delete(key)) recompute();
  };

  return {
    scale() {
      return factor;
    },
    recordEstimate(turn, step, rawEstimatedTokens) {
      if (!Number.isFinite(rawEstimatedTokens) || rawEstimatedTokens <= 0) return;
      const key = streamKeyOf(turn, step);
      const prev = estimates.get(key);
      // 文本变短是重试/替换：替换旧估算；正常累计增长则更新最大值。
      if (prev !== undefined && rawEstimatedTokens < prev) {
        consumed.delete(key);
        dropSample(key);
      }
      if (rawEstimatedTokens !== prev) {
        // 结算后估算仍可能被宿主快照更正；同值 actual 需要按新估算重新评估。
        if (prev !== undefined && consumed.has(key)) {
          consumed.delete(key);
          dropSample(key);
        }
        estimates.set(key, rawEstimatedTokens);
        dirty = true;
        if (estimates.size > MAX_TRACKED_ESTIMATES) {
          const oldest = estimates.keys().next().value;
          if (oldest !== undefined) {
            estimates.delete(oldest);
            consumed.delete(oldest);
            dropSample(oldest);
          }
        }
      }
    },
    observeCompleted(nodes) {
      if (nodes === lastNodes && !dirty) return;
      lastNodes = nodes;
      dirty = false;
      if (estimates.size === 0) return;
      let scanned = 0;
      // 估算只保留最近 24 步，因此最多回看 64 个 assistant 节点，避免长会话全量扫描。
      for (let i = nodes.length - 1; i >= 0 && estimates.size > 0 && scanned < MAX_SCANNED_ASSISTANTS; i -= 1) {
        const node = nodes[i] as {
          kind?: unknown;
          turn?: unknown;
          step?: unknown;
          usage?: { outputTokens?: unknown } | null;
          blocks?: unknown;
        } | null;
        if (node?.kind !== "assistant") continue;
        scanned += 1;
        const turn = countOf(node.turn);
        const step = countOf(node.step);
        if (turn === undefined || step === undefined) continue;
        const key = streamKeyOf(turn, step);
        const rawEstimated = estimates.get(key);
        if (rawEstimated === undefined) continue;
        // 结算 outputTokens 包含工具参数；只有纯可见文本/思考步骤才能校准可见文本速率。
        // 若后续修订快照为同一步补出了 tool-call 块，须撤回此前写入的旧样本。
        if (Array.isArray(node.blocks) && node.blocks.some((block) => {
          if (typeof block !== "object" || block === null) return false;
          return (block as { kind?: unknown }).kind === "tool-call";
        })) {
          consumed.delete(key);
          dropSample(key);
          continue;
        }
        const actual = countOf(node.usage?.outputTokens);
        if (actual === undefined || consumed.get(key) === actual) continue;

        consumed.set(key, actual);
        if (consumed.size > MAX_CALIBRATED_STEPS) {
          const oldest = consumed.keys().next().value;
          if (oldest !== undefined) {
            consumed.delete(oldest);
            dropSample(oldest);
          }
        }

        if (rawEstimated < MIN_SAMPLE_TOKENS || actual < MIN_SAMPLE_TOKENS) {
          dropSample(key);
          continue;
        }
        const ratio = actual / rawEstimated;
        if (ratio < MIN_RATIO_SAMPLE || ratio > MAX_RATIO_SAMPLE) {
          dropSample(key);
          continue;
        }
        samples.set(key, ratio);
        if (samples.size > MAX_CALIBRATED_STEPS) {
          const oldest = samples.keys().next().value;
          if (oldest !== undefined) samples.delete(oldest);
        }
        recompute();
      }
    },
  };
}

export const TOKEN_CALIBRATOR_CONSTANTS = {
  minSampleTokens: MIN_SAMPLE_TOKENS,
  minScale: MIN_SCALE,
  maxScale: MAX_SCALE,
  ewmaAlpha: EWMA_ALPHA,
} as const;
