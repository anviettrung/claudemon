// Gửi tin của trợ lý (bản tin sáng, nhắc việc, lượt tự làm xong) lên một kênh Discord qua webhook.
//
// URL webhook là bí mật nên không vào kho: lưu ở `discord.json` (gitignore, riêng từng máy) hoặc biến môi trường
// `CLAUDEMON_DISCORD_WEBHOOK`. Đặt từ trang Trợ lý (⋯ → Discord) thì giao diện ghi vào mọi máy đang nối.
// Webhook thường không gửi được nút bấm, nên "nút" là link Markdown mở thẳng ClaudeMon (#assistant/<id việc>/do).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
// Cờ SUPPRESS_NOTIFICATIONS: tin vẫn hiện trong kênh nhưng không rung / kêu (như @silent).
const SILENT = 1 << 12;

export interface DiscordMessage {
  title: string;
  // Markdown kiểu ClaudeMon; tiêu đề `##` đổi thành chữ đậm cho Discord.
  body: string;
  // Bấm vào tiêu đề thì mở link này.
  url?: string;
  links?: { label: string; url: string }[];
  color?: number;
  footer?: string;
  silent?: boolean;
}

export const COLORS = { brief: 0xe0a33a, remind: 0x4a8fe7, done: 0x3fa56b, blocked: 0xd9822b, failed: 0xc0473b } as const;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// Markdown → Markdown Discord: tiêu đề thành chữ đậm, bỏ dòng trống thừa.
export function toDiscordMd(md: string): string {
  return md
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => {
      const h = /^#{1,6}\s+(.+?)\s*#*$/.exec(l);
      return h ? `**${h[1]}**` : l;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class Discord {
  constructor(private file: string) {}

  private webhook(): string | null {
    const env = process.env.CLAUDEMON_DISCORD_WEBHOOK?.trim();
    if (env) return env;
    try {
      if (!existsSync(this.file)) return null;
      const url = JSON.parse(readFileSync(this.file, 'utf8')).webhook;
      return typeof url === 'string' && WEBHOOK_RE.test(url) ? url : null;
    } catch {
      return null;
    }
  }

  get enabled(): boolean {
    return !!this.webhook();
  }

  // Lưu / gỡ URL webhook của máy này. Sai định dạng thì ném lỗi.
  set(url: string | null) {
    const u = (url ?? '').trim();
    if (!u) return void rmSync(this.file, { force: true });
    if (!WEBHOOK_RE.test(u)) throw new Error('URL webhook phải có dạng https://discord.com/api/webhooks/<id>/<token>');
    writeFileSync(this.file, JSON.stringify({ webhook: u }, null, 2) + '\n');
  }

  // Gửi một tin. Chưa cấu hình thì bỏ qua (trả false); lỗi mạng / Discord thì ghi log, không ném.
  async send(m: DiscordMessage): Promise<boolean> {
    const hook = this.webhook();
    if (!hook) return false;
    const links = (m.links ?? []).map((l) => `▸ [${l.label}](${l.url})`).join('\n');
    const desc = [toDiscordMd(m.body), links].filter(Boolean).join('\n\n');
    const payload = {
      username: 'ClaudeMon · Trợ lý',
      embeds: [
        {
          title: clip(m.title, 256),
          ...(m.url ? { url: m.url } : {}),
          description: desc.length > 4096 ? clip(toDiscordMd(m.body), 4096 - links.length - 4) + (links ? `\n\n${links}` : '') : desc,
          ...(m.color !== undefined ? { color: m.color } : {}),
          ...(m.footer ? { footer: { text: clip(m.footer, 2048) } } : {}),
          timestamp: new Date().toISOString(),
        },
      ],
      allowed_mentions: { parse: [] },
      ...(m.silent ? { flags: SILENT } : {}),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(hook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) return true;
        if (r.status === 429 && attempt === 0) {
          const wait = Number((await r.json().catch(() => ({})))?.retry_after ?? 2);
          await new Promise((res) => setTimeout(res, Math.min(30, Math.max(1, wait)) * 1000));
          continue;
        }
        console.error(`[discord] ${r.status} ${clip(await r.text().catch(() => ''), 200)}`);
        return false;
      } catch (e) {
        console.error('[discord]', (e as Error).message);
        return false;
      }
    }
    return false;
  }
}
