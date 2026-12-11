/**
 * 实时库存消息协议（与复现附件 inventory/sales.js 的线上契约一致）。
 *
 * 每条更新描述“某一层某一排的一个座位”的当前可售状态与该座自己的修订号：
 *   { id: "楼层/排号(1基)/座号(1基)", revision: 该座递增修订号, sold: true=网络已锁/停售 }
 *
 * 关键规则（题目硬性要求）：
 *  - 修订号只在“同一个座位”的修订链上单调递增；不同座位的 revision 互不比较；
 *  - 重复消息（revision 相等）与迟到旧修订（revision 更小）一律丢弃，
 *    绝不能把已停卖（sold=true）的座“恢复”成可售；
 *  - 附件 sales.js 的 'one' 演练在 rev=1 锁座后 65ms 补发一条 revision=0 的
 *    sold:false 旧消息，正是用来验证这道闸门的诱饵。
 *
 * 本工程座席模型内部使用 0 基、冒号键 `${level}:${row}:${col}`（见 model/theatre.ts），
 * 而附件库存端的 id 是 1 基、斜杠键 `floor/row/seat`（其渲染循环从 1 开始）。
 * 本模块负责两种键的双向映射，验收脚本与另一售票端都可以直接投递附件原始批次。
 */

export type RawInventoryUpdate = {
  /** 附件契约：`${floor}/${row1based}/${seat1based}`，如 "0/1/1" = 楼下第1排第1号。 */
  id?: string;
  /** 显式坐标形式（兼容外部脚本）。 */
  floor?: number;
  level?: number;
  row?: number;
  col?: number;
  seat?: number;
  /** 该座位自己的递增修订号（非全局序号，跨座不可比较）。 */
  revision: number;
  /** true = 被网络售票锁定/停售（图上呈锁定态，不可确认）；false = 可售。 */
  sold: boolean;
  /** 可选：来源标记 / 服务端时间戳，仅用于遥测。 */
  source?: string;
  at?: number;
};

export interface NormalizedUpdate {
  /** 本工程内部键 `level:row0:col0`。 */
  key: string;
  level: 0 | 1;
  /** 0 基排下标。 */
  row: number;
  /** 0 基座下标。 */
  col: number;
  /** 界面排号（1 基）。 */
  displayRow: number;
  /** 界面座号（1 基）。 */
  displaySeat: number;
  revision: number;
  sold: boolean;
  /** 归一化时的接收时刻（performance.now 时钟），用于呈现等待测量。 */
  receivedAt: number;
  raw: RawInventoryUpdate;
}

const SLASH_RE = /^([01])\/(\d{1,2})\/(\d{1,3})$/;
const COLON_RE = /^([01]):(\d{1,2}):(\d{1,3})$/;

/** 把附件斜杠 1 基键映射为本工程冒号 0 基键；非法返回 null。 */
export function slashIdToKey(id: string): string | null {
  const m = SLASH_RE.exec(id.trim());
  if (!m) return null;
  const level = Number(m[1]);
  const displayRow = Number(m[2]);
  const displaySeat = Number(m[3]);
  if (displayRow < 1 || displayRow > 38 || displaySeat < 1 || displaySeat > 120) return null;
  return `${level}:${displayRow - 1}:${displaySeat - 1}`;
}

/** 本工程冒号 0 基键 → 附件斜杠 1 基键。 */
export function keyToSlashId(key: string): string | null {
  const m = COLON_RE.exec(key.trim());
  if (!m) return null;
  return `${Number(m[1])}/${Number(m[2]) + 1}/${Number(m[3]) + 1}`;
}

/** 座位的人类可读位置，如“楼下 第1排 第1号”。 */
export function describeSeat(key: string): string {
  const m = COLON_RE.exec(key);
  if (!m) return key;
  const level = Number(m[1]);
  const row = Number(m[2]) + 1;
  const col = Number(m[3]) + 1;
  return `${level === 0 ? '楼下' : '楼上'} 第${row}排 第${col}号`;
}

/**
 * 归一化一条原始更新。
 * 字符串 id 按分隔符判别坐标基：`/` = 附件 1 基；`:` = 本工程 0 基。
 * 显式对象默认按本工程 0 基坐标；若给出 `seat` 字段（座号语义）则 col 按 1 基换算。
 */
