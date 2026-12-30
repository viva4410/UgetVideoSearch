// 资源站采集 API：一次请求返回多线路、多集播放地址

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const SOURCES = [
  { name: '极速资源', api: 'https://www.jisuzy.com/api.php/provide/vod/' },
  { name: '红牛资源', api: 'https://www.hongniuzy2.com/api.php/provide/vod/' },
];

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\-—_:：·・.。!！?？'’"“”‘’()[\]【】]/g, '');
}

function splitQuery(name) {
  const match = String(name).trim().match(/^(.*?)\s*((?:19|20)\d{2})$/);
  if (!match || !match[1].trim()) return { title: String(name).trim(), year: '' };
  return { title: match[1].trim(), year: match[2] };
}

// 通用片名可对应第一季、第二季、最终季；真人版、剧场版等不混入电视剧结果
function matchScore(query, title) {
  const q = normalizeTitle(query);
  const t = normalizeTitle(title);
  if (!q || !t) return -1;
  if (t === q) return 0;
  if (!t.startsWith(q)) return -1;
  const suffix = t.slice(q.length);
  return /^(?:(?:第[零一二三四五六七八九十百\d]+季|\d+季?|最终季)(?:part\d+)?(?:合集)?(?:完结篇(?:前篇|后篇))?)$/.test(
    suffix
  )
    ? 1
    : -1;
}

// 已验证的两家资源站都用 /play/短码 包装 /play/短码/index.m3u8
function toDirectUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (/\/play\/[\w-]+\/?$/i.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/?$/, '/index.m3u8');
    }
    return u.href;
  } catch {
    return null;
  }
}

function parsePlaySources(vod) {
  const names = String(vod.vod_play_from || '').split('$$$');
  const groups = String(vod.vod_play_url || '').split('$$$');
  return names
    .map((from, index) => {
      const episodes = String(groups[index] || '')
        .split('#')
        .map((entry) => {
          const separator = entry.indexOf('$');
          if (separator < 1) return null;
          const label = entry.slice(0, separator).trim();
          const url = toDirectUrl(entry.slice(separator + 1).trim());
          return label && url ? { label, url } : null;
        })
        .filter(Boolean);
      return { from: from.trim() || `线路${index + 1}`, episodes };
    })
    .filter((line) => line.episodes.length)
    .sort((a, b) => Number(/m3u8/i.test(b.from)) - Number(/m3u8/i.test(a.from)));
}

async function fetchSource(site, title) {
  const url = new URL(site.api);
  url.searchParams.set('ac', 'detail');
  url.searchParams.set('wd', title);
  let lastError;
  // 资源站偶发连接重置，重试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.list)) throw new Error('返回格式异常');
      return data.list;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastError;
}

export async function fetchResourceItems(name, log = () => {}) {
  const { title, year } = splitQuery(name);
  const responses = await Promise.all(
    SOURCES.map(async (site) => {
      try {
        return { site, list: await fetchSource(site, title) };
      } catch (error) {
        return { site, list: [], error };
      }
    })
  );

  const matches = [];
  for (const { site, list, error } of responses) {
    if (error) {
      log(`${site.name} 请求失败: ${error.message.slice(0, 50)}`);
      continue;
    }
    let count = 0;
    for (const vod of list) {
      const score = matchScore(title, vod.vod_name);
      if (score < 0 || (year && String(vod.vod_year || '') !== year)) continue;
      const playSources = parsePlaySources(vod);
      if (!playSources.length) continue;
      matches.push({
        score,
        item: {
          source: site.name,
          host: new URL(site.api).host,
          title: String(vod.vod_name || title),
          year: String(vod.vod_year || ''),
          type: String(vod.type_name || ''),
          remarks: String(vod.vod_remarks || ''),
          playSources,
        },
      });
      count++;
    }
    log(`${site.name} 命中 ${count} 个匹配条目`);
  }

  return matches
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.item.source.localeCompare(b.item.source, 'zh-CN') ||
        Number(a.item.year || 0) - Number(b.item.year || 0) ||
        a.item.title.localeCompare(b.item.title, 'zh-CN', { numeric: true })
    )
    .slice(0, 12)
    .map(({ item }) => item);
}
