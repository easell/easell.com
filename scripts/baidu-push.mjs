/**
 * 百度搜索资源平台 · 普通收录（主动推送）
 *
 * 用法（在 easell 项目根目录执行）：
 *   BAIDU_TOKEN=你的token node scripts/baidu-push.mjs
 *   BAIDU_TOKEN=... npm run baidu:push
 *
 * token 来源：百度搜索资源平台 → 资源提交 → 普通收录 → API 提交
 * 站点必须先在平台完成验证（HTML 标签 / 文件 / CNAME 任一），否则接口返回 site error。
 *
 * 读取构建产物 dist/sitemap-0.xml（扁平 sitemap）逐条推送；百度单次上限 2000 条。
 * token 一律从环境变量读取，不写入仓库。
 */
import { readFileSync, existsSync } from 'node:fs';

const SITE = 'https://www.easell.com';
const token = process.env.BAIDU_TOKEN;

if (!token) {
  console.error('缺少 BAIDU_TOKEN。用法：BAIDU_TOKEN=xxx node scripts/baidu-push.mjs');
  process.exit(1);
}

const sitemapPath = 'dist/sitemap-0.xml';
if (!existsSync(sitemapPath)) {
  console.error(`找不到 ${sitemapPath}，请先执行 npm run build`);
  process.exit(1);
}

const xml = readFileSync(sitemapPath, 'utf-8');
const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());

if (urls.length === 0) {
  console.error('sitemap 中没有 URL');
  process.exit(1);
}
if (urls.length > 2000) {
  console.error(`共 ${urls.length} 条，超过百度单次 2000 条上限，请分批`);
  process.exit(1);
}

console.log(`推送 ${urls.length} 条 URL 到百度（站点 ${SITE}）…`);

const res = await fetch(
  `http://data.zz.baidu.com/urls?site=${encodeURIComponent(SITE)}&token=${encodeURIComponent(token)}`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: urls.join('\n'),
  },
);

const text = await res.text();
console.log('HTTP', res.status);
try {
  const json = JSON.parse(text);
  console.log(JSON.stringify(json, null, 2));
  if (json.success) {
    console.log(`\n成功推送 ${json.success} 条${json.remain !== undefined ? `，今日剩余配额 ${json.remain}` : ''}`);
  } else {
    console.error('\n推送未成功，按返回信息排查（常见：站点未验证 / token 错误 / 配额用尽）');
    process.exitCode = 1;
  }
} catch {
  console.error('返回非 JSON：', text.slice(0, 400));
  process.exitCode = 1;
}
