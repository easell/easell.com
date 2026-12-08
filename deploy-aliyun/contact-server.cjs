// 易采通官网在线留言接收服务（阿里云 ECS 版）
// 与 Cloudflare Pages Functions 版（functions/api/contact.js）同一套逻辑：
// honeypot 防垃圾 → 同源校验 → 字段校验 → 转发钉钉群机器人 → 中文致谢页
// 零 npm 依赖（内置 http/https/crypto + 自带 multipart 解析，表单无文件上传）。
// 运行：DINGTALK_WEBHOOK_URL='https://oapi.dingtalk.com/robot/send?access_token=...' DINGTALK_SECRET='SEC...' PORT=8787 node contact-server.cjs
// （生产用 systemd：deploy-aliyun/easell-contact.service）
// 环境变量：DINGTALK_WEBHOOK_URL / DINGTALK_SECRET 为主；WECOM_WEBHOOK_URL 为企微兜底（钉钉不可用时）
// 2026-11-29 新增询盘台账（五站共用）：
//   LEAD_LOG_TOKEN = 台账接口令牌（CF 四站与自动化共用同名值）
//   LEAD_LOG_DIR   = 台账 JSONL 目录（默认 /opt/easell/leadlog，按月分文件）
//   POST /api/lead-log  （token）五站上报一条结构化询盘记录
//   GET  /api/lead-log?from=&to=&mode=raw|summary （token）按时间窗取原始记录或汇总
//   POST /api/lead-ding  （token）{title,text} → 转发 markdown 到钉钉询盘群（周报用）
// 2026-12-04 新增：台账落盘后自动推 OKKI 线索（五站统一在此处，密钥只读 /opt/easell/.okki_credentials.json）
//   OKKI 凭证文件：/opt/easell/.okki_credentials.json（client_id/client_secret/api_base）
//   来源映射：EASELL→易采通官网 / KYSON→妙工 / MINGKAY→铭凯官网 / MOLYN→魔林官网 / YUHAO→御豪官网
//   去重：同 email+site 24h 内只推一次；老客户编码填 WWW-<站点>-<时间戳>-<随机>，唯一可追溯。

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const DING_WEBHOOK = process.env.DINGTALK_WEBHOOK_URL || '';
const DING_SECRET = process.env.DINGTALK_SECRET || '';
const WECOM_WEBHOOK = process.env.WECOM_WEBHOOK_URL || '';
const ALLOWED_HOST = process.env.ALLOWED_HOST || 'www.easell.com';
const LEAD_TOKEN = process.env.LEAD_LOG_TOKEN || '';
const LEAD_DIR = process.env.LEAD_LOG_DIR || '/opt/easell/leadlog';
const OKKI_CRED_FILE = process.env.OKKI_CRED_FILE || '/opt/easell/.okki_credentials.json';
const fs = require('fs');
const path = require('path');
const HOTLINE = '0731-88766800';

/** 清洗转企微 markdown 的文本（与 CF 版一致） */
function clean(v, max = 500) {
  return String(v || '').replace(/[`>[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 手机或固话：138xxxx / 0731-88766800 / 073188766800 均可 */
function isPhone(v) {
  const s = String(v || '').replace(/[\s()（）-]/g, '');
  return /^1[3-9]\d{9}$/.test(s) || /^0\d{2,3}\d{7,8}$/.test(s) || /^\d{7,8}$/.test(s);
}

function page(title, body, status = 200) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}｜易采通</title>
<style>
  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
         background:#fdf6f0; color:#2b2b2b; display:flex; align-items:center; justify-content:center;
         min-height:100vh; margin:0; padding:20px; }
  .card { background:#fff; border:1px solid #f0dccd; border-radius:12px; padding:44px 40px; max-width:480px; text-align:center; }
  h1 { color:#a84a08; font-size:24px; margin:0 0 14px; }
  p { color:#6b6b6b; line-height:1.9; margin:0 0 22px; font-size:15px; }
  a.btn { display:inline-block; background:#f57921; color:#fff; padding:12px 26px; border-radius:8px;
          text-decoration:none; font-weight:600; }
</style>
</head>
<body><div class="card"><h1>${title}</h1>${body}
<a class="btn" href="/">返回首页</a></div></body></html>`;
  return { status, html };
}

/** 极简 multipart/form-data 解析（仅文本字段，无文件） */
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = '--' + (m[1] || m[2]).trim();
  const fields = {};
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    const next = buf.indexOf(boundary, pos + boundary.length);
    if (next === -1) break;
    // 段内容：boundary 后跳过 \r\n，到下一个 boundary 前的 \r\n
    let start = pos + boundary.length;
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    let end = next - 2; // 去掉尾部 \r\n
    if (end <= start) { pos = next; continue; }
    const part = buf.slice(start, end);
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd !== -1) {
      const headers = part.slice(0, headEnd).toString('utf8');
      const nameMatch = /name="([^"]*)"/i.exec(headers);
      if (nameMatch) {
        fields[nameMatch[1]] = part.slice(headEnd + 4).toString('utf8');
      }
    }
    pos = next;
  }
  return fields;
}

