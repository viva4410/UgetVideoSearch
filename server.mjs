import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { exec } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { search } from './search.mjs';

// 本地双击运行时监听回环地址；部署到云上时由平台注入 PORT，需监听全部网卡
const PORT = Number(process.env.PORT) || 7717;
const HOST = process.env.PORT ? '0.0.0.0' : '127.0.0.1';
const root = path.dirname(fileURLToPath(import.meta.url));

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');

  if (u.pathname === '/favicon.ico') {
    try {
      const buf = await readFile(path.join(root, 'public', 'favicon.ico'));
      res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'max-age=86400' });
      return res.end(buf);
    } catch {
      res.writeHead(404);
      return res.end();
    }
  }

  if (u.pathname === '/' || u.pathname === '/index.html') {
    try {
      const html = await readFile(path.join(root, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('界面文件缺失：public/index.html');
    }
  }

  if (u.pathname === '/api/search') {
    const name = (u.searchParams.get('name') || '').trim();
    const genre = u.searchParams.get('type') || '全部';
    if (!name) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: '缺少片名' }));
    }

    // 搜索途径由前端复选框显式指定；旧链接缺省参数时默认只走资源站 API
    const hasApiParam = u.searchParams.has('api');
    const hasWebParam = u.searchParams.has('web');
    const ALL_ENGINES = ['bing', 'google', 'so360'];
    const enginesParam = u.searchParams.get('engines');
    // 引擎列表走白名单；缺省（旧链接）时 Bing、Google、360 都启用
    const engines = enginesParam === null
      ? ALL_ENGINES
      : [...new Set(enginesParam.split(',').map((s) => s.trim()).filter((e) => ALL_ENGINES.includes(e)))];
    const options = {
      api: hasApiParam ? u.searchParams.get('api') !== '0' : true,
      web: hasWebParam ? u.searchParams.get('web') === '1' : false,
      engines,
    };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write(': connected\n\n');

    try {
      await search(name, genre, send, options);
    } catch (e) {
      send('error', { message: e.message });
    }
    return res.end();
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`\n  端口 ${PORT} 已被占用，可能已有一个窗口在运行。`);
    console.log(`  直接打开 http://127.0.0.1:${PORT} 即可，或关闭之前那个窗口后重试。\n`);
    setTimeout(() => process.exit(0), 6000);
    return;
  }
  console.error(e.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`\n  影视资源检索已启动: ${url}`);
  console.log('  关闭此窗口即停止服务\n');
  // 仅在 Windows 本地运行时自动打开浏览器，云端没有桌面环境
  if (process.platform === 'win32' && !process.env.NO_OPEN) exec(`start "" ${url}`);
});
