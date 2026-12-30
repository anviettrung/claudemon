// Tự dừng session khi hạn mức 5 giờ chạm ngưỡng (mặc định 90%). Claude và ChatGPT mỗi bên một bộ, ngưỡng riêng.
//
// Khi % cửa sổ 5 giờ (đọc từ src/wakeup.ts, src/wakeup-codex.ts) ≥ ngưỡng: session đang chạy bị ngắt như bấm Dừng, tin mới bị từ chối.
// Muốn một session chạy tiếp thì phải mở "vượt giới hạn" cho riêng session đó; quyền này giữ tới khi cửa sổ 5 giờ
// hiện tại reset, sang cửa sổ mới session lại theo luật chung. Ngưỡng và quyền vượt lưu trong autopause*.state.json
// (riêng từng máy, không vào kho).
import { writeFileSync } from 'node:fs';
import type { AutoPauseInfo, UsageInfo } from './protocol.ts';

interface Saved {
  // null = tắt tự dừng.
  threshold: number | null;
  // sessionId → mốc reset của cửa sổ 5 giờ lúc mở vượt giới hạn; quá mốc này thì hết hiệu lực.
  overrides: Record<string, number>;
}

export const DEFAULT_THRESHOLD = 90;
const GRACE_MS = 60_000;

export interface Pausable {
  readonly id: string;
  readonly state: string;
  interrupt(): Promise<void>;
}

export class AutoPause {
  private saved: Saved = { threshold: DEFAULT_THRESHOLD, overrides: {} };
  // Session đã bị tự dừng trong cửa sổ này (để không ngắt lặp lại và để giao diện báo lý do).
  private paused = new Map<string, number>();

  constructor(
    private path: string,
    private usage: () => UsageInfo,
    private sessions: () => Iterable<Pausable>,
    private onPaused: (id: string, why: string) => void,
    private bot = 'Claude',
  ) {}

  async init() {
    try {
      const j = await Bun.file(this.path).json();
      if (j && typeof j === 'object') {
        this.saved.threshold = j.threshold === null ? null : validThreshold(j.threshold) ?? DEFAULT_THRESHOLD;
        if (j.overrides && typeof j.overrides === 'object') this.saved.overrides = j.overrides;
      }
    } catch {
      // chưa có tệp: dùng mặc định
    }
  }

  private save() {
    // Ghi đồng bộ: tệp nhỏ, và các lần ghi dồn dập bằng Bun.write có thể chồng lên nhau.
    try {
      writeFileSync(this.path, JSON.stringify(this.saved, null, 2));
    } catch (e) {
      console.error('[autopause] ghi lỗi', e);
    }
  }

  // Ngưỡng đang chạm: cửa sổ 5 giờ còn mở và % đã dùng ≥ ngưỡng.
  hit(u = this.usage()): boolean {
    const t = this.saved.threshold;
    if (t === null || u.fiveHour === undefined) return false;
    if (!u.resetsAt || u.resetsAt <= Date.now()) return false;
    return u.fiveHour >= t;
  }

  private overridden(id: string): boolean {
    const until = this.saved.overrides[id];
    return !!until && until + GRACE_MS > Date.now();
  }

  // Session này có được chạy không (để chặn tin mới).
  allowed(id: string): boolean {
    return !this.hit() || this.overridden(id);
  }

  blockReason(u = this.usage()): string {
    return `Tự dừng: hạn mức 5 giờ của ${this.bot} đã dùng ${Math.round(u.fiveHour ?? 0)}%, chạm ngưỡng ${this.saved.threshold}%.`;
  }

  setThreshold(t: number | null) {
    this.saved.threshold = t;
    this.save();
    void this.check();
  }

  // Mở / tắt quyền vượt giới hạn cho một session, hiệu lực tới khi cửa sổ 5 giờ hiện tại reset.
  setOverride(id: string, on: boolean) {
    if (on) {
      const r = this.usage().resetsAt;
      this.saved.overrides[id] = r && r > Date.now() ? r : Date.now() + 5 * 3600_000;
      this.paused.delete(id);
    } else delete this.saved.overrides[id];
    this.prune();
    this.save();
    if (!on) void this.check();
  }

  private prune() {
    const now = Date.now();
    for (const [id, until] of Object.entries(this.saved.overrides)) if (until + GRACE_MS <= now) delete this.saved.overrides[id];
  }

  // Gọi mỗi khi số hạn mức đổi hoặc session đổi trạng thái: ngắt các session đang chạy không có quyền vượt.
  async check() {
    const u = this.usage();
    if (!this.hit(u)) {
      if (this.paused.size) this.paused.clear();
      return;
    }
    for (const s of this.sessions()) {
      if (s.state === 'idle' || this.overridden(s.id)) continue;
      const last = this.paused.get(s.id);
      if (last && Date.now() - last < 10_000) continue; // vừa ngắt, chờ dừng hẳn
      this.paused.set(s.id, Date.now());
      console.log(`[autopause] dừng ${s.id} (5h ${u.fiveHour}% ≥ ${this.saved.threshold}%)`);
      try {
        await s.interrupt();
      } catch (e) {
        console.error('[autopause] ngắt lỗi', e);
      }
      this.onPaused(s.id, this.blockReason(u));
    }
  }

  info(u = this.usage()): AutoPauseInfo {
    this.prune();
    const now = Date.now();
    return {
      threshold: this.saved.threshold,
      hit: this.hit(u),
      overrides: Object.keys(this.saved.overrides).filter((id) => this.saved.overrides[id] + GRACE_MS > now),
      paused: [...this.paused.keys()],
    };
  }
}

export function validThreshold(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? Math.round(n) : null;
}