export function normalizeUpdate(raw: RawInventoryUpdate, receivedAt: number): NormalizedUpdate | null {
  let level: number;
  let row0: number;
  let col0: number;

  if (typeof raw.id === 'string' && raw.id.length > 0) {
    const slash = SLASH_RE.exec(raw.id.trim());
    if (slash) {
      level = Number(slash[1]);
      row0 = Number(slash[2]) - 1;
      col0 = Number(slash[3]) - 1;
    } else {
      const colon = COLON_RE.exec(raw.id.trim());
      if (!colon) return null;
      level = Number(colon[1]);
      row0 = Number(colon[2]);
      col0 = Number(colon[3]);
    }
  } else {
    level = Number(raw.floor ?? raw.level);
    if (!Number.isInteger(level) || (level !== 0 && level !== 1)) return null;
    if (raw.seat !== undefined) {
      // 座号（1 基）+ 排号按 1 基展示约定。
      const displayRow = Number(raw.row ?? 1);
      const displaySeat = Number(raw.seat);
      if (displayRow < 1 || displayRow > 38 || displaySeat < 1 || displaySeat > 120) return null;
      row0 = displayRow - 1;
      col0 = displaySeat - 1;
    } else {
      row0 = Number(raw.row);
      col0 = Number(raw.col);
      if (!Number.isInteger(row0) || row0 < 0 || row0 >= 38) return null;
      if (!Number.isInteger(col0) || col0 < 0 || col0 >= 120) return null;
    }
  }

  if (!Number.isInteger(row0) || row0 < 0 || row0 >= 38) return null;
  if (!Number.isInteger(col0) || col0 < 0 || col0 >= 120) return null;
  if (!Number.isFinite(raw.revision)) return null;
  if (typeof raw.sold !== 'boolean') return null;

  return {
    key: `${level}:${row0}:${col0}`,
    level: level as 0 | 1,
    row: row0,
    col: col0,
    displayRow: row0 + 1,
    displaySeat: col0 + 1,
    revision: raw.revision,
    sold: raw.sold,
    receivedAt,
    raw,
  };
}

/** 一条座位当前库存状态（修订链末端）。 */
export interface SeatInventoryState {
  key: string;
  level: 0 | 1;
  row: number;
  col: number;
  /** 当前已采纳的修订号。 */
  revision: number;
  /** 当前可售状态：true=网络锁定/停售。 */
  locked: boolean;
  /** 首次进入账本的时间。 */
  firstAt: number;
  /** 最近一次被采纳更新的接收时间。 */
  lastAppliedAt: number;
  /** 该座被采纳的更新条数（含状态未翻转的修订推进）。 */
  acceptedUpdates: number;
  /** 该座 sold 状态实际翻转次数。 */
  stateFlips: number;
  /** 最近一次画面真正反映该状态的时间（由视图层回填）。 */
  lastPaintedAt?: number;
  /** 最近一次“接收→上屏”等待 ms（由视图层回填）。 */
  lastPaintLatencyMs?: number;
  /** 该座实际更新到画面的次数（视图层按 data-inv 变化计数）。 */
  screenPaints: number;
  /** 最近一次采纳该座更新的批次序号（用于批次级呈现等待归并）。 */
  lastBatchSeq?: number;
}

export type RejectReason = 'bad-message' | 'duplicate' | 'stale';

export interface ApplyResult {
  /** 本批归一化后的条数。 */
  total: number;
  /** 通过修订闸门并写入账本的条数。 */
  accepted: number;
  /** 被丢弃的条数（按原因）。 */
  rejected: { duplicate: number; stale: number; bad: number };
  /** 本批涉及的不同座位键数（含被拒消息的键）。 */
  touchedKeys: string[];
  /** 本批中被采纳更新涉及的不同座位键。 */
  updatedKeys: string[];
  /** 本批中可售状态真正翻转的不同座位键（“改动的座位数”口径）。 */
  changedKeys: string[];
  /** 每条采纳更新的归一化结果（按顺序）。 */
  applied: NormalizedUpdate[];
  /** 每条被拒消息及其原因。 */
  rejectedItems: Array<{ update: RawInventoryUpdate; reason: RejectReason; key?: string }>;
  /** 批次接收时刻。 */
  receivedAt: number;
  /** 账本应用完成时刻。 */
  appliedAt: number;
}

/**
 * 纯修订闸门：给定某座当前状态与一条更新，判定是否采纳。
 * 规则：尚无状态 → 采纳；否则仅当 revision 严格更大时采纳。
 * 相等=重复，更小=迟到旧修订。
 */
export function gateDecision(
  current: SeatInventoryState | undefined,
  revision: number,
): 'accept' | 'duplicate' | 'stale' {
  if (!current) return 'accept';
  if (revision > current.revision) return 'accept';
  if (revision === current.revision) return 'duplicate';
  return 'stale';
}
