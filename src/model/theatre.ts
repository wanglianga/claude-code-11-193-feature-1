/**
 * 剧院座席领域模型与规则（纯函数，无 React 依赖）。
 *
 * 场地：两层（0=楼下，1=楼上），每层 38 排 × 120 座，全场 2 × 38 × 120 = 9120 座。
 * 界面显示的排号/座号从 1 开始；浏览器与存储中的行列下标从 0 开始，
 * 座位键沿用复现附件契约 `${level}:${row}:${col}`。
 *
 * 过道：
 *  - 楼下：显示座号 60 与 61 之间（0 基 col 59 与 60 之间）
 *  - 楼上：显示座号 47 与 48 之间（0 基 col 46 与 47 之间）
 * 过道两侧即使号码连续也不属于同一连座区。
 *
 * 轮椅位与登记陪同位成对：
 *  - 楼下第 4 排（row=3）第 5 号（col=4）为 W，第 6 号（col=5）为陪同位
 *  - 楼上第 7 排（row=6）第 5 号（col=4）为 W，第 6 号（col=5）为陪同位
 */

export const ROWS = 38;
export const COLS = 120;
export const TOTAL_SEATS = 2 * ROWS * COLS; // 9120

/** 座位网格节距（px），与复现附件 cell=23 的几何保持一致。 */
export const PITCH = 23;
/** 过道在网格之外额外留出的宽度（px）。 */
export const AISLE_GAP = 28;
/** 视口锚点：跳转目标距图左/上的格子数（沿用基线 jump 的 col-4 / row-2）。 */
export const ANCHOR_COL = 4;
export const ANCHOR_ROW = 2;

export type Level = 0 | 1;

export interface SeatCoord {
  level: Level;
  row: number;
  col: number;
}

/** 过道左侧最后一个座位的 0 基列号；其后一列即过道右侧第一座。 */
export const AISLE_AFTER_COL: Record<Level, number> = {
  0: 59, // 楼下：60 号 | 过道 | 61 号
  1: 46, // 楼上：47 号 | 过道 | 48 号
};

export interface WheelchairSpec {
  row: number;
  col: number; // W 位（显示第 5 号）
  companionCol: number; // 登记陪同位（显示第 6 号）
}

export const WHEELCHAIR: Record<Level, WheelchairSpec> = {
  0: { row: 3, col: 4, companionCol: 5 },
  1: { row: 6, col: 4, companionCol: 5 },
};

export const STORAGE_KEY = 'theatre-reserved';

export const seatKey = (level: number, row: number, col: number): string =>
  `${level}:${row}:${col}`;

const KEY_RE = /^([01]):(\d{1,2}):(\d{1,3})$/;

export function parseSeatKey(key: string): SeatCoord | null {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const level = Number(m[1]) as Level;
  const row = Number(m[2]);
  const col = Number(m[3]);
  if (row < 0 || row >= ROWS || col < 0 || col >= COLS) return null;
  return { level, row, col };
}

export const displayRow = (row: number): number => row + 1;
export const displaySeatNumber = (col: number): number => col + 1;

/** 座位左边缘的内容坐标（px）。过道右侧的列额外平移 AISLE_GAP，形成真实过道。 */
export function xOf(level: Level, col: number): number {
  return col * PITCH + (col > AISLE_AFTER_COL[level] ? AISLE_GAP : 0);
}

export const yOf = (row: number): number => row * PITCH;

export function contentWidth(level: Level): number {
  return xOf(level, COLS - 1) + PITCH;
}

export const contentHeight = ROWS * PITCH;

export type SeatKind = 'normal' | 'wheel' | 'companion';

export function seatKind(level: Level, row: number, col: number): SeatKind {
  const w = WHEELCHAIR[level];
  if (row === w.row && col === w.col) return 'wheel';
  if (row === w.row && col === w.companionCol) return 'companion';
  return 'normal';
}

/** 若该座属于轮椅-陪同对，返回成对的两个键；否则 null。 */
export function wheelchairPairKeys(
  level: Level,
  row: number,
  col: number,
): [string, string] | null {
  const w = WHEELCHAIR[level];
  if (row !== w.row) return null;
  if (col === w.col) {
    return [seatKey(level, w.row, w.col), seatKey(level, w.row, w.companionCol)];
  }
  if (col === w.companionCol) {
    return [seatKey(level, w.row, w.col), seatKey(level, w.row, w.companionCol)];
  }
  return null;
}

/** 同一连座区：同层、同排，且同在过道左侧或右侧。 */
export function sameAisleSegment(a: SeatCoord, b: SeatCoord): boolean {
  if (a.level !== b.level || a.row !== b.row) return false;
  const boundary = AISLE_AFTER_COL[a.level];
  return (a.col <= boundary) === (b.col <= boundary);
}

