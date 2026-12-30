// 清晰度 + 缓冲风险探测：
// 资源站清单是单码率 AES-128 加密 TS，m3u8 不提供分辨率，也没有多码率档位。
// 做法：顺序下载前若干个完整分片——首片解密后解析 H.264 SPS 得真实分辨率；
// 同时用「分片总时长 / 下载总耗时」（下载速率÷视频码率）量化缓冲风险。
// 纯 Node 实现，不需要 ffmpeg / ffprobe。

import crypto from 'node:crypto';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const SAMPLE_SEGMENTS = 2;

async function getBuffer(url, referer, timeoutMs = 25000) {
  const headers = { 'User-Agent': UA };
  if (referer) headers.Referer = referer;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// 带计时的分片下载：ttfb = 响应头到达，total = 正文读完
async function downloadSegment(url, referer) {
  const t0 = Date.now();
  const headers = { 'User-Agent': UA };
  if (referer) headers.Referer = referer;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ttfb = Date.now() - t0;
  const buf = Buffer.from(await res.arrayBuffer());
  return { buf, ttfb, total: Date.now() - t0, bytes: buf.length };
}

function parsePlaylist(text) {
  const key = text.match(
    /#EXT-X-KEY:METHOD=([^,]+)(?:,URI="([^"]+)")?(?:,IV=(0x[0-9a-fA-F]+))?/
  );
  const lines = text.split(/\r?\n/);
  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/#EXTINF:([\d.]+)/);
    if (!m) continue;
    const url = (lines[i + 1] || '').trim();
    if (/^https?:/.test(url)) segments.push({ duration: parseFloat(m[1]), url });
  }
  const seq = text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
  return {
    method: key?.[1] || 'NONE',
    keyUri: key?.[2] || '',
    ivHex: key?.[3] || '',
    seq: seq ? Number(seq[1]) : 0,
    segments,
  };
}

// ---------- TS 解复用 ----------
function findPmtPid(ts) {
  for (let off = 0; off + 188 <= ts.length; off += 188) {
    if (ts[off] !== 0x47) continue;
    const pid = ((ts[off + 1] & 0x1f) << 8) | ts[off + 2];
    if (pid !== 0 || !(ts[off + 1] & 0x40)) continue;
    const afc = (ts[off + 3] >> 4) & 3;
    let p = off + 4;
    if (afc === 2 || afc === 3) p += 1 + ts[p];
    p += 1; // pointer_field
    if (ts[p] !== 0x00) continue; // PAT table_id
    const sectionLen = ((ts[p + 1] & 0x0f) << 8) | ts[p + 2];
    const loopEnd = p + 3 + sectionLen - 4;
    for (let q = p + 8; q + 4 <= loopEnd; q += 4) {
      if (((ts[q] << 8) | ts[q + 1]) === 0) continue;
      return ((ts[q + 2] & 0x1f) << 8) | ts[q + 3];
    }
  }
  return null;
}

function findVideoPid(ts, pmtPid) {
  for (let off = 0; off + 188 <= ts.length; off += 188) {
    if (ts[off] !== 0x47) continue;
    const pid = ((ts[off + 1] & 0x1f) << 8) | ts[off + 2];
    if (pid !== pmtPid || !(ts[off + 1] & 0x40)) continue;
    const afc = (ts[off + 3] >> 4) & 3;
    let p = off + 4;
    if (afc === 2 || afc === 3) p += 1 + ts[p];
    p += 1; // pointer_field
    if (ts[p] !== 0x02) continue; // PMT table_id
    const sectionLen = ((ts[p + 1] & 0x0f) << 8) | ts[p + 2];
    const programInfoLen = ((ts[p + 10] & 0x0f) << 8) | ts[p + 11];
    let q = p + 12 + programInfoLen;
    const end = p + 3 + sectionLen - 4;
    while (q + 5 <= end) {
      const streamType = ts[q];
      const ep = ((ts[q + 1] & 0x1f) << 8) | ts[q + 2];
      const esLen = ((ts[q + 3] & 0x0f) << 8) | ts[q + 4];
      if (streamType === 0x1b) return { pid: ep, codec: 'h264' };
      if (streamType === 0x24) return { pid: ep, codec: 'h265' };
      q += 5 + esLen;
    }
  }
  return null;
}

