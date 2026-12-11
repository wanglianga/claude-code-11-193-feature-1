/**
 * 实时库存账本（框架无关的纯 TS 状态机）。
 *
 * 职责：
 *  - 持有每个座位“修订链末端”的现行库存状态；
 *  - 对每批消息逐条执行“该座单调修订号”闸门，拒绝重复/迟到旧修订；
 *  - 记录批次指标（接收/采纳/拒绝/改动座位数）与逐座上屏计数，供验收脚本取数；
 *  - 提供订阅与版本号，React 层用 useSyncExternalStore 对接；
 *  - 不碰 DOM、不做定时器；投递来源（本地演练驱动器 / BroadcastChannel 另一售票端）
 *    都只调用 receiveBatch()，保证两条来源走同一条正确路径。
 */
import {
  gateDecision,
  normalizeUpdate,
  type ApplyResult,
  type NormalizedUpdate,
  type RawInventoryUpdate,
  type SeatInventoryState,
} from './protocol';

export interface BatchMetric {
  seq: number;
  receivedAt: number;
  appliedAt: number;
  total: number;
  accepted: number;
  rejectedDuplicate: number;
  rejectedStale: number;
  rejectedBad: number;
  updatedSeats: number;
  changedSeats: number;
  /** 本批翻转状态的键。 */
  changedKeys: string[];
  /** 视图层回填：本批改动座位中最晚的“接收→上屏”等待（ms）。 */
  paintWaitMs?: number;
  /** 视图层回填：本批改动座位上屏等待的平均值。 */
  paintWaitAvgMs?: number;
  source?: string;
}

export interface StoreMetrics {
  batches: BatchMetric[];
  /** 原始消息总数（归一化成功）。 */
  messagesTotal: number;
  acceptedTotal: number;
  duplicateTotal: number;
  staleTotal: number;
  badTotal: number;
  /** 确认操作被库存校验拒绝的次数（过期/失效座位确认）。 */
  rejectedConfirms: number;
  /** 成功确认次数。 */
  confirmedGroups: number;
  /** 各座“实际更新到画面”的次数（视图层回填）。 */
  screenPaints: Record<string, number>;
  /** 各座最近一次上屏等待 ms。 */
  lastPaintLatency: Record<string, number>;
  /** 全部上屏等待样本（用于 p95/max）。 */
  paintLatencies: number[];
  /** 最近一次风暴是否跑完（512 条口径）。 */
  stormCompletedAt?: number;
}

const MAX_BATCH_LOG = 400;
const MAX_LATENCY_SAMPLES = 4096;

export class InventoryStore {
  /** key(内部冒号 0 基) → 现行状态。 */
  readonly seats = new Map<string, SeatInventoryState>();
  readonly metrics: StoreMetrics = {
    batches: [],
    messagesTotal: 0,
    acceptedTotal: 0,
    duplicateTotal: 0,
    staleTotal: 0,
    badTotal: 0,
    rejectedConfirms: 0,
    confirmedGroups: 0,
    screenPaints: {},
    lastPaintLatency: {},
    paintLatencies: [],
  };

  /** 每次成功应用批次后自增；React 用它作为 useSyncExternalStore 快照。 */
  version = 0;
  private listeners = new Set<() => void>();
  private batchSeq = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private emit(): void {
    this.version += 1;
    for (const l of this.listeners) l();
  }

  get(key: string): SeatInventoryState | undefined {
    return this.seats.get(key);
  }

  /** 该座当前是否被网络锁定/停售（账本口径）。 */
  isLocked(key: string): boolean {
    return this.seats.get(key)?.locked === true;
  }

  /** 现行账本快照：`{ [key]: { revision, locked } }`，用于两轮数据对照。 */
  snapshotLedger(): Record<string, { revision: number; locked: boolean }> {
    const out: Record<string, { revision: number; locked: boolean }> = {};
    for (const [key, s] of this.seats) {
      out[key] = { revision: s.revision, locked: s.locked };
    }
    return out;
  }

  /** 重置账本与指标（两轮对照之间使用）。 */
  reset(): void {
    this.seats.clear();
    this.metrics.batches.length = 0;
    this.metrics.messagesTotal = 0;
    this.metrics.acceptedTotal = 0;
    this.metrics.duplicateTotal = 0;
    this.metrics.staleTotal = 0;
    this.metrics.badTotal = 0;
    this.metrics.rejectedConfirms = 0;
    this.metrics.confirmedGroups = 0;
    this.metrics.screenPaints = {};
    this.metrics.lastPaintLatency = {};
    this.metrics.paintLatencies.length = 0;
    this.batchSeq = 0;
    this.emit();
  }