/** 几何上号码连续（列差 1）且属于同一过道段，才是可连座。 */
export function isContiguousNeighbor(a: SeatCoord, b: SeatCoord): boolean {
  return sameAisleSegment(a, b) && Math.abs(a.col - b.col) === 1;
}

/** 跨过道的“假连续”：列差 1 但分属过道两侧。 */
export function isCrossAisleAdjacency(a: SeatCoord, b: SeatCoord): boolean {
  return (
    a.level === b.level &&
    a.row === b.row &&
    Math.abs(a.col - b.col) === 1 &&
    !sameAisleSegment(a, b)
  );
}

/** 从 localStorage 读取已预留键集合；兼容复现附件的扁平字符串数组格式。 */
export function loadReserved(): Set<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const valid = parsed.filter(
      (k): k is string => typeof k === 'string' && parseSeatKey(k) !== null,
    );
    return new Set(valid);
  } catch {
    return new Set();
  }
}

export function persistReserved(reserved: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...reserved]));
  } catch {
    // 隐私模式或存储被禁用时仅保留内存状态，不阻断核对操作。
  }
}

export interface SeatGroup {
  id: string;
  level: Level;
  row: number;
  /** 组内全部座位键（普通连座为整段；轮椅对为两个键）。 */
  keys: string[];
  kind: 'run' | 'wheelchair-pair';
  label: string;
}

function sortKeys(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    const pa = parseSeatKey(a)!;
    const pb = parseSeatKey(b)!;
    return pa.level - pb.level || pa.row - pb.row || pa.col - pb.col;
  });
}

/**
 * 给定一个已预留座位键，返回必须整组退回的全部键：
 *  - 轮椅位/陪同位 → 成对两键；
 *  - 普通座 → 同层同排同过道段内、经已预留座位扩展出的连续整段。
 */
export function groupKeysContaining(
  reserved: ReadonlySet<string>,
  key: string,
): string[] {
  const coord = parseSeatKey(key);
  if (!coord) return [key];

  const pair = wheelchairPairKeys(coord.level, coord.row, coord.col);
  if (pair) return sortKeys(pair);

  const { level, row, col } = coord;
  let left = col;
  while (left - 1 >= 0) {
    const neighbor: SeatCoord = { level, row, col: left - 1 };
    const cur: SeatCoord = { level, row, col: left };
    if (!sameAisleSegment(cur, neighbor)) break;
    if (!reserved.has(seatKey(level, row, left - 1))) break;
    left -= 1;
  }
  let right = col;
  while (right + 1 < COLS) {
    const cur: SeatCoord = { level, row, col: right };
    const neighbor: SeatCoord = { level, row, col: right + 1 };
    if (!sameAisleSegment(cur, neighbor)) break;
    if (!reserved.has(seatKey(level, row, right + 1))) break;
    right += 1;
  }
  const keys: string[] = [];
  for (let c = left; c <= right; c += 1) keys.push(seatKey(level, row, c));
  return sortKeys(keys);
}

function describeGroup(level: Level, row: number, keys: string[], kind: SeatGroup['kind']): string {
  const where = level === 0 ? '楼下' : '楼上';
  const parsed = keys.map(parseSeatKey).filter((p): p is SeatCoord => p !== null);
  const cols = parsed.map((p) => p.col).sort((a, b) => a - b);
  const rowText = `第${displayRow(row)}排`;
  if (kind === 'wheelchair-pair') {
    const w = WHEELCHAIR[level];
    return `${where}${rowText} 轮椅${displaySeatNumber(w.col)}号 + 陪同${displaySeatNumber(w.companionCol)}号`;
  }
  if (cols.length === 1) return `${where}${rowText} 第${displaySeatNumber(cols[0])}号`;
  return `${where}${rowText} 第${displaySeatNumber(cols[0])}–${displaySeatNumber(cols[cols.length - 1])}号（${cols.length}座连座）`;
}

/** 把预留集合切分为可整组展示/退回的分组（用于预留记录面板）。 */
export function deriveGroups(reserved: ReadonlySet<string>): SeatGroup[] {
  const visited = new Set<string>();
  const groups: SeatGroup[] = [];
  for (const key of [...reserved].sort()) {
    if (visited.has(key)) continue;
    const keys = groupKeysContaining(reserved, key);
    keys.forEach((k) => visited.add(k));
    const coord = parseSeatKey(key)!;
    const isPair = wheelchairPairKeys(coord.level, coord.row, coord.col) !== null;
    const kind: SeatGroup['kind'] = isPair ? 'wheelchair-pair' : 'run';
    groups.push({
      id: keys.join('|'),
      level: coord.level,
      row: coord.row,
      keys,
      kind,
      label: describeGroup(coord.level, coord.row, keys, kind),
    });
  }
  return groups.sort((a, b) => a.level - b.level || a.row - b.row || a.keys[0].localeCompare(b.keys[0]));
}
