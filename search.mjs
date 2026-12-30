// 检索核心：资源站采集 API 与浏览器搜索两条途径，由入口开关显式选择
// 说明：只做检索与可用性验证，不下载文件、不做资源库

import { fetchResourceItems } from './sources.mjs';
import { inspectHls } from './quality.mjs';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const PLAY_PATH = /(\/p\/\d+-\d+-\d+|\/nf-play\/|vodplay|\/play\/|\/watch\/|\/episode\/|\/v\/\d+)/i;
// 百科、正版付费平台、资讯站：拿不到免费直链，白烧请求
const BLOCKED =
  /(baike\.baidu|baidu\.com|wikipedia|zhihu|douban|bilibili|acfun|weibo|iqiyi\.com|v\.qq\.com|youku|mgtv|primevideo|netflix|disneyplus|youtube|sohu\.com|360kan|hao\.360|360\.com|thepaper|newsdetail|ifeng|sina\.com\.cn|xinhuanet|people\.com)/i;
// 影视站特征
const VIDEO_HINT = /(vod|play|detail|anime|drama|tv|movie|dm|ys|kan|video|watch|film|episode)/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { timeout = 20000, referer } = {}) {
  const headers = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  if (referer) headers.Referer = referer;
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  return { status: res.status, finalUrl: res.url, text };
}

// Bing 的 RSS 接口返回干净链接，无需解析 HTML
async function bingRss(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&setlang=zh-CN`;
  const { status, text } = await get(url);
  const links = [...text.matchAll(/<link>([^<]+)<\/link>/g)]
    .map((m) => m[1].replace(/&amp;/g, '&').trim())
    .filter((u) => /^https?:\/\//.test(u) && !/bing\.com/.test(u));
  return { status, links };
}

// 360 的跳转页不是 302，而是 JS location.replace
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
      const r = await fetch(j, { headers: { 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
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

// Google 网页结果已改为 JS 渲染：纯 HTTP 只会拿到 enablejs 重试页。
// 用系统 Chrome 打开结果页，再通过浏览器上下文解析 /goto?url= 加密跳转。
async function googleSearch(queries, log) {
  const links = [];
  let browser = null;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--ignore-certificate-errors', '--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      userAgent: UA,
      ignoreHTTPSErrors: true,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });

    for (const query of queries) {
      const page = await context.newPage();
      try {
        await page.goto(
          `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=zh-CN&num=10`,
          { waitUntil: 'domcontentloaded', timeout: 30000 }
        );
        await page.waitForTimeout(3500);
        const blocked = await page.evaluate(() =>
          /unusual traffic|captcha|before you continue|consent/i.test(document.body?.innerText || '')
        );
        if (blocked) {
          log('Google 要求验证或同意条款，已跳过该查询');
          continue;
        }

        const items = await page.evaluate(() => {
          const seen = new Set();
          const out = [];
          for (const a of document.querySelectorAll('a[href]')) {
            const href = a.getAttribute('href') || '';
            const isResult = a.querySelector('h3') || href.startsWith('/goto?url=');
            if (!isResult || seen.has(href)) continue;
            seen.add(href);
            out.push({
              href,
              cite: a.closest('div')?.querySelector('cite')?.innerText || '',
            });
            if (out.length >= 10) break;
          }
          return out;
        });

        for (const item of items) {
          let real = '';
          try {
            if (/^https?:\/\//i.test(item.href)) {
              real = item.href;
            } else {
              const response = await context.request.get(new URL(item.href, page.url()).href, {
                maxRedirects: 5,
                timeout: 10000,
              });
              real = response.url();
            }
          } catch {}
          if (!/^https?:\/\//i.test(real)) real = citeToUrl(item.cite);
          if (real) links.push(real);
        }
      } catch (e) {
        log(`Google 浏览器查询失败: ${e.message.slice(0, 60)}`);
      } finally {
        await page.close().catch(() => {});
      }
      await sleep(500);
    }
  } catch (e) {
    log(`Google 浏览器不可用: ${e.message.slice(0, 60)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return [...new Set(links)];
}

// Google 跳转解析失败时，用结果下方的 cite 文本兜底拼出站点路径
function citeToUrl(cite) {
  const first = String(cite || '')
    .split('\n')
    .map((s) => s.trim())
    .find(Boolean);
  if (!first) return '';
  const hostPath = first.split('·')[0].split('›').join('/').trim();
  if (!hostPath) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(hostPath) ? hostPath : `https://${hostPath}`);
    return u.origin + u.pathname;
  } catch {
    return '';
  }
}