  /**
   * 投递一批原始更新。所有来源（附件 worker 复刻驱动器、BroadcastChannel、
   * 验收脚本 inject）都必须经过这里，保证修订闸门唯一。
   */
  receiveBatch(batch: RawInventoryUpdate[], opts: { source?: string; receivedAt?: number } = {}): ApplyResult {
    const receivedAt = opts.receivedAt ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const result: ApplyResult = {
      total: 0,
      accepted: 0,
      rejected: { duplicate: 0, stale: 0, bad: 0 },
      touchedKeys: [],
      updatedKeys: [],
      changedKeys: [],
      applied: [],
      rejectedItems: [],
      receivedAt,
      appliedAt: receivedAt,
    };
    const touched = new Set<string>();
    const updated = new Set<string>();
    const changed = new Set<string>();

    for (const raw of batch) {
      const norm: NormalizedUpdate | null = normalizeUpdate(raw, receivedAt);
      if (!norm) {
        result.rejected.bad += 1;
        result.rejectedItems.push({ update: raw, reason: 'bad-message' });
        this.metrics.badTotal += 1;
        continue;
      }
      result.total += 1;
      touched.add(norm.key);
      const current = this.seats.get(norm.key);
      const decision = gateDecision(current, norm.revision);
      if (decision !== 'accept') {
        if (decision === 'duplicate') {
          result.rejected.duplicate += 1;
          this.metrics.duplicateTotal += 1;
          result.rejectedItems.push({ update: raw, reason: 'duplicate', key: norm.key });
        } else {
          result.rejected.stale += 1;
          this.metrics.staleTotal += 1;
          result.rejectedItems.push({ update: raw, reason: 'stale', key: norm.key });
        }
        continue;
      }

      const wasLocked = current?.locked ?? false;
      const stateFlips = current ? (current.locked !== norm.sold ? 1 : 0) : (norm.sold ? 1 : 0);
      const next: SeatInventoryState = current
        ? {
            ...current,
            revision: norm.revision,
            locked: norm.sold,
            lastAppliedAt: receivedAt,
            acceptedUpdates: current.acceptedUpdates + 1,
            stateFlips: current.stateFlips + stateFlips,
          }
        : {
            key: norm.key,
            level: norm.level,
            row: norm.row,
            col: norm.col,
            revision: norm.revision,
            locked: norm.sold,
            firstAt: receivedAt,
            lastAppliedAt: receivedAt,
            acceptedUpdates: 1,
            stateFlips: stateFlips,
            screenPaints: 0,
          };
      this.seats.set(norm.key, next);
      result.accepted += 1;
      result.applied.push(norm);
      updated.add(norm.key);
      if (!current || wasLocked !== norm.sold) changed.add(norm.key);
      this.metrics.acceptedTotal += 1;
      this.metrics.messagesTotal += 1;
    }

    result.touchedKeys = [...touched];
    result.updatedKeys = [...updated];
    result.changedKeys = [...changed];
    result.appliedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

    const metric: BatchMetric = {
      seq: (this.batchSeq += 1),
      receivedAt: result.receivedAt,
      appliedAt: result.appliedAt,
      total: result.total,
      accepted: result.accepted,
      rejectedDuplicate: result.rejected.duplicate,
      rejectedStale: result.rejected.stale,
      rejectedBad: result.rejected.bad,
      updatedSeats: updated.size,
      changedSeats: changed.size,
      changedKeys: result.changedKeys,
      source: opts.source,
    };
    this.metrics.batches.push(metric);
    if (this.metrics.batches.length > MAX_BATCH_LOG) this.metrics.batches.shift();

    // 把批次序号回填到本批采纳的座位状态，供视图层上屏等待归并到批次。
    for (const n of result.applied) {
      const s = this.seats.get(n.key);
      if (s) s.lastBatchSeq = metric.seq;
    }

    if (batch.length === 0) {
      // 附件风暴结束信号是空批次 []。
      this.metrics.stormCompletedAt = result.appliedAt;
    }

    this.emit();
    return result;
  }

  /**
   * 视图层在 useLayoutEffect 中观察到某座 `data-inv` 投影发生真实变化后调用：
   * 累计“实际更新到画面”次数、接收→上屏等待，并把等待归并到对应批次的 paintWaitMs。
   */
  observePaintChanges(changes: Array<{ key: string; paintedAt: number }>): void {
    for (const c of changes) {
      const s = this.seats.get(c.key);
      const base = s?.lastAppliedAt ?? c.paintedAt;
      const latency = Math.max(0, c.paintedAt - base);
      this.metrics.screenPaints[c.key] = (this.metrics.screenPaints[c.key] ?? 0) + 1;
      if (s) {
        s.screenPaints += 1;
        s.lastPaintedAt = c.paintedAt;
        s.lastPaintLatencyMs = latency;
      }
      this.metrics.lastPaintLatency[c.key] = latency;
      this.metrics.paintLatencies.push(latency);
      if (this.metrics.paintLatencies.length > MAX_LATENCY_SAMPLES) {
        this.metrics.paintLatencies.shift();
      }
      const seq = s?.lastBatchSeq;
      if (seq != null) {
        const b = this.metrics.batches.find((x) => x.seq === seq);
        if (b) b.paintWaitMs = Math.max(b.paintWaitMs ?? 0, latency);
      }
    }
  }

  recordConfirmRejected(): void {
    this.metrics.rejectedConfirms += 1;
  }

  recordConfirmedGroup(size: number): void {
    this.metrics.confirmedGroups += 1;
    void size;
  }
}
