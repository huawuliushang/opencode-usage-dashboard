import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = path.join(root, 'web', 'vendor');

const files = [
  ['node_modules/vue/dist/vue.global.prod.js', 'vue.global.prod.js'],
  ['node_modules/echarts/dist/echarts.min.js', 'echarts.min.js'],
];

fs.mkdirSync(vendorDir, { recursive: true });

let copied = 0;
for (const [from, to] of files) {
  const src = path.join(root, from);
  const dest = path.join(vendorDir, to);
  if (!fs.existsSync(src)) {
    console.warn(`[vendor] 跳过（未找到 ${from}），请先执行 npm install`);
    continue;
  }
  fs.copyFileSync(src, dest);
  copied += 1;
}

if (copied === files.length) {
  console.log(`[vendor] 已生成前端依赖到 web/vendor（${copied} 个文件）`);
}
