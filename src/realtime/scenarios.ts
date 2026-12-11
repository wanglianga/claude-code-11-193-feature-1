/**
 * 对照实验的场景规划（纯函数，无 DOM / 定时器）。
 *
 * 题目要求：用“同一批 512 条风暴数据”对照两种到达形态，最终座位状态必须相同：
 *  A. 同排修订集中到达：把 512 条按“楼层+排”稳定分组，同一排的修订链连续投递；
 *  B. 两层散布且夹有迟到旧消息：保留原始交错顺序（index 奇偶天然在两层间交替），
 *     并在批次间插入重复消息与 revision=0 的迟到旧修订（闸门必须丢弃）。
 *
 * 两种规划携带的“有效修订链”完全相同；B 额外夹带的坏消息只能被拒绝，
 * 因此经过 InventoryStore 闸门后的最终账本与 A、与纯函数期望账本三者一致。
 */
import { gateDecision, type RawInventoryUpdate, type SeatInventoryState } from './protocol';

export interface ComparisonPlans {
  /** 原始 512 条（按生成顺序展平），即“同一批风暴数据”。 */
  canonical: RawInventoryUpdate[];
  /** A：按楼层+排集中后的批次序列（每批=同一排的一段修订链）。 */
  rowConcentrated: RawInventoryUpdate[][];
  /** B：原始分批顺序 + 穿插的重复/迟到旧消息批次。 */
  scatterStale: RawInventoryUpdate[][];
  /** B 中实际插入的诱饵消息（供报告计数）。 */
  injected: RawInventoryUpdate[];
  /** 数据中出现的不同座位数。 */
  distinctSeats: number;
}

const ID_RE = /^([01])\/(\d{1,2})\/(\d{1,3})$/;

function rowGroupKey(u: RawInventoryUpdate): string | null {
  if (typeof u.id !== 'string') return null;
  const m = ID_RE.exec(u.id);
  if (!m) return null;
  // 楼层 + 排号共同标识“某一层的同一排”（两层同号排是不同的排）。
  return `${m[1]}/${m[2]}`;
}

/** 用与 InventoryStore 完全相同的闸门在纯函数侧推演最终账本（期望值）。 */
export function expectedFinalLedger(updates: RawInventoryUpdate[]): Record<string, { revision: number; locked: boolean }> {
  const seats = new Map<string, SeatInventoryState>();
  for (const raw of updates) {
    if (typeof raw.id !== 'string') continue;
    const m = /^([01])\/(\d{1,2})\/(\d{1,3})$/.exec(raw.id);
    if (!m) continue;
    const key = `${Number(m[1])}:${Number(m[2]) - 1}:${Number(m[3]) - 1}`;
    const cur = seats.get(key);
    if (gateDecision(cur, raw.revision) !== 'accept') continue;
    seats.set(key, {
      key,
      level: Number(m[1]) as 0 | 1,
      row: Number(m[2]) - 1,
      col: Number(m[3]) - 1,
      revision: raw.revision,
      locked: raw.sold,
      firstAt: 0,
      lastAppliedAt: 0,
      acceptedUpdates: 1,
      stateFlips: 0,
      screenPaints: 0,
    });
  }
  const out: Record<string, { revision: number; locked: boolean }> = {};
  for (const [k, s] of seats) out[k] = { revision: s.revision, locked: s.locked };
  return out;
}

export function buildComparisonPlans(stormBatches: RawInventoryUpdate[][]): ComparisonPlans {
  const canonical = stormBatches.flat();
  const distinct = new Set(canonical.map((u) => u.id)).size;

  // ---- A：稳定按“楼层/排”分组，保持组内原始相对顺序（每条座位的修订链仍严格递增）。 ----
  const groups = new Map<string, RawInventoryUpdate[]>();
  for (const u of canonical) {
    const gk = rowGroupKey(u);
    if (!gk) continue;
    const arr = groups.get(gk);
    if (arr) arr.push(u);
    else groups.set(gk, [u]);
  }
  // 按楼层、排号升序输出，保证每次运行的投递顺序确定。
  const rowConcentrated: RawInventoryUpdate[][] = [...groups.keys()]
    .sort((a, b) => {
      const [fl, rw] = a.split('/').map(Number);
      const [fl2, rw2] = b.split('/').map(Number);
      return fl - fl2 || rw - rw2;
    })
    .map((k) => groups.get(k)!);

  // ---- B：保留原始 32 批（每批 16 条，楼层随 index 奇偶交错），穿插诱饵。 ----
  const scatterStale: RawInventoryUpdate[][] = stormBatches.map((b) => [...b]);
  const injected: RawInventoryUpdate[] = [];

  // 选两个最早出现的座位作为 revision=0 迟到旧修订的诱饵目标（其首条修订必为 rev=1）。
  const lureTargets: string[] = [];
  for (const u of canonical) {
    if (u.id && !lureTargets.includes(u.id) && lureTargets.length < 2) lureTargets.push(u.id);
  }

  const extraBatches: Array<{ atBatch: number; batch: RawInventoryUpdate[] }> = [];
  stormBatches.forEach((batch, bi) => {
    if (bi % 4 !== 3 || batch.length === 0) return;
    const bait: RawInventoryUpdate[] = [];
    // 1) 重发本批第一条（此刻它就是当前修订 → 重复消息）。
    const dup = batch[0];
    bait.push({ ...dup });
    injected.push({ ...dup });
    // 2) 对诱饵座补发 revision=0、sold:false 的迟到旧修订（试图恢复可售）。
    for (const id of lureTargets) {
      bait.push({ id, revision: 0, sold: false });
      injected.push({ id, revision: 0, sold: false });
    }
    extraBatches.push({ atBatch: bi + 1, batch: bait });
  });

  // 把诱饵批插到对应原始批之后。
  for (let i = extraBatches.length - 1; i >= 0; i -= 1) {
    scatterStale.splice(extraBatches[i].atBatch, 0, extraBatches[i].batch);
  }

  return { canonical, rowConcentrated, scatterStale, injected, distinctSeats: distinct };
}

/** 统计一轮计划中每个座位的采纳更新条数（供“同一座反复更新”指标选取目标）。 */
export function countAcceptedBySeat(batches: RawInventoryUpdate[][]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const b of batches) {
    for (const u of b) {
      if (typeof u.id === 'string') counts[u.id] = (counts[u.id] ?? 0) + 1;
    }
  }
  return counts;
}