/** 通用 https POST JSON，返回解析后的响应对象 */
function postJson(urlStr, payload) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const body = JSON.stringify(payload);
      const req = https.request(
        { hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try { resolve(JSON.parse(data)); } catch { resolve({ errcode: -1, raw: data.slice(0, 200) }); }
          });
        }
      );
      req.on('error', (e) => resolve({ errcode: -1, errmsg: e.message }));
      req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
      req.end(body);
    } catch (e) {
      resolve({ errcode: -1, errmsg: e.message });
    }
  });
}

/** 钉钉加签 URL：HMAC-SHA256(timestamp + "\n" + secret) → base64 → URLEncode（Node crypto） */
function dingSignedUrl() {
  const ts = String(Date.now());
  const sign = encodeURIComponent(
    crypto.createHmac('sha256', DING_SECRET).update(ts + '\n' + DING_SECRET).digest('base64')
  );
  return `${DING_WEBHOOK}${DING_WEBHOOK.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${sign}`;
}

/** 转发到群机器人：钉钉为主，企微兜底；返回 {channel, ok}；title 可自定义（周报用） */
async function forwardMessage(content, title = 'Easell Contact') {
  if (DING_WEBHOOK && DING_SECRET) {
    const url = dingSignedUrl();
    const j = await postJson(url, {
      msgtype: 'markdown', markdown: { title, text: content },
    });
    if (j.errcode === 0) return { channel: 'dingtalk', ok: true, result: j };
    console.error('DINGTALK REJECTED:', JSON.stringify(j));
    if (WECOM_WEBHOOK) {
      const wj = await postJson(WECOM_WEBHOOK, { msgtype: 'markdown', markdown: { content } });
      return { channel: 'wecom-fallback', ok: wj.errcode === 0, result: wj };
    }
    return { channel: 'dingtalk', ok: false, result: j };
  }
  if (WECOM_WEBHOOK) {
    const wj = await postJson(WECOM_WEBHOOK, { msgtype: 'markdown', markdown: { content } });
    return { channel: 'wecom-fallback', ok: wj.errcode === 0, result: wj };
  }
  return { channel: 'none', ok: false, skipped: true };
}

/* ───────────────────────── 询盘台账（2026-11-29 新增）───────────────────────── */

