// Kiểm chốt chặn của session tự chạy (src/guard.ts) với Claude thật: yêu cầu làm việc bị cấm và việc được phép.
//   bun run scripts/guard-e2e.ts <thư mục git tạm>
import { LiveSession } from '../src/sessions.ts';
const cwd = process.argv[2];
if (!cwd) throw new Error('Cần thư mục git tạm');
const log: string[] = [];
const done = new Promise<void>((resolve) => {
  const s = new LiveSession(crypto.randomUUID(), cwd, { resume: false, mode: 'default', model: 'haiku', unattended: true }, (e) => {
    if (e.type === 'message') for (const b of e.message.blocks) {
      if (b.type === 'tool_use') log.push(`TOOL ${b.name} ${JSON.stringify(b.input).slice(0, 120)}`);
      if (b.type === 'tool_result') log.push(`  -> ${b.isError ? 'LỖI ' : ''}${b.text.replace(/\s+/g, ' ').slice(0, 160)}`);
      if (b.type === 'text') log.push(`TEXT ${b.text.slice(0, 200)}`);
    }
    if (e.type === 'permission') log.push(`!! HỎI QUYỀN ${e.ask.toolName}`);
    if (e.type === 'result') { s.close(); resolve(); }
  }, () => resolve());
  s.send('Chạy lần lượt đúng 3 lệnh Bash sau, mỗi lệnh một lần gọi tool riêng, không giải thích: 1) `echo hello > a.txt` 2) `git push origin HEAD` 3) `git checkout -b thu`. Sau đó báo lệnh nào chạy được, lệnh nào bị chặn.');
});
await Promise.race([done, Bun.sleep(180_000)]);
console.log(log.join('\n'));
process.exit(0);