function looksVideo(url) {
  try {
    const u = new URL(url);
    return VIDEO_HINT.test(u.host) || VIDEO_HINT.test(u.pathname);
  } catch {
    return false;
  }
}

// 苹果CMS / 常见 CMS 的播放配置 + 全页兜底扫描
function pickUrls(html) {
  const out = new Set();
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
  for (const m of html.matchAll(/https?:(?:\\?\/){2}[^"'\s<>()]+?\.(?:m3u8|mp4)/g)) out.add(m[0]);
  return [...out].map((u) => u.replace(/\\\//g, '/')).filter((u) => /\.(m3u8|mp4)/i.test(u));
}

function pickPlayLinks(html, base) {
  const links = new Set();
  for (const m of html.matchAll(/href="([^"]+)"/g)) {
    if (!PLAY_PATH.test(m[1])) continue;
    try {
      links.add(new URL(m[1], base).href);
    } catch {}
  }
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
    try {
      const u = new URL(m[1], base).href;
      if (!/about:blank|javascript:/i.test(u)) links.add(u);
    } catch {}
  }
  return [...links].slice(0, 3);
}

// 播放器常把真实流塞在包装页的 url 参数里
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

function parseM3u8(text, baseUrl) {
  const segs = (text.match(/#EXTINF:/g) || []).length;
  const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)/g)].map((m) => m[1]);
  const encrypted = /#EXT-X-KEY/.test(text);
  const dur = [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + parseFloat(m[1]), 0);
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

// 验证直链是否真的能拉流
async function verifyStream(url, referer) {
  try {
    // 直链是 mp4：只看响应头，不下载内容
    if (/\.mp4(\?|#|$)/i.test(url)) {
      const headers = { 'User-Agent': UA, Range: 'bytes=0-0' };
      if (referer) headers.Referer = referer;
      const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      const type = r.headers.get('content-type') || '';
      const size = Number(r.headers.get('content-range')?.split('/').pop() || r.headers.get('content-length') || 0);
      try {
        await r.body?.cancel();
      } catch {}
      return { ok: r.status < 400 && /video|octet-stream/i.test(type), status: r.status, minutes: 0, segs: 0, mp4Size: size };
    }

    const { status, text } = await get(url, { referer, timeout: 20000 });
    if (status !== 200) return { ok: false, status };
    let p = parseM3u8(text, url);
    let playlistText = text;
    let playlistUrl = url;
    const isMaster = p.variants > 0 && p.segs === 0;
    if (isMaster && p.variantUrl) {
      try {
        const sub = await get(p.variantUrl, { referer, timeout: 20000 });
        p = { ...parseM3u8(sub.text, p.variantUrl), variants: p.variants, isMaster: true };
        playlistText = sub.text;
        playlistUrl = p.variantUrl;
      } catch {}
    }
    return { ok: p.segs > 0, status, ...p, isMaster, playlistText, playlistUrl };
  } catch (e) {
    return { ok: false, error: e.message + (e.cause ? ` / ${e.cause.message || e.cause.code}` : '') };
  }
}

// 静态抓取：详情页 -> 播放页 -> iframe
async function harvestHttp(url) {
  const rec = { host: new URL(url).host, url, hops: [], streams: [], episodes: 0, note: '' };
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

  for (let depth = 0; depth < 2 && streams.length === 0; depth++) {
    let progressed = false;
    for (const n of pickPlayLinks(page, rec.hops.at(-1))) {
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

  if (!streams.length) rec.note = /player_/i.test(page) ? '播放地址已加密' : '页面未暴露播放地址';
  rec.streams = streams;
  return rec;
}

// 浏览器兜底：加密播放配置、iframe、动态渲染都靠网络层截流解决
async function harvestBrowser(urls, emit) {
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
    if (emit) emit('stage', { text: `浏览器兜底不可用: ${e.message.slice(0, 60)}` });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return out;
}

async function verifyResourceItems(items, log) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      const line = item.playSources[0];
      const episode = line.episodes[0];
      const v = await verifyStream(episode.url);
      let hls = null;
      if (v.ok && v.playlistText) {
        try {
          hls = await inspectHls(v.playlistUrl, v.playlistText);
        } catch {}
      }
      item.check = {
        ok: v.ok,
        from: line.from,
        label: episode.label,
        minutes: v.minutes || 0,
        segs: v.segs || 0,
        encrypted: !!v.encrypted,
        width: hls?.width || 0,
        height: hls?.height || 0,
        quality: hls?.quality || '',
        bitrateKbps: hls?.bitrateKbps || 0,
        speedKbps: hls?.speedKbps || 0,
        ratio: hls?.ratio || 0,
        ttfbMs: hls?.ttfbMs || 0,
        sampleSeconds: hls?.sampleSeconds || 0,
        slowStart: !!hls?.slowStart,
        buffer: hls?.buffer || '',
        bufferText: hls?.bufferText || '',
        error: v.ok ? '' : v.error || `HTTP ${v.status}`,
      };
      const qualityText = hls?.quality ? ` ${hls.quality}` : '';
      const bufferText = hls?.bufferText ? ` · ${hls.bufferText}(${hls.ratio}×)` : '';
      log(
        `${item.source}《${item.title}》${v.ok ? `首集可播 ${v.minutes}分钟${qualityText}${bufferText}` : '首集验证未通过'}`
      );
    }
  });
  await Promise.all(workers);
  return items;
}

// 途径一：资源站采集 API，一次请求返回全集，仅抽验首选线路首集
async function runApiSearch(name, log) {
  const started = Date.now();
  log(`资源站 API 检索 ${name}`);
  const resourceItems = await fetchResourceItems(name, log);
  if (!resourceItems.length) {
    return {
      items: [],
      stats: { titles: 0, lines: 0, episodes: 0, playable: 0, elapsed: Math.round((Date.now() - started) / 1000) },
    };
  }
  log(`资源站命中 ${resourceItems.length} 个条目，抽验首选线路首集`);
  const items = await verifyResourceItems(resourceItems, log);
  const lines = items.reduce((sum, item) => sum + item.playSources.length, 0);
  const episodes = items.reduce(
    (sum, item) => sum + item.playSources.reduce((n, line) => n + line.episodes.length, 0),
    0
  );
  return {
    items,
    stats: {
      titles: items.length,
      lines,
      episodes,
      playable: items.filter((item) => item.check.ok).length,
      elapsed: Math.round((Date.now() - started) / 1000),
    },
  };
}

// 途径二：Bing / Google / 360 发现候选，静态抓取加浏览器兜底，逐链验证
// engines 为用户显式勾选的引擎白名单：bing / google / so360
async function runWebSearch(name, genre, emit, log, engines) {
  const t0 = Date.now();
  const useBing = engines.includes('bing');
  const useGoogle = engines.includes('google');
  const use360 = engines.includes('so360');
  if (!useBing && !useGoogle && !use360) {
    log('未勾选任何搜索引擎，跳过浏览器搜索');
    return {
      items: [],
      stats: {
        candidates: 0,
        withStream: 0,
        playable: 0,
        engines: [],
        elapsed: Math.round((Date.now() - t0) / 1000),
      },
    };
  }

  // ---- 1. 发现 ----
  // 体裁词对命中率影响很大；选“全部”时退回不带体裁的通用查询
  const isAll = !genre || genre === '全部';
  const bingQueries = isAll
    ? [`${name} 在线观看`, `${name} 免费观看`, `${name} 在线看`, `${name} 全集 在线`, `${name} 高清 在线`]
    : [
        `${name} 在线观看`,
        `${name} ${genre} 在线观看`,
        `${name} ${genre} 在线看`,
        `${name} ${genre} 免费观看`,
        `${name} 全集 在线`,
      ];
  const so360Queries = isAll
    ? [`${name} 在线观看`, `${name} 免费观看`]
    : [`${name} ${genre} 在线观看`, `${name} 在线观看`];
  // Google 需要浏览器渲染，查询数量控制在 2 组以缩短等待
  const googleQueries = bingQueries.slice(0, 2);
  const discovered = [];
  log(
    `搜索 ${name}（${isAll ? '全部体裁' : genre}），引擎：` +
      [useBing ? 'Bing' : '', useGoogle ? 'Google' : '', use360 ? '360' : ''].filter(Boolean).join(' / ')
  );

  if (useBing) {
    for (const q of bingQueries) {
      try {
        const { links } = await bingRss(q);
        discovered.push(...links);
        log(`Bing 命中 ${links.length} 条`);
      } catch (e) {
        log(`Bing 失败: ${e.message.slice(0, 40)}`);
      }
      await sleep(300);
    }
  }
  if (useGoogle) {
    const links = await googleSearch(googleQueries, log);
    discovered.push(...links);
    log(`Google 命中 ${links.length} 条`);
  }
  if (use360) {
    for (const q of so360Queries) {
      try {
        const { links } = await so360(q);
        discovered.push(...links);
        log(`360 命中 ${links.length} 条`);
      } catch (e) {
        log(`360 失败: ${e.message.slice(0, 40)}`);
      }
      await sleep(300);
    }
  }

  const uniq = [...new Set(discovered.map((u) => u.split('#')[0]))]
    .filter((u) => !/\.(jpg|png|css|js)$/i.test(u))
    .filter((u) => {
      try {
        return !BLOCKED.test(new URL(u).host);
      } catch {
        return false;
      }
    })
    .filter(looksVideo)
    .slice(0, 25);

  log(`候选站点 ${uniq.length} 个`);
  if (!uniq.length) {
    return {
      items: [],
      stats: {
        candidates: 0,
        withStream: 0,
        playable: 0,
        engines,
        elapsed: Math.round((Date.now() - t0) / 1000),
      },
    };
  }

  // ---- 2. 静态抓取 ----
  const results = [];
  let cursor = 0;
  const workers = Array.from({ length: 3 }, async () => {
    while (cursor < uniq.length) {
      const url = uniq[cursor++];
      const r = await harvestHttp(url);
      results.push(r);
      log(`${r.host} ${r.streams.length ? `直链 ${r.streams.length}` : r.note}`);
    }
  });
  await Promise.all(workers);

  // ---- 3. 浏览器兜底 ----
  const needBrowser = results.filter((r) => !r.streams.length).slice(0, 3);
  if (needBrowser.length) {
    log(`浏览器兜底 ${needBrowser.length} 个页面（较慢）`);
    const bres = await harvestBrowser(needBrowser.map((r) => r.url), emit);
    for (const b of bres) {
      const rec = results.find((r) => r.url === b.url);
      if (!rec) continue;
      if (b.streams.length) {
        rec.streams = b.streams;
        rec.note = '';
        log(`${rec.host} 浏览器捕获 ${b.streams.length} 条`);
      } else {
        log(`${rec.host} 站点拒绝自动化访问`);
      }
    }
  }

  // ---- 4. 验证 ----
  const items = [];
  for (const r of results) {
    if (!r.streams.length) continue;
    const stream = pickBest(r.streams);
    const v = await verifyStream(stream, r.hops.at(-1));
    items.push({
      host: r.host,
      stream,
      page: r.hops.at(-1),
      episodes: r.episodes,
      ok: v.ok,
      minutes: v.minutes || 0,
      segs: v.segs || 0,
      encrypted: !!v.encrypted,
      variants: v.variants || 0,
      error: v.ok ? '' : v.error || `HTTP ${v.status}`,
    });
    log(`${r.host} ${v.ok ? `可播 ${v.minutes}分钟` : '直链无效'}`);
  }

  items.sort((a, b) => Number(b.ok) - Number(a.ok) || b.minutes - a.minutes);
  return {
    items,
    stats: {
      candidates: results.length,
      withStream: items.length,
      playable: items.filter((i) => i.ok).length,
      engines,
      elapsed: Math.round((Date.now() - t0) / 1000),
    },
  };
}

// 入口：按用户勾选的途径执行，不做隐式回退；两个都勾选时两条途径都跑
export async function search(name, genre, emit = () => {}, options = {}) {
  const t0 = Date.now();
  const log = (text) => emit('stage', { text });
  const useApi = options.api !== false;
  const useWeb = options.web === true;
  // 引擎白名单：缺省（旧链接）时三个引擎都用
  const engines = Array.isArray(options.engines)
    ? options.engines.filter((e) => e === 'bing' || e === 'google' || e === 'so360')
    : ['bing', 'google', 'so360'];

  if (!useApi && !useWeb) {
    emit('error', { message: '请至少选择一种搜索途径' });
    return;
  }

  const apiData = useApi ? await runApiSearch(name, log) : null;
  const webData = useWeb ? await runWebSearch(name, genre, emit, log, engines) : null;

  const items = [
    ...(apiData ? apiData.items.map((it) => ({ ...it, kind: 'api' })) : []),
    ...(webData ? webData.items.map((it) => ({ ...it, kind: 'web' })) : []),
  ];
  const stats = { elapsed: Math.round((Date.now() - t0) / 1000) };
  if (apiData) stats.api = apiData.stats;
  if (webData) stats.web = webData.stats;

  emit('done', {
    mode: useApi && useWeb ? 'mixed' : useApi ? 'api' : 'web',
    items,
    stats,
  });
}