/** 常量时间比较令牌，防时序侧信道；支持 header x-lead-token 或 query ?token= */
function leadTokenOk(req, u) {
  if (!LEAD_TOKEN) return false;
  const got = String(req.headers['x-lead-token'] || u.searchParams.get('token') || '');
  const a = Buffer.from(got);
  const b = Buffer.from(LEAD_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function jsonOut(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** 读取 JSON 请求体（≤256KB），失败返回 null */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let dead = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) { dead = true; resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

/** 追加一条台账记录（按月分文件）；目录不存在自动创建 */
function appendLead(record) {
  const ts = String(record.ts || new Date().toISOString());
  const rec = { ...record, ts, _received: new Date().toISOString() };
  const file = path.join(LEAD_DIR, `leads-${ts.slice(0, 7)}.jsonl`);
  fs.mkdirSync(LEAD_DIR, { recursive: true });
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  return rec;
}

/** 读取全部台账记录（按月文件名排序）；缺目录返回空数组 */
function loadLeads() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(LEAD_DIR).filter((f) => f.endsWith('.jsonl')).sort(); }
  catch { return out; }
  for (const f of files) {
    const lines = fs.readFileSync(path.join(LEAD_DIR, f), 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
    }
  }
  return out;
}

/** 台账记录的国别/意向归一（五站字段名不同） */
function leadCountry(r) { return String(r.country || r.region || '').trim(); }
function leadTopic(r) {
  if (Array.isArray(r.intents) && r.intents.length) return r.intents.join(', ');
  return String(r.topic || r.formType || r.market || '').trim();
}
function leadCompany(r) { return String(r.org || r.company || r.name || '').trim(); }

/** 汇总：总数/各站/按天/国别/意向/高分线索 */
function summarizeLeads(records) {
  const bySite = {};
  const byDay = {};
  for (const r of records) {
    const site = String(r.site || 'UNKNOWN');
    const s = (bySite[site] ||= { total: 0, byGrade: {}, countries: {}, topics: {} });
    s.total += 1;
    const grade = String(r.grade || '—');
    s.byGrade[grade] = (s.byGrade[grade] || 0) + 1;
    const c = leadCountry(r) || '—';
    s.countries[c] = (s.countries[c] || 0) + 1;
    const t = leadTopic(r) || '—';
    s.topics[t] = (s.topics[t] || 0) + 1;
    const day = String(r.ts || '').slice(0, 10);
    if (day) byDay[day] = (byDay[day] || 0) + 1;
  }
  // 各站只保留出现最多的前 5 项，避免周报膨胀
  for (const s of Object.values(bySite)) {
    const top = (m) => Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 5));
    s.countries = top(s.countries);
    s.topics = top(s.topics);
  }
  const hot = records
    .filter((r) => r.grade === 'A' || Number(r.score) >= 10)
    .map((r) => ({ site: r.site, ts: r.ts, name: r.name, company: leadCompany(r), email: r.email, country: leadCountry(r), score: r.score, grade: r.grade }));
  return {
    total: records.length,
    bySite: Object.fromEntries(Object.entries(bySite).map(([k, v]) => [k, v.total])),
    detail: bySite,
    byDay,
    hotLeads: hot,
  };
}

/* ─────────────────── 反垃圾（2026-12-08）：挡 bot 灌水，保护 OKKI 线索池 ───────────────────
 * 通用规则，不依赖固定邮箱黑名单（bot 会换邮箱）：
 *   1) 内容关键词：博彩/财讯钓鱼链接、SEO 获客推广话术
 *   2) 测试单：@example.* 邮箱、okki-push-test、请勿跟进/verify 等联调残留
 *   3) 行为特征：同一邮箱 24h 内重复提交 ≥3 次（轰炸）；org=google + 非英语乱码短留言
 *   4) 内部测试邮箱：公司自测地址（明确、固定的小集合）
 * 判定为垃圾时：仍回致谢页给访客（不暴露拦截），但不落台账、不推 OKKI、不转钉钉。
 * 保守原则：message 为空的询盘一律放行（可能是懒得填留言的真客户），绝不误伤真单。
 */
const SPAM_CONTENT = [
  /telegra\.ph/i,
  /(read the news|earn|make money|guide decisions).{0,60}(\$50|50,?000,?000|photonic|million)/i,
  /\$50[,\s]?000[,\s]?000/i,
  /leadgen|lead\s?generation|ultralead|boostlead|trysemly|semly\.ai|boostedge/i,
  /if i were a customer|would you call me|checked.{0,30}chatgpt|competitors are recommended|the clock would already be running/i,
];
const SPAM_TEST = [
  /@example\.(com|org|net|test)$/i,
  /okki-push-test|勿跟进|please ignore|fieldtest|自动化.*(验证|测试)|请勿跟进/i,
];
const INTERNAL_TEST_EMAILS = new Set([
  'steven@yuhao.group', 'adseller@gmail.com', '35690138@qq.com', '356@qq.com',
]);

