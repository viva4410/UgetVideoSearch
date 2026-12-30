// Playwright 可行性验证：能否救回纯 HTTP 拿不到的站
import { chromium } from 'playwright-core';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const targets = [
  { name: 'mikufun（有iframe）', url: 'https://mikufun.tv/anime/16498' },
  { name: 'sorani（有player配置但提取失败）', url: 'https://www.sorani.net/anime/mal/113' },
  { name: 'hanpian1（encrypt=2）', url: 'https://www.hanpian1.com/play/894-1-1.html' },
  {
    name: '风车动漫·站内搜索（验证码）',
    url: 'https://www.xfengchedm.com/vodsearch/-------------.html?wd=' + encodeURIComponent('进击的巨人'),
  },
];

const browser = await chromium.launch({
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

for (const t of targets) {
  const page = await ctx.newPage();
  const streams = new Set();
  page.on('response', (r) => {
    const u = r.url();
    if (/\.(m3u8|mp4)(\?|#|$)/i.test(u) && r.status() < 400) streams.add(u);
  });

  const t0 = Date.now();
  let title = '';
  let html = '';
  let err = '';
  try {
    await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForTimeout(4000);
    // 尝试点播放按钮触发拉流
    try {
      await page.click('video, .play-btn, [class*="play-btn"], [class*="play"]', { timeout: 1500 });
    } catch {}
    await page.waitForTimeout(5000);
    title = await page.title();
    html = await page.content();
  } catch (e) {
    err = e.message.slice(0, 90);
  }

  const frameStreams = new Set();
  for (const f of page.frames()) {
    try {
      const h = await f.content();
      for (const m of h.matchAll(/https?:\/\/[^"'\s<>]+\.(?:m3u8|mp4)/g)) frameStreams.add(m[0]);
    } catch {}
  }

  const playerCfg = (html.match(/player_[a-zA-Z0-9_]+\s*=/g) || []).length;
  const htmlStreams = new Set([...html.matchAll(/https?:\/\/[^"'\s<>]+\.(?:m3u8|mp4)/g)].map((m) => m[0]));
  const resultLinks = new Set(
    [...html.matchAll(/href="([^"]*(?:\/p\/\d+|\/nf-play\/|vodplay|\/play\/)[^"]*)"/g)].map((m) => m[1])
  ).size;

  console.log(`\n== ${t.name}`);
  if (err) console.log(`   错误: ${err}`);
  console.log(`   标题: ${title.slice(0, 60) || '(无)'}`);
  console.log(
    `   网络捕获流 ${streams.size} | iframe内直链 ${frameStreams.size} | HTML内直链 ${htmlStreams.size} | player配置 ${playerCfg} | 结果链接 ${resultLinks}`
  );
  console.log(`   耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const s of [...streams].slice(0, 3)) console.log(`   ▶ ${s.slice(0, 110)}`);
  await page.close();
}

await browser.close();
