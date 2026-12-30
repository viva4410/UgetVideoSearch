// 检索链路验证脚本：片名 -> 搜索引擎发现 -> 播放页解析 -> m3u8 直链 -> 可用性验证
// 用法: node probe.mjs "进击的巨人"
// 目的: 只验证命中率，不做界面

// 这类站的证书链普遍不规范，默认 TLS 校验会直接拒连，验证阶段必须放宽
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const rawArgs = process.argv.slice(2);
const typeArg = rawArgs.find((a) => a.startsWith('--type='));
const genre = typeArg ? typeArg.split('=')[1] : '电影';
const name = rawArgs
  .filter((a) => !a.startsWith('--'))
  .join(' ')
  .trim();
if (!name) {
  console.error('用法: node probe.mjs "片名" [--type=韩剧|动漫|美剧|日剧|电影]');
  process.exit(1);
}

const t0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { timeout = 20000, referer } = {}) {
  const headers = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  if (referer) headers.Referer = referer;
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  return { status: res.status, finalUrl: res.url, text };
}

// ---------- 阶段 1: 发现 ----------
// 实测结论：体裁词是决定性变量；m3u8 / voddetail / 第01集 这类技术词会把结果带向词典和文档站
async function bingRss(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&setlang=zh-CN`;
  const { status, text } = await get(url);
  const links = [...text.matchAll(/<link>([^<]+)<\/link>/g)]
    .map((m) => m[1].replace(/&amp;/g, '&').trim())
    .filter((u) => /^https?:\/\//.test(u) && !/bing\.com/.test(u));
  return { status, links };
}

// 实测：搜狗纯HTTP拿空页、百度直接验证码、头条纯JS渲染，只有 Bing 和 360 可用
async function so360(query) {
  const url = `https://www.so.com/s?q=${encodeURIComponent(query)}`;
  const { status, text } = await get(url);
  const jumps = [...text.matchAll(/<h3[^>]*>\s*<a[^>]+href="([^"]+)"/g)]
    .map((m) => m[1])
    .map((u) => (u.startsWith('http') ? u : `https://www.so.com${u}`))
    .slice(0, 8);
  const real = [];
  for (const j of jumps) {
    try {
      const r = await fetch(j, {
        headers: { 'User-Agent': UA },
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      // 360 的跳转页不是 302，而是 JS window.location.replace 或 meta refresh
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (loc) real.push(new URL(loc, j).href);
        continue;
      }
      const body = await r.text();
      const m = body.match(/location\.replace\("([^"]+)"\)/) || body.match(/URL='([^']+)'/);
      if (m && !/so\.com/.test(new URL(m[1]).host)) real.push(m[1]);
    } catch {}
  }
  return { status, links: real };
}

const discovered = [];
console.log(`\n[1/4] 搜索引擎发现 —— 片名: ${name} (${genre})`);

const bingQueries = [
  `${name} 在线观看`,
  `${name} ${genre} 在线观看`,
  `${name} ${genre} 在线看`,
  `${name} ${genre} 免费观看`,
  `${name} 全集 在线`,
];
for (const q of bingQueries) {
  try {
    const { status, links } = await bingRss(q);
    for (const u of links) discovered.push(u);
    console.log(`  bing  "${q}" -> ${status}, ${links.length} 条`);
  } catch (e) {
    console.log(`  bing  "${q}" -> 失败: ${e.message}`);
  }
  await sleep(400);
}

for (const q of [`${name} ${genre} 在线观看`, `${name} 在线观看`]) {
  try {
    const { status, links } = await so360(q);
    for (const u of links) discovered.push(u);
    console.log(`  360   "${q}" -> ${status}, ${links.length} 条`);
  } catch (e) {
    console.log(`  360   "${q}" -> 失败: ${e.message}`);
  }
  await sleep(400);
}

const PLAY_PATH = /(\/p\/\d+-\d+-\d+|\/nf-play\/|vodplay|\/play\/|\/v\/\d+|play-\d+)/i;
// 排除百科、正版付费平台、社交站：它们必然拿不到免费直链，白烧请求
const BLOCKED =
  /(baike\.baidu|baidu\.com|wikipedia|zhihu|douban|bilibili|acfun|weibo|iqiyi\.com|v\.qq\.com|youku|mgtv|primevideo|netflix|disneyplus|youtube|sohu\.com|360kan|hao\.360|360\.com)/i;

// 只留“像影视站”的候选：域名或路径带影视特征，过滤词典、古诗、百科、资讯
const VIDEO_HINT =
  /(vod|play|detail|anime|drama|tv|movie|dm|ys|kan|video|watch|film|episode)/i;
function looksVideo(url) {
  const u = new URL(url);
  return VIDEO_HINT.test(u.host) || VIDEO_HINT.test(u.pathname);
}

const uniq = [...new Set(discovered.map((u) => u.split('#')[0]))]
  .filter((u) => !/\.(jpg|png|css|js)$/i.test(u))
  .filter((u) => !BLOCKED.test(new URL(u).host))
  .filter((u) => looksVideo(u));
const candidates = uniq.slice(0, 25);
console.log(`  去重后候选: ${uniq.length}，本轮取前 ${candidates.length} 个`);

// ---------- 阶段 2+3: 抓取页面并提取 ----------
function pickUrls(html) {
  const out = new Set();
  // 苹果CMS / 常见 CMS 的播放配置
  const cfg = html.match(/player_[a-zA-Z0-9_]+\s*=\s*(\{[\s\S]{0,4000}?\})\s*<\//);
  if (cfg) {
    try {
      const obj = JSON.parse(cfg[1]);
      if (obj.url) out.add(obj.url);
      if (obj.url_next) out.add(obj.url_next);
    } catch {
      for (const m of cfg[1].matchAll(/"url(?:_next)?"\s*:\s*"([^"]+)"/g)) out.add(m[1]);
    }
  }
  // 全页面兜底扫描
  for (const m of html.matchAll(/https?:(?:\\?\/){2}[^"'\s<>()]+?\.(?:m3u8|mp4)/g)) out.add(m[0]);
  return [...out].map((u) => u.replace(/\\\//g, '/')).filter((u) => /\.(m3u8|mp4)/i.test(u));
}

function pickPlayLinks(html, base) {
  const links = new Set();
  // 播放页链接
  for (const m of html.matchAll(/href="([^"]+)"/g)) {
    const href = m[1];
    if (!PLAY_PATH.test(href)) continue;
    try {
      links.add(new URL(href, base).href);
    } catch {}
  }
  // iframe 播放器：直链通常在 iframe 内页
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
    try {
      const u = new URL(m[1], base).href;
      if (!/about:blank|javascript:/i.test(u)) links.add(u);
    } catch {}
  }
  return [...links].slice(0, 3);
}

function parseM3u8(text, baseUrl) {
  const segs = (text.match(/#EXTINF:/g) || []).length;
  const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)/g)].map((m) => m[1]);
  const encrypted = /#EXT-X-KEY/.test(text);
  const dur = [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + parseFloat(m[1]), 0);
  // 多码率索引：取第一条子播放列表继续追
  let variantUrl = null;
  if (variants.length) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!/^#EXT-X-STREAM-INF/.test(lines[i])) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (l && !l.startsWith('#')) {
          try {
            variantUrl = new URL(l, baseUrl).href;
          } catch {}
          break;
        }
      }
      break;
    }
  }
  return { segs, variants: variants.length, encrypted, minutes: Math.round(dur / 60), variantUrl };
}