/** 返回垃圾原因字符串；正常返回 null。allLeads 用于频率判定，可为空数组。 */
function spamReason(rec, allLeads) {
  const text = ['message', 'topic', 'org', 'company', 'name', 'region']
    .map((k) => String(rec[k] || '')).join(' | ');
  const email = String(rec.email || '').trim().toLowerCase();

  for (const re of SPAM_CONTENT) if (re.test(text)) return 'content-scam-or-promo';
  for (const re of SPAM_TEST) if (re.test(text) || re.test(email)) return 'test-record';
  if (INTERNAL_TEST_EMAILS.has(email)) return 'internal-test-email';

  // 行为：同一邮箱 24h 内 ≥3 次视为轰炸
  if (email && /.+@.+\..+/.test(email)) {
    const since = Date.now() - 24 * 3600 * 1000;
    const n = allLeads.filter((r) =>
      String(r.email || '').trim().toLowerCase() === email &&
      new Date(r._received || r.ts || 0).getTime() >= since
    ).length;
    if (n >= 2) return 'email-flood'; // 含本次即第 3 条
  }

  // 行为：org=google（或空）+ 留言是小语种乱码/问价模板，且来自免费邮箱
  const org = String(rec.org || rec.company || '').trim().toLowerCase();
  const msg = String(rec.message || '').trim();
  const freeMail = /@(gmail|hotmail|yahoo|outlook|qq|msn)\./i.test(email);
  if (freeMail && (org === 'google' || !org) && msg &&
      /\b(price|cena|kaina|pris|harga|prix|preis|precio|가격|قيمة|цена)\b/i.test(msg) &&
      msg.length < 60) {
    return 'bot-price-template';
  }
  return null;
}

/** 处理 /api/lead-log：POST=上报，GET=取数（mode=raw|summary） */
async function handleLeadLog(req, res, u) {
  if (!leadTokenOk(req, u)) return jsonOut(res, 401, { ok: false, error: 'unauthorized' });
  if (req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return jsonOut(res, 400, { ok: false, error: 'invalid json' });
    if (!body.site) return jsonOut(res, 400, { ok: false, error: 'site required' });
    try {
      // 反垃圾：命中则不落台账、不推 OKKI，但对上游仍回 200（不暴露拦截、不影响访客致谢页）
      const spam = spamReason(body, loadLeads());
      if (spam) {
        console.log('[antispam] blocked:', spam, body.site, String(body.email || '').slice(0, 40));
        return jsonOut(res, 200, { ok: true, filtered: spam });
      }
      const rec = appendLead(body);
      console.log('[leadlog] saved:', rec.site, rec.ts);
      // 推 OKKI：不 await 到底层网络之外——用 fire-and-forget，访客响应不受 OKKI 可用性影响
      pushToOkki(rec).catch((e) => console.error('[okki] unexpected error:', e.message));
      return jsonOut(res, 200, { ok: true });
    } catch (e) {
      console.error('[leadlog] save FAILED:', e.message);
      return jsonOut(res, 500, { ok: false, error: 'save failed' });
    }
  }
  if (req.method === 'GET') {
    const from = u.searchParams.get('from') || '0000-01-01';
    const to = u.searchParams.get('to') || '9999-12-31';
    const mode = u.searchParams.get('mode') || 'summary';
    const all = loadLeads().filter((r) => {
      const d = String(r.ts || '').slice(0, 10);
      return d >= from && d <= to; // to 为闭区间日期
    });
    if (mode === 'raw') return jsonOut(res, 200, { ok: true, count: all.length, records: all });
    return jsonOut(res, 200, { ok: true, count: all.length, summary: summarizeLeads(all) });
  }
  return jsonOut(res, 405, { ok: false, error: 'method not allowed' });
}

/** 处理 /api/lead-ding：POST {title,text} → 转发钉钉询盘群（自动化周报回发用） */
async function handleLeadDing(req, res, u) {
  if (!leadTokenOk(req, u)) return jsonOut(res, 401, { ok: false, error: 'unauthorized' });
  if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' });
  const body = await readJsonBody(req);
  if (!body || !body.text) return jsonOut(res, 400, { ok: false, error: 'text required' });
  const title = String(body.title || '五站询盘周报').slice(0, 64);
  const text = String(body.text).slice(0, 18000);
  const delivery = await forwardMessage(text, title);
  if (!delivery.ok) console.error('[lead-ding] forward FAILED:', JSON.stringify(delivery.result));
  return jsonOut(res, delivery.ok ? 200 : 502, { ok: delivery.ok, channel: delivery.channel });
}

/* ───────────────────────── OKKI 线索直推（2026-12-04 新增）───────────────────────── */

