import { config, log } from '../config.js';
import { getHealth, logsTick, syncNow } from '../sync/engine.js';
import { closeDb } from '../db/index.js';

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);

async function main() {
  log('开始手动同步...');
  if (has('--drain')) {
    await syncNow({ force: true, drain: true });
  } else {
    await syncNow({ force: true });
  }

  const health = getHealth();
  console.log('');
  console.log('同步结果：');
  console.log(JSON.stringify(health, null, 2));
  log('手动同步结束');
}

main()
  .catch((err) => {
    console.error('同步失败:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDb();
  });