async function verifyStream(url, referer) {
  try {
    const { status, text } = await get(url, { referer, timeout: 20000 });
    if (status !== 200) return { ok: false, status };
    let p = parseM3u8(text, url);
    const isMaster = p.variants > 0 && p.segs === 0;
    if (isMaster && p.variantUrl) {
      try {
        const sub = await get(p.variantUrl, { referer, timeout: 20000 });
        const p2 = parseM3u8(sub.text, p.variantUrl);
        p = { ...p2, variants: p.variants, isMaster: true };
      } catch {}
    }
    return { ok: p.segs > 0, status, ...p, isMaster };
  } catch (e) {
    return { ok: false, error: e.message + (e.cause ? ` / ${e.cause.message || e.cause.code}` : '') };
  }
}

console.log(`\n[2/4] 抓取候选页并提取播放地址`);

async function handleCandidate(url) {
  const host = new URL(url).host;
  const rec = { url, host, hops: [], streams: [], episodes: 0, note: '' };
  let html;
  try {
    const r = await get(url);
    if (r.status !== 200) return { ...rec, note: `HTTP ${r.status}` };
    html = r.text;
    rec.hops.push(url);
  } catch (e) {
    return { ...rec, note: `抓取失败: ${e.message}` };
  }

  rec.episodes = new Set([...html.matchAll(/href="[^"]*?-\d+-\d+\.html"/g)]).size;
  let streams = pickUrls(html);
  let page = html;

  // 详情页 -> 播放页 -> iframe，最多两层
  for (let depth = 0; depth < 2 && streams.length === 0; depth++) {
    const nexts = pickPlayLinks(page, rec.hops.at(-1));
    let progressed = false;
    for (const n of nexts) {
      try {
        const r = await get(n);
        if (r.status !== 200) continue;
        rec.hops.push(n);
        page = r.text;
        progressed = true;
        streams = pickUrls(page);
        if (streams.length) break;
      } catch {}
    }
    if (!progressed) break;
  }

  if (!streams.length) {
    const flags = [];
    if (/iframe/i.test(page)) flags.push('有iframe');
    if (/player_/i.test(page)) flags.push('有player配置');
    if (page.length < 3000) flags.push(`页面过短${page.length}`);
    rec.note = `无播放配置${flags.length ? ' ' + flags.join(' ') : ''}`;
    const snip = page.match(/player_[a-zA-Z0-9_]+\s*=\s*(\{[\s\S]{0,240})/);
    if (snip) rec.snippet = snip[1];
  }
  rec.streams = streams;
  return rec;
}

const results = [];
const QUEUE = 3;
let cursor = 0;
async function worker() {
  while (cursor < candidates.length) {
    const idx = cursor++;
    const c = candidates[idx];
    const r = await handleCandidate(c);
    results.push(r);
    const tag = r.streams.length ? `直链 ${r.streams.length}` : r.note || '无直链';
    console.log(`  ${idx + 1}. ${r.host} -> ${tag}`);
    if (r.snippet) console.log(`     配置片段: ${r.snippet.slice(0, 200)}`);
  }
}
await Promise.all(Array.from({ length: QUEUE }, worker));

// ---------- 阶段 2.5: 浏览器兜底（HTML 提不出直链时） ----------
// 实测价值：encrypt=2 这类加密播放配置无法静态解析，但播放器自己会拉真实流，网络层可直接截获
async function browserHarvest(urls) {
  const out = [];
  let browser = null;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--ignore-certificate-errors', '--disable-blink-features=AutomationControlled'],
    });
    const ctx = await browser.newContext({
      userAgent: UA,
      ignoreHTTPSErrors: true,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    for (const u of urls) {
      const page = await ctx.newPage();
      const streams = new Set();
      page.on('response', (r) => {
        const s = r.url();
        if (/\.(m3u8|mp4)(\?|#|$)/i.test(s) && r.status() < 400) streams.add(s);
      });
      try {
        await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 35000 });
        await page.waitForTimeout(5500);
        if (!streams.size) {
          const href = await page.evaluate(() => {
            const a = [...document.querySelectorAll('a[href]')]
              .map((x) => x.getAttribute('href') || '')
              .find((h) => /(\/watch\/|\/play\/|\/episode\/|\/nf-play\/|vodplay)/i.test(h));
            return a || null;
          });
          if (href) {
            await page.goto(new URL(href, page.url()).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForTimeout(5500);
          }
        }
      } catch {}
      out.push({ url: u, streams: [...streams] });
      await page.close();
    }
  } catch (e) {
    console.log(`  浏览器兜底不可用: ${e.message.slice(0, 70)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return out;
}

const needBrowser = results.filter((r) => !r.streams.length).slice(0, 3);
if (needBrowser.length) {
  console.log(`\n[2.5/4] 浏览器兜底 —— 对 ${needBrowser.length} 个提取失败的页面`);
  const bres = await browserHarvest(needBrowser.map((r) => r.url));
  for (const b of bres) {
    const rec = results.find((r) => r.url === b.url);
    if (!rec) continue;
    if (b.streams.length) {
      rec.streams = b.streams;
      rec.note = '';
      console.log(`  ${rec.host} -> 浏览器捕获 ${b.streams.length} 条流`);
    } else {
      console.log(`  ${rec.host} -> 浏览器也拿不到（站点限流/反自动化）`);
    }
  }
}

// 播放器常把真实流塞在包装页的 url 参数里，先剥一层
function cleanStream(u) {
  try {
    const inner = new URL(u).searchParams.get('url');
    if (inner && /\.(m3u8|mp4)/i.test(inner)) return inner;
  } catch {}
  return u;
}
function pickBest(streams) {
  const cleaned = [...new Set(streams.map(cleanStream))];
  return (
    cleaned.find((u) => /\.m3u8(\?|#|$)/i.test(u)) ||
    cleaned.find((u) => /\.mp4(\?|#|$)/i.test(u)) ||
    cleaned[0]
  );
}

// ---------- 阶段 4: 直链可用性验证 ----------
console.log(`\n[3/4] 验证直链可用性`);
const verified = [];
for (const r of results) {
  if (!r.streams.length) continue;
  const s = pickBest(r.streams);
  const v = await verifyStream(s, r.hops.at(-1));
  verified.push({ ...r, stream: s, verdict: v });
  const txt = v.ok
    ? `可播 ${v.minutes}分钟 ${v.segs}分片${v.encrypted ? ' AES加密' : ''}${v.variants ? ` ${v.variants}码率` : ''}`
    : v.error || `HTTP ${v.status}`;
  console.log(`  ${r.host} -> ${txt}`);
  if (!v.ok) console.log(`     直链: ${s}`);
}

// ---------- 汇总 ----------
console.log(`\n[4/4] 汇总`);
const total = results.length;
const withStream = results.filter((r) => r.streams.length).length;
const playable = verified.filter((v) => v.verdict.ok).length;
console.log(`  搜索查询: ${bingQueries.length + 2} 条（Bing ${bingQueries.length} + 360 2）`);
console.log(`  候选页:   ${total}`);
console.log(`  拿到直链: ${withStream}  (${total ? Math.round((withStream / total) * 100) : 0}%)`);
console.log(`  验证可播: ${playable}  (${total ? Math.round((playable / total) * 100) : 0}%)`);
console.log(`  总耗时:   ${((Date.now() - t0) / 1000).toFixed(1)}s`);

if (verified.length) {
  console.log(`\n  有效结果:`);
  for (const v of verified.filter((x) => x.verdict.ok)) {
    console.log(`  ── ${v.host}`);
    console.log(`     直链: ${v.stream}`);
    console.log(`     来源: ${v.hops.at(-1)}`);
    console.log(`     集数链接: ${v.episodes}`);
  }
}