/** 站点 → OKKI 来源名（2026-12-04 已在后台建好五个来源，origin_list 传名称即自动匹配 ID） */
const OKKI_ORIGIN = {
  EASELL: '易采通官网',
  'EASELL-CF': '易采通官网',
  KYSON: '妙工',
  MINGKAY: '铭凯官网',
  MOLYN: '魔林官网',
  YUHAO: '御豪官网',
};

/** 读 OKKI 凭证文件（本地绝对路径，绝不进仓库/日志）；失败返回 null */
function loadOkkiCred() {
  try {
    const raw = fs.readFileSync(OKKI_CRED_FILE, 'utf8');
    const c = JSON.parse(raw);
    if (!c.client_id || !c.client_secret || !c.api_base) return null;
    return c;
  } catch (e) {
    console.error('[okki] cred file unreadable:', OKKI_CRED_FILE, e.message);
    return null;
  }
}

/** 取 OKKI token（client_credentials 模式，8h 有效）；失败返回 null */
function okkiToken(cred) {
  return new Promise((resolve) => {
    try {
      const u = new URL('/v1/oauth2/access_token', cred.api_base);
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: cred.client_id,
        client_secret: cred.client_secret,
        scope: 'lead',
      }).toString();
      const req = https.request(
        { hostname: u.hostname, path: u.pathname, method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              const j = JSON.parse(data);
              resolve(j.access_token || null);
            } catch { resolve(null); }
          });
        }
      );
      req.on('error', (e) => { console.error('[okki] token error:', e.message); resolve(null); });
      req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
      req.end(body);
    } catch (e) {
      console.error('[okki] token failed:', e.message);
      resolve(null);
    }
  });
}

/** 推一条线索到 OKKI；成功返回 lead_id，失败返回 null（不抛错，不阻塞主链路） */
function okkiPushLead(token, cred, payload) {
  return new Promise((resolve) => {
    try {
      const u = new URL('/v1/lead/push', cred.api_base);
      const body = JSON.stringify(payload);
      const req = https.request(
        { hostname: u.hostname, path: u.pathname, method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), Authorization: token } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              const j = JSON.parse(data);
              if (j.code === 200 && j.data && j.data.lead_id) resolve(j.data.lead_id);
              else { console.error('[okki] push rejected:', JSON.stringify(j).slice(0, 300)); resolve(null); }
            } catch { console.error('[okki] push bad response:', data.slice(0, 200)); resolve(null); }
          });
        }
      );
      req.on('error', (e) => { console.error('[okki] push error:', e.message); resolve(null); });
      req.setTimeout(12000, () => { req.destroy(new Error('timeout')); });
      req.end(body);
    } catch (e) {
      console.error('[okki] push failed:', e.message);
      resolve(null);
    }
  });
}

/** 从台账记录映射 OKKI 线索字段（五站字段名不同，此处归一） */
function okkiLeadFromRecord(rec) {
  const site = String(rec.site || '');
  const origin = OKKI_ORIGIN[site];
  if (!origin) return null; // 未知站点不推（DEPLOY-TEST 等）

  const company = String(rec.org || rec.company || rec.name || '').trim().slice(0, 120);
  const contact = String(rec.name || '').trim().slice(0, 50);
  const email = String(rec.email || '').trim();
  const phone = String(rec.phone || '').trim();
  const country = String(rec.country || rec.region || '').trim().slice(0, 60);
  const topic = String(rec.topic || (Array.isArray(rec.intents) ? rec.intents.join(',') : rec.formType || rec.market || '')).trim().slice(0, 200);
  const message = String(rec.message || '').trim().slice(0, 800);

  // 客户：优先用真实姓名，没姓名用公司名；必须有邮箱或电话
  const customer = { main_customer_flag: 1 };
  if (contact) customer.name = contact;
  else if (company) customer.name = company;
  if (email) customer.email = email;
  if (phone) { customer.tel = phone; customer.tel_area_code = phone.startsWith('0') ? '' : '86'; }

  // 必填：name（线索名）、老客户编码（自定义必填，唯一可追溯）
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  const code = `WWW-${site}-${stamp}-${rand}`;

  const payload = {
    name: (company || contact || '官网询盘').slice(0, 60),
    origin_list: [origin],
    remark: [`五站官网询盘｜站点 ${site}`, topic && `来意 ${topic}`, message && `需求 ${message}`, email && `邮箱 ${email}`, phone && `电话 ${phone}`].filter(Boolean).join('；').slice(0, 900),
    '33817330503314': code,
    customers: [customer],
  };
  if (company) payload.company_name = company;
  if (country) payload.country = country.length === 2 ? country.toUpperCase() : country;
  return payload;
}

