/**
 * 复现附件 inventory/sales.js（Web Worker 售票源）的主线程等价驱动器。
 *
 * 保持与附件 Worker 完全相同的生成算法与时序：
 *  - 'one'：全局 revision 自增，先发 `0/1/1` 的锁定/释放（rev 奇偶决定 sold），
 *    首次（rev=1，sold=true）后 65ms 补发 revision=0、sold=false 的迟到旧消息；
 *  - 'storm'：每 31ms 一批、每批 16 条、共 512 条（index 0..511），
 *    id=`${index%2}/${2+(index%13)}/${1+((index*7)%17)}`，
 *    每座修订号 = 该座在 latest 中的修订 + 1，sold = index%3!==0；
 *    第 32 批发完后 clearInterval 并 postMessage([]) 结束信号；
 *  - 'snapshot'：重发 latest 中全部座位的当前末端状态。
 *
 * 控制器在浏览器内直接驱动本类（避免 Worker 路径/跨源托管差异）；
 * 随站附带的 /inventory/ 另一售票端仍使用原始 sales.js Worker，
 * 二者经 BroadcastChannel 汇到同一个 InventoryStore。
 */
import type { RawInventoryUpdate } from './protocol';

export class SalesFeedSimulator {
  private latest = new Map<string, RawInventoryUpdate>();
  private globalRevision = 0;
  private stormTimer: ReturnType<typeof setInterval> | null = null;
  private index = 0;
  /** 风暴发出的原始批次（含每批 16 条），供两轮对照取“同一批数据”。 */
  readonly stormBatches: RawInventoryUpdate[][] = [];
  /** 每次 publish 的回调（控制器把批次送进账本）。 */
  onBatch: (batch: RawInventoryUpdate[]) => void = () => {};

  get stormRunning(): boolean {
    return this.stormTimer !== null;
  }

  private publish(batch: RawInventoryUpdate[]): void {
    for (const update of batch) {
      if (typeof update.id !== 'string') continue;
      const cur = this.latest.get(update.id);
      if (update.revision > (cur?.revision ?? 0)) this.latest.set(update.id, update);
    }
    this.onBatch(batch);
  }

  /** 对应附件按钮“单座锁定”。 */
  one(): void {
    const current = (this.globalRevision += 1);
    this.publish([{ id: '0/1/1', revision: current, sold: current % 2 === 1 }]);
    if (current === 1) {
      setTimeout(() => {
        this.publish([{ id: '0/1/1', revision: 0, sold: false }]);
      }, 65);
    }
  }

  /** 对应附件按钮“发送更新风暴”；已在运行时忽略（与附件 `!storm` 守卫一致）。 */
  storm(): boolean {
    if (this.stormTimer !== null) return false;
    this.index = 0;
    this.stormBatches.length = 0;
    this.stormTimer = setInterval(() => {
      const batch: RawInventoryUpdate[] = [];
      for (let i = 0; i < 16; i += 1, this.index += 1) {
        const row = 2 + (this.index % 13);
        const col = 1 + ((this.index * 7) % 17);
        const id = `${this.index % 2}/${row}/${col}`;
        const prev = this.latest.get(id);
        batch.push({ id, revision: (prev?.revision ?? 0) + 1, sold: this.index % 3 !== 0 });
      }
      this.stormBatches.push(batch);
      this.publish(batch);
      if (this.index === 512) {
        if (this.stormTimer !== null) clearInterval(this.stormTimer);
        this.stormTimer = null;
        this.publish([]);
      }
    }, 31);
    return true;
  }

  /** 对应附件“重连”后的 snapshot：补齐当前全部末端状态。 */
  snapshot(): void {
    this.publish([...this.latest.values()]);
  }

  /** 停止定时器（测试清理 / 页面卸载）。 */
  stop(): void {
    if (this.stormTimer !== null) {
      clearInterval(this.stormTimer);
      this.stormTimer = null;
    }
  }

  /** 风暴 512 条展平数据。 */
  flatStorm(): RawInventoryUpdate[] {
    return this.stormBatches.flat();
  }
}
