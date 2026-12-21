/**
 * serve.js —— 本地静态服务（零依赖）
 * 用途：让战术板通过 http://127.0.0.1:8123 打开。
 *
 * 缓存策略：
 *   1) 所有响应都带 Cache-Control: no-store，浏览器不缓存静态资源；
 *   2) 页面只在本地服务在线期间把当前画布暂存在浏览器缓存里（刷新不丢）；
 *   3) 关闭服务时，本服务通过 SSE 通知所有已打开的页面立即清除浏览器缓存；
 *      下次启动会生成新的会话实例 ID，页面发现实例变化也会清掉上一次的残留缓存；
 *   4) 不再提供导出 / 导入 / 保存功能，本服务不会写入任何文件。
 *
 * 用法：  node serve.js      （或直接双击 serve.cmd）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.PORT) || 8123;
/** 每次启动生成新的会话实例 ID：页面据此判断是否还是同一次服务会话 */
const INSTANCE_ID = crypto.randomBytes(8).toString('hex');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

/** 已连接的页面事件流（用于关闭服务时通知页面清除缓存） */
const sseClients = new Set();
let keepAliveTimer = null;
let activeServer = null;
let shuttingDown = false;

function safeJoin(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0]); }
  catch (e) { return null; }
  const target = path.normalize(path.join(root, decoded));
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
  res.end(body);
}

/** SSE：页面连上后保持连接，关闭服务时收到 shutdown 事件 */
function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');
  res.write('event: ready\ndata: ' + JSON.stringify({ instance: INSTANCE_ID }) + '\n\n');
  sseClients.add(res);
  req.on('close', () => { sseClients.delete(res); });
}

function createServer() {
  return http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];

    // 保存 / 导出接口已删除：服务只提供只读静态文件和会话事件
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: '只读服务：保存/导出接口已移除' });
      return;
    }

    if (urlPath === '/__session') {
      sendJson(res, 200, { instance: INSTANCE_ID });
      return;
    }

    if (urlPath === '/__events') {
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end();
        return;
      }
      handleEvents(req, res);
      return;
    }

    let file = safeJoin(ROOT, req.url === '/' ? '/index.html' : req.url);
    if (!file) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('禁止访问');
      return;
    }

    fs.stat(file, (err, stat) => {
      if (!err && stat.isDirectory()) file = path.join(file, 'index.html');
      fs.readFile(file, (err2, buf) => {
        if (err2) {
          res.writeHead(404, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end('未找到：' + req.url);
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Content-Length': buf.length,
          // 不缓存任何静态资源，避免关闭服务后浏览器还留着旧页面 / 旧脚本
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        });
        res.end(req.method === 'HEAD' ? undefined : buf);
      });
    });
  });
}

/** 关闭服务：先通知所有已打开的页面清除浏览器缓存，再退出 */
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
  console.log('');
  console.log('  正在关闭本地服务，通知页面清除缓存 …');
  for (const res of sseClients) {
    try {
      res.write('event: shutdown\ndata: ' + JSON.stringify({ reason: signal || 'server-close' }) + '\n\n');
      res.end();
    } catch (e) { /* 客户端已断开 */ }
  }
  sseClients.clear();
  if (activeServer) {
    activeServer.close(() => { process.exit(0); });
    // SSE 长连接可能让 server.close 等待较久，留出刷新事件的时间后兜底退出
    setTimeout(() => { process.exit(0); }, 300);
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));

function listen(port, attemptsLeft) {
  const server = createServer();
  activeServer = server;
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.log('端口 ' + port + ' 已被占用，改用 ' + (port + 1) + ' …');
      listen(port + 1, attemptsLeft - 1);
    } else {
      console.error('启动失败：' + err.message);
      process.exit(1);
    }
  });
  server.listen(port, HOST, () => {
    console.log('');
    console.log('  CS2 战术板 · 本地服务已启动');
    console.log('  http://' + HOST + ':' + port + '/index.html');
    console.log('');
    console.log('  当前画布只暂存在浏览器缓存中（刷新不丢），关闭服务时会自动清除。');
    console.log('  请在浏览器中打开上面的地址（页面会自动探测 ' + BASE_PORT + '–' + (BASE_PORT + 9) + ' 端口）。');
    console.log('  按 Ctrl+C 退出；关闭窗口即停止服务。');
    console.log('');

    // SSE 心跳注释，保持代理 / 浏览器连接活跃
    keepAliveTimer = setInterval(() => {
      for (const res of sseClients) {
        try { res.write(': ping\n\n'); }
        catch (e) { sseClients.delete(res); }
      }
    }, 15000);
    if (keepAliveTimer.unref) keepAliveTimer.unref();
  });
}

listen(BASE_PORT, 9);