/** 去重：同 email+site 在 24h 内已推过则跳过。笨办法但够用：扫最近台账里的 okki_lead_id 标记 */
function okkiAlreadyPushed(rec, allLeads) {
  const email = String(rec.email || '').trim().toLowerCase();
  if (!email) return false;
  const since = Date.now() - 24 * 3600 * 1000;
  return allLeads.some((r) => {
    if (!r.okki_lead_id) return false;
    if (String(r.email || '').trim().toLowerCase() !== email) return false;
    if (String(r.site) !== String(rec.site)) return false;
    const t = new Date(r.ts || r._received || 0).getTime();
    return t >= since;
  });
}

/** 台账落盘成功后调用：异步推 OKKI，失败只记日志。 */
async function pushToOkki(rec) {
  const cred = loadOkkiCred();
  if (!cred) return;
  const payload = okkiLeadFromRecord(rec);
  if (!payload) { console.log('[okki] skip unknown site:', rec.site); return; }
  if (okkiAlreadyPushed(rec, loadLeads())) { console.log('[okki] skip duplicate:', rec.site, rec.email); return; }
  const token = await okkiToken(cred);
  if (!token) return;
  const leadId = await okkiPushLead(token, cred, payload);
  if (leadId) {
    console.log('[okki] pushed:', rec.site, leadId);
    // 回写标记到刚落盘的那条台账（按 _received 精确定位，避免误标别人）
    try {
      const file = path.join(LEAD_DIR, `leads-${String(rec.ts || '').slice(0, 7)}.jsonl`);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      let hit = false;
      const out = lines.map((line) => {
        if (!line.trim() || hit) return line;
        try {
          const o = JSON.parse(line);
          if (o._received === rec._received && o.site === rec.site) {
            o.okki_lead_id = leadId; hit = true;
            return JSON.stringify(o);
          }
        } catch { /* 坏行原样保留 */ }
        return line;
      });
      if (hit) fs.writeFileSync(file, out.join('\n'), 'utf8');
    } catch (e) {
      console.error('[okki] mark lead id failed:', e.message);
    }
  }
}

/* ───────────────────────── 主路由 ───────────────────────── */