function extractPidPayload(ts, targetPid) {
  const chunks = [];
  for (let off = 0; off + 188 <= ts.length; off += 188) {
    if (ts[off] !== 0x47) continue;
    const pid = ((ts[off + 1] & 0x1f) << 8) | ts[off + 2];
    if (pid !== targetPid) continue;
    const afc = (ts[off + 3] >> 4) & 3;
    if (afc === 0) continue;
    let p = off + 4;
    if (afc === 2 || afc === 3) p += 1 + ts[p];
    if (off + 188 - p > 0) chunks.push(ts.subarray(p, off + 188));
  }
  return Buffer.concat(chunks);
}

function findNals(buf) {
  const nals = [];
  let i = 0;
  while (i < buf.length - 4) {
    let startCode = 0;
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) startCode = 4;
    else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) startCode = 3;
    if (!startCode) { i++; continue; }
    const start = i + startCode;
    let end = buf.length;
    for (let j = start; j < buf.length - 3; j++) {
      if (
        buf[j] === 0 &&
        buf[j + 1] === 0 &&
        (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))
      ) {
        end = j;
        break;
      }
    }
    nals.push(buf.subarray(start, end));
    i = end;
  }
  return nals;
}

// ---------- H.264 SPS 解析 ----------
class BitReader {
  constructor(buf) { this.buf = buf; this.pos = 0; }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v << 1) | ((this.buf[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
  ue() {
    let zeros = 0;
    while (this.pos < this.buf.length * 8 && this.u(1) === 0) zeros++;
    return zeros === 0 ? 0 : (1 << zeros) - 1 + this.u(zeros);
  }
  se() {
    const v = this.ue();
    return v & 1 ? (v + 1) / 2 : -(v / 2);
  }
}

function removeEmulationPrevention(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 3) {
      i += 2;
      continue;
    }
    out.push(buf[i]);
  }
  return Buffer.from(out);
}

function parseH264Sps(nal) {
  const rbsp = removeEmulationPrevention(nal.subarray(1));
  const b = new BitReader(rbsp);
  const profile = b.u(8);
  b.u(8); // constraint flags
  b.u(8); // level_idc
  b.ue(); // sps_id
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138].includes(profile)) {
    const chromaFormat = b.ue();
    if (chromaFormat === 3) b.u(1); // separate_colour_plane_flag
    b.ue(); // bit_depth_luma_minus8
    b.ue(); // bit_depth_chroma_minus8
    b.u(1); // qpprime_y_zero_transform_bypass_flag
    if (b.u(1)) {
      // seq_scaling_matrix_present_flag：跳过缩放表
      for (let i = 0; i < 8; i++) {
        const size = i < 6 ? 16 : 64;
        let lastScale = 8;
        let nextScale = 8;
        for (let j = 0; j < size; j++) {
          if (nextScale !== 0) {
            if (b.u(1) === 0) {
              nextScale = 0;
            } else {
              nextScale = (lastScale + b.se() + 256) % 256;
            }
          }
          lastScale = nextScale === 0 ? lastScale : nextScale;
        }
      }
    }
  }
  b.ue(); // log2_max_frame_num_minus4
  const pocType = b.ue();
  if (pocType === 0) b.ue();
  else if (pocType === 1) {
    b.u(1);
    b.se();
    b.se();
    const count = b.ue();
    for (let i = 0; i < count; i++) b.se();
  }
  b.ue(); // max_num_ref_frames
  b.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthInMbs = b.ue() + 1;
  const heightInMapUnits = b.ue() + 1;
  const frameMbsOnly = b.u(1);
  if (!frameMbsOnly) b.u(1); // mb_adaptive_frame_field_flag
  b.u(1); // direct_8x8_inference_flag
  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  if (b.u(1)) {
    left = b.ue();
    right = b.ue();
    top = b.ue();
    bottom = b.ue();
  }
  let width = widthInMbs * 16;
  let height = heightInMapUnits * 16 * (2 - frameMbsOnly);
  width -= 2 * (left + right);
  height -= 2 * (top + bottom) * (2 - frameMbsOnly);
  return { width, height, profile };
}

