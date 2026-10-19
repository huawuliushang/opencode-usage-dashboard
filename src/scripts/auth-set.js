import { config } from '../config.js';
import { closeDb, getState, setState } from '../db/index.js';
import { writeCookie } from '../opencode/cookie.js';
import { validateAuth } from '../opencode/client.js';
import { createBackfillJob } from '../sync/engine.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cookie') out.cookie = argv[++i];
    else if (arg === '--file') out.file = argv[++i];
    else if (!arg.startsWith('--') && !out.cookie) out.cookie = arg;
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let value = args.cookie;
  if (!value) value = await readStdin();
  if (!value || !value.trim()) {
    console.error('用法: npm run auth:set -- --cookie "完整 Cookie 字符串"');
    process.exitCode = 1;
    return;
  }

  writeCookie(value);
  console.log(`Cookie 已写入: ${config.cookieFile}`);

  try {
    await validateAuth();
    console.log('Cookie 校验通过 ✓');
  } catch (err) {
    console.error('Cookie 校验失败:', err.message);
    process.exitCode = 1;
    return;
  }

  const now = Date.now();
  setState('auth_status', 'ok', now);
  setState('auth_checked_at', now, now);
  setState('auth_error', null, now);

  const covered = Number(getState('logs_covered_until', 0)) || now;
  if (now - covered > 60_000) {
    const job = createBackfillJob({ gapFrom: covered, gapTo: now, reason: 'cookie_expired' });
    console.log(`已创建回填任务 #${job.id}：${new Date(covered).toISOString()} ~ ${new Date(now).toISOString()}`);
  }
  console.log('如果服务正在运行，它会自动继续回填。');
}

main()
  .catch((err) => {
    console.error('操作失败:', err.message);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDb();
  });