const server = http.createServer(async (req, res) => {
  const respond = ({ status, html }) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  };

  let u;
  try { u = new URL(req.url, 'http://127.0.0.1'); } catch { u = new URL('/', 'http://127.0.0.1'); }
  const route = u.pathname;

  if (route === '/api/lead-log') return handleLeadLog(req, res, u);
  if (route === '/api/lead-ding') return handleLeadDing(req, res, u);

  if (route !== '/api/contact') {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not Found');
  }
  if (req.method !== 'POST') {
    return respond({ status: 405, html: 'Method Not Allowed' });
  }

  // 防滥用基线：请求体 ≤ 64KB
  const len = Number(req.headers['content-length'] || 0);
  if (len > 64 * 1024) {
    res.writeHead(413, { 'content-type': 'text/plain' });
    return res.end('Payload Too Large');
  }

  // 同源校验：带 Origin 且 host 不符 → 403
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === ALLOWED_HOST; } catch { ok = false; }
    if (!ok) {
      return respond(page('提交被拒绝了', '<p>请从易采通官网（www.easell.com）提交留言。</p>', 403));
    }
  }

  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) {
      res.writeHead(413, { 'content-type': 'text/plain' });
      return res.end('Payload Too Large');
    }
    chunks.push(c);
  }
  const body = Buffer.concat(chunks);
  const ctype = req.headers['content-type'] || '';
  const form = /multipart\/form-data/i.test(ctype)
    ? parseMultipart(body, ctype)
    : Object.fromEntries(new URLSearchParams(body.toString('utf8')));

  if (!form) {
    return respond(page('表单读取失败', '<p>留言没能读出来，请返回上一页重新提交，或直接拨打服务热线。</p>'));
  }

  // honeypot：机器人填了隐藏字段 → 假装成功，直接丢弃
  if (String(form.website || '').trim() !== '') {
    return respond(page('已收到', '<p>您的留言已收到。</p>'));
  }

  const lead = {
    name: clean(form.name, 50),
    org: clean(form.company || form.org, 120),
    phone: clean(form.phone, 40),
    email: clean(form.email, 120),
    region: clean(form.region, 60),
    topic: clean(form.topic, 60),
    message: clean(form.message, 800),
    from: clean(form.page, 120) || '/contact/',
    ref: clean(form.ref, 300),
    trail: clean(form.trail, 500),
    receivedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + '（北京时间）',
  };

  // 必填校验：至少一个联系方式（手机或邮箱），其余选填由销售跟进补全
  if (!lead.phone && !lead.email) {
    return respond(page('还差一点信息',
      '<p>请返回留下<strong>手机号或邮箱</strong>中的至少一项，方便我们回复你。</p>'));
  }
  if (lead.phone && !isPhone(lead.phone)) {
    return respond(page('手机号格式不对', '<p>请返回检查手机号是否填完整（11 位），或改为填写邮箱。</p>'));
  }
  if (!lead.phone && lead.email && !/.+@.+\..+/.test(lead.email)) {
    return respond(page('邮箱格式不对', '<p>请返回检查邮箱地址是否正确，或改为填写手机号。</p>'));
  }

  // 反垃圾：命中则假装成功回致谢页，但不转钉钉、不落台账、不推 OKKI
  const spam = spamReason({ ...lead, email: lead.email, org: lead.org }, loadLeads());
  if (spam) {
    console.log('[antispam] blocked easell:', spam, String(lead.email || '').slice(0, 40));
    return respond(page('已收到', '<p>您的留言已收到。</p>'));
  }

  // 转发群机器人：钉钉为主、企微兜底（errcode!==0 → 记日志，不丢单不阻塞）
  // 溯源行：来源页必有；浏览轨迹/站外来路拿到才拼，方便按来路精准回复
  const sourceLines = [`来源页：${lead.from}`];
  if (lead.trail && lead.trail !== lead.from) sourceLines.push(`浏览轨迹：${lead.trail}`);
  if (lead.ref) sourceLines.push(`站外来路：${lead.ref}`);
  const delivery = await forwardMessage(
    `**官网在线留言 — 易采通**\n` +
    `姓名：${lead.name}\n` +
    `单位：${lead.org || '—'}\n` +
    `手机：${lead.phone || '—'}\n` +
    `邮箱：${lead.email || '—'}\n` +
    `地区：${lead.region || '—'}\n` +
    `来意：${lead.topic}\n` +
    `说明：${lead.message || '—'}\n` +
    sourceLines.join('\n') + '\n' +
    `时间：${lead.receivedAt}`
  );
  if (delivery.skipped) {
    console.log('[contact] no webhook configured. Lead:', JSON.stringify(lead));
  } else if (!delivery.ok) {
    console.error(`[contact] ${delivery.channel} forward FAILED:`, JSON.stringify(delivery.result), '— lead:', JSON.stringify(lead));
  } else {
    console.log(`[contact] ${delivery.channel} forwarded ok:`, lead.name, lead.org, lead.topic);
  }

  // 易采通自己的询盘也落台账（ECS 端直写，尽力而为不阻塞响应）
  try {
    appendLead({
      site: 'EASELL',
      name: lead.name, org: lead.org, phone: lead.phone, email: lead.email,
      region: lead.region, topic: lead.topic, message: lead.message,
      from: lead.from, ref: lead.ref, trail: lead.trail,
      channel: delivery.channel,
      ts: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[leadlog] easell self-log failed:', e.message);
  }
  // 推 OKKI（五站统一在台账落盘点触发，失败不影响访客致谢页）
  pushToOkki({
    site: 'EASELL', ts: new Date().toISOString(), _received: new Date().toISOString(),
    name: lead.name, org: lead.org, phone: lead.phone, email: lead.email,
    region: lead.region, topic: lead.topic, message: lead.message,
  }).catch((e) => console.error('[okki] unexpected error:', e.message));

  respond(page('留言已收到',
    '<p>我们会在<strong>一个工作日内</strong>与你联系。着急的话可以直接拨打服务热线 <strong>0731-88766800</strong>。</p>'));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[contact-server] listening on 127.0.0.1:${PORT}, webhook ${(DING_WEBHOOK || WECOM_WEBHOOK) ? 'configured' : 'NOT SET'}`);
});