export function qualityLabel(height) {
  if (!height) return '';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '2K';
  if (height >= 1080) return '1080P';
  if (height >= 720) return '720P';
  if (height >= 576) return '576P';
  if (height >= 480) return '480P';
  return `${height}P`;
}

function decryptAes128(ts, keyBuffer, parsed) {
  let iv;
  if (parsed.ivHex) {
    iv = Buffer.from(parsed.ivHex.replace('0x', ''), 'hex');
  } else {
    iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(parsed.seq), 8);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuffer, iv);
  return Buffer.concat([decipher.update(ts), decipher.final()]);
}

function resolutionFromTs(ts) {
  const pmtPid = findPmtPid(ts);
  if (pmtPid == null) return null;
  const video = findVideoPid(ts, pmtPid);
  if (!video) return null;
  const pes = extractPidPayload(ts, video.pid);
  const sps = findNals(pes).find((nal) => (nal[0] & 0x1f) === 7);
  if (!sps) return null;
  const { width, height, profile } = parseH264Sps(sps);
  return { width, height, quality: qualityLabel(height), codec: video.codec, profile };
}

// 缓冲风险分级：ratio = 采样分片总时长 / 下载总耗时（即下载速率/视频码率）
export function bufferLevel(ratio) {
  if (ratio >= 1.5) return { level: 'smooth', text: '流畅' };
  if (ratio >= 1.15) return { level: 'good', text: '较流畅' };
  if (ratio >= 0.9) return { level: 'risk', text: '可能缓冲' };
  return { level: 'slow', text: '卡顿风险' };
}

/**
 * 综合探测 HLS 首集：真实分辨率 + 下载速率/码率/缓冲风险。
 * @param {string} playlistUrl m3u8 地址
 * @param {string} [playlistText] 已抓取的清单文本，传入可少一次请求
 */
export async function inspectHls(playlistUrl, playlistText) {
  const referer = playlistUrl.replace(/index\.m3u8.*$/, '');
  const text =
    playlistText ?? (await getBuffer(playlistUrl, referer)).buf.toString();
  const parsed = parsePlaylist(text);
  if (!parsed.segments.length) throw new Error('清单中没有分片');

  // 顺序下载前 N 片：贴近播放器行为，且第 2 片起连接已复用
  const samples = parsed.segments.slice(0, SAMPLE_SEGMENTS);
  const downloaded = [];
  for (const seg of samples) {
    const url = new URL(seg.url, playlistUrl).href;
    try {
      downloaded.push({ ...(await downloadSegment(url, referer)), duration: seg.duration });
    } catch {
      // 已拿到至少一片即可继续；第二片失败不影响首片结论
      if (!downloaded.length) throw new Error('分片下载失败');
      break;
    }
  }

  // 首片解密解析分辨率（失败不影响测速结论）
  let resolution = null;
  try {
    let ts = downloaded[0].buf;
    if (parsed.method === 'AES-128') {
      const keyBuffer = await getBuffer(new URL(parsed.keyUri, playlistUrl).href, referer);
      ts = decryptAes128(ts, keyBuffer, parsed);
    }
    resolution = resolutionFromTs(ts);
  } catch {}

  const totalBytes = downloaded.reduce((s, x) => s + x.bytes, 0);
  const totalDuration = downloaded.reduce((s, x) => s + x.duration, 0);
  const totalMs = downloaded.reduce((s, x) => s + x.total, 0);
  const bitrateKbps = (totalBytes * 8) / 1000 / totalDuration;
  const speedKbps = (totalBytes * 8) / 1000 / (totalMs / 1000);
  const ratio = totalDuration / (totalMs / 1000);
  const verdict = bufferLevel(ratio);

  return {
    width: resolution?.width || 0,
    height: resolution?.height || 0,
    quality: resolution?.quality || '',
    codec: resolution?.codec || '',
    bitrateKbps: Math.round(bitrateKbps),
    speedKbps: Math.round(speedKbps),
    ratio: Number(ratio.toFixed(2)),
    ttfbMs: downloaded[0].ttfb,
    sampleCount: downloaded.length,
    sampleSeconds: Math.round(totalDuration),
    downloadMs: totalMs,
    slowStart: downloaded[0].ttfb >= 2500,
    buffer: verdict.level,
    bufferText: verdict.text,
  };
}
