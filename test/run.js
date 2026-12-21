/**
 * test/run.js —— 用 Chrome DevTools Protocol 驱动本地战术板做功能自测
 * 用法: node test/run.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REF = path.join(ROOT, '_ref');
fs.mkdirSync(REF, { recursive: true });
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const HARNESS_HEAD = `<meta charset="UTF-8">
<script>
window.__TEST__ = { logs: [], blobs: [] };
(function () {
  // 测试隔离：屏蔽 localStorage，保证每次运行都从空状态开始，
  // 避免上一轮遗留的自动存档污染计数基线。
  var mem = {};
  try {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
        setItem: function (k, v) { mem[k] = String(v); window.__TEST__.logs.push('setItem:' + k); },
        removeItem: function (k) { delete mem[k]; },
        clear: function () { mem = {}; },
        key: function (i) { return Object.keys(mem)[i] || null; },
        get length() { return Object.keys(mem).length; }
      }
    });
  } catch (e) { window.__TEST__.logs.push('localStorage stub failed: ' + e.message); }

  const realCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function (blob) {
    try {
      const rec = { size: blob.size, type: blob.type, head: null, valid: false };
      window.__TEST__.blobs.push(rec);
      blob.slice(0, 8).arrayBuffer().then(function (buf) {
        const b = new Uint8Array(buf);
        rec.head = Array.from(b).join(',');
        rec.valid = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
      }).catch(function () {});
    } catch (e) {}
    return realCreate(blob);
  };
  const realClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) { window.__TEST__.logs.push('download:' + this.download); return; }
    return realClick.apply(this, arguments);
  };
  window.confirm = function () { return true; };
  window.prompt = function (_m, d) { return d || '测试战术'; };
  window.addEventListener('error', function (e) {
    window.__TEST__.logs.push('ERROR: ' + (e.message || e.type));
  });
  window.addEventListener('unhandledrejection', function (e) {
    window.__TEST__.logs.push('REJECT: ' + (e.reason && e.reason.message ? e.reason.message : e.reason));
  });
})();
</script>`;

/**
 * 拼出自测页：<head> 直接复用 index.html 的 <title> / favicon / 样式表，
 * 这样关于标题与图标的断言测的是真实页面，而不是自测页自己的模板。
 */
function buildHarness(indexHtml) {
  const head = indexHtml.split('<head>')[1].split('</head>')[0];
  const body = indexHtml.split('<body>')[1].split('</body>')[0];
  return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n' + head +
         HARNESS_HEAD + '\n</head>\n<body>\n' + body + '\n</body>\n</html>';
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 启动一份独立的测试服务（优先 8231，占用则自动顺延），从启动日志读取实际端口 */
function startTestServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'serve.js')], {
      env: Object.assign({}, process.env, { PORT: String(port) }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '', err = '', done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch (e) { /* 忽略 */ }
      reject(new Error('服务启动超时: ' + out + ' ' + err));
    }, 15000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\/index\.html/);
      if (m && !done) { done = true; clearTimeout(timer); resolve({ child, port: Number(m[1]), log: () => out }); }
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('exit', (code) => {
      if (!done) { done = true; clearTimeout(timer); reject(new Error('服务提前退出 code=' + code + ' ' + err)); }
    });
  });
}

function stopTestServer(entry) {
  return new Promise((resolve) => {
    if (!entry || !entry.child) { resolve(); return; }
    const child = entry.child;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    try { child.kill(); } catch (e) { finish(); }
    setTimeout(finish, 1500);
  });
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve(data); } });
    }).on('error', reject);
  });
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async attach(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new Cdp(ws);
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        cdp.events.push(msg);
      }
    };
    return cdp;
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 60000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (r.exceptionDetails) {
      throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    }
    return r.result.value;
  }
}

(async function main() {
  // 1. 生成测试页（<head> 复用 index.html，确保标题/图标断言测的是真实页面）
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const harness = buildHarness(html);
  const harnessPath = path.join(ROOT, '_harness.html');
  fs.writeFileSync(harnessPath, harness, 'utf8');
  console.log('[1] 测试页已生成:', harnessPath);

  // 3. 启动 Chrome
  // 注意：不要写死调试端口。某些安全软件（例如卡巴斯基 avp.exe）会占用常见端口，
  // 这里用 --remote-debugging-port=0 让 Chrome 自己挑空闲端口，
  // 再从 <user-data-dir>/DevToolsActivePort 读出真实端口。
  // 每次自测使用独立的 Chrome 配置目录，避免连续运行自测时上次的配置锁尚未释放
  const profile = path.join(REF, 'prof-test-' + process.pid);
  fs.mkdirSync(profile, { recursive: true });
  const portFile = path.join(profile, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });

  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio',
    '--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    '--window-size=1600,950',
    'about:blank'
  ], { stdio: 'ignore', detached: false });

  let debugPort = 0;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try {
      const raw = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
      if (raw && Number(raw) > 0) { debugPort = Number(raw); break; }
    } catch (e) { /* 还没写出来 */ }
  }
  if (!debugPort) { chrome.kill(); throw new Error('Chrome 未写出调试端口（DevToolsActivePort 缺失）'); }
  console.log('[2] Chrome 调试端口: ' + debugPort);

  let target = null;
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const list = await getJson('http://127.0.0.1:' + debugPort + '/json/list');
      target = (Array.isArray(list) ? list : []).find(t => t.type === 'page');
      if (target && target.webSocketDebuggerUrl) break;
    } catch (e) { /* 还没起来 */ }
  }
  if (!target) { chrome.kill(); throw new Error('无法连接 Chrome 调试端口 ' + debugPort); }
  console.log('[3] 已连接 Chrome');

  const cdp = await Cdp.attach(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  await cdp.send('Page.navigate', { url: 'file:///' + harnessPath.replace(/\\/g, '/') });
  await sleep(2800);

  // 首屏检查
  const boot = await cdp.eval(`(function(){
    var s = window.__CS2_BOARD__;
    return {
      ready: !!s,
      radar: !!document.getElementById('boardRadar').src,
      defaultMap: s ? s.mapId : '',
      activeMapId: (document.querySelector('#mapGrid .map-item.active') || { dataset: {} }).dataset.mapId || '',
      radarSrcBoot: document.getElementById('boardRadar').getAttribute('src') || '',
      activeColors: Array.prototype.map.call(document.querySelectorAll('#colorGrid .color-item.active'),
        function (n) { return n.dataset.color; }).join(','),
      activeColorBg: (function () {
        const n = document.querySelector('#colorGrid .color-item.active');
        return n ? getComputedStyle(n).backgroundColor : '';
      })(),
      maps: document.querySelectorAll('#mapGrid .map-item').length,
      tools: document.querySelectorAll('#toolGrid .tool-item').length,
      colors: document.querySelectorAll('#colorGrid .color-item').length,
      team: document.querySelectorAll('#teamGrid .entity-item').length,
      teamLabels: Array.prototype.map.call(document.querySelectorAll('#teamGrid .mini-player'), function(n){ return n.textContent; }).join(','),
      util: document.querySelectorAll('#utilGrid .entity-item').length,
      utilIcons: Array.prototype.map.call(document.querySelectorAll('#utilGrid img'), function(i){ return i.naturalWidth; }),
      title: document.title,
      favicon: (function () {
        const l = document.querySelector('link[rel="icon"]');
        return l ? l.getAttribute('href') : '';
      })(),
      brandSrc: (function () {
        const i = document.querySelector('.topbar .brand-mark');
        return i && i.tagName === 'IMG' ? i.getAttribute('src') : '';
      })(),
      brandLoaded: (function () {
        const i = document.querySelector('.topbar .brand-mark');
        return i && i.tagName === 'IMG' ? i.naturalWidth : 0;
      })(),
      hasLocalTag: document.querySelector('.topbar').textContent.indexOf('本地版') >= 0,
      topbarButtons: Array.prototype.map.call(document.querySelectorAll('.topbar button'), function (b) {
        return b.id;
      }).join(','),
      removedIds: ['btnImport', 'btnSaveLocal', 'btnExportJson', 'btnExportPng', 'fileInput', 'saveBadge']
        .filter(function (id) { return !!document.getElementById(id); }).join(','),
      exportPanelGone: !document.querySelector('.save-status, .save-badge, .save-path'),
      removedHelpIds: ['btnHelp', 'btnHelpClose', 'helpModal'].filter(function (id) { return !!document.getElementById(id); }).join(','),
      helpModalGone: !document.querySelector('.modal-mask, .modal'),
      topbarRightGone: !document.querySelector('.topbar-right'),
      collapseAtLeft: (function () {
        const t = document.querySelector('.topbar');
        const b = document.getElementById('btnCollapse');
        const brand = document.querySelector('.topbar .brand');
        const logo = document.querySelector('.topbar .brand-mark');
        const center = document.querySelector('.topbar-center');
        if (!t || !b || !brand || !logo || !center) return false;
        const br = b.getBoundingClientRect(), lr = logo.getBoundingClientRect(), cr = center.getBoundingClientRect();
        return t.firstElementChild === brand && brand.firstElementChild === b &&
               br.left < lr.left && br.right <= lr.left && br.right <= cr.left;
      })(),
      sidebarTitles: Array.prototype.map.call(
        document.querySelectorAll('#sidebar > .panel > .panel-title'),
        function (n) { return n.textContent.trim(); }).join(','),
      sidebarRemovedNodes: !!document.querySelector('.map-current, #mapCurrentName, #sidebar .tip'),
      sidebarOldLabels: /道具与炸弹|战术对象|按住缩略图拖动|点击 CT/.test(document.getElementById('sidebar').textContent),
      sidebarTitleStyleMatch: (function () {
        const hs = Array.prototype.slice.call(document.querySelectorAll('#sidebar > .panel > .panel-title'));
        const keys = ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'textTransform', 'color'];
        const sig = function (h) { const cs = getComputedStyle(h); return keys.map(function (k) { return cs[k]; }).join('|'); };
        const base = hs.filter(function (h) { return h.textContent.trim() === '绘图工具'; })[0];
        return !!base && hs.every(function (h) { return sig(h) === sig(base); });
      })(),
      sidebarMetrics: (function () {
        const sb = document.getElementById('sidebar');
        const cs = getComputedStyle(sb);
        const g = document.querySelector('.map-grid');
        const items = Array.prototype.slice.call(document.querySelectorAll('#mapGrid .map-item'));
        const rows = new Set(items.map(function (n) { return Math.round(n.getBoundingClientRect().top); })).size;
        return {
          w: Math.round(sb.getBoundingClientRect().width),
          clientH: sb.clientHeight,
          scrollH: sb.scrollHeight,
          scrollbarWidth: cs.scrollbarWidth,
          overflowY: cs.overflowY,
          cols: getComputedStyle(g).gridTemplateColumns.split(' ').length,
          rows: rows
        };
      })(),
      cacheOffline: window.__CS2_DEBUG__.cache(),
      scale: s ? Math.round(s.view.scale*1000)/1000 : null,
      errors: window.__TEST__.logs
    };
  })()`);
  console.log('[3] 首屏:', JSON.stringify(boot));

  // 3. 模拟交互
  const interact = await cdp.eval(`(async function(){
    const T = window.__TEST__;
    const s = window.__CS2_BOARD__;
    const vp = document.getElementById('viewport');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const rect = vp.getBoundingClientRect();

    function pe(type, x, y, opts){
      const ev = new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1
      }, opts || {}));
      vp.dispatchEvent(ev);
    }
    function clickAt(x, y){
      hitAt('pointerdown', x, y);
      hitAt('pointerup', x, y);
    }
    /** 在坐标命中的真实元素上派发指针事件，模拟浏览器行为（保证 ev.target 正确） */
    function hitAt(type, x, y){
      const target = document.elementFromPoint(x, y) || vp;
      const ev = new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1
      });
      target.dispatchEvent(ev);
    }
    function buttonByText(sel, text){
      return Array.prototype.find.call(document.querySelectorAll(sel), n => n.textContent.trim() === text);
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const inArea = (e, a) => Math.abs(e.x - a.x) <= a.w / 2 + 0.01 && Math.abs(e.y - a.y) <= a.h / 2 + 0.01;
    const sizesDust2 = window.__CS2_DEBUG__.iconSizes();
    const boundsDust2 = window.__CS2_DEBUG__.mapBounds();

    const out = {};
    const baseDrawings = s.drawings.length;
    const baseEntities = s.entities.length;
    out.base = baseDrawings + '/' + baseEntities;

    // --- 画笔 ---
    buttonByText('#toolGrid .tool-item', '画笔').click();
    out.toolAfterPen = s.tool;
    pe('pointerdown', cx - 120, cy - 60);
    for (let i = 1; i <= 24; i++) pe('pointermove', cx - 120 + i * 8, cy - 60 + Math.sin(i / 3) * 22);
    pe('pointerup', cx - 120 + 192, cy - 60);
    out.drawingsAfterPen = s.drawings.length;

    // --- 箭头 ---
    buttonByText('#toolGrid .tool-item', '箭头').click();
    pe('pointerdown', cx - 140, cy + 90);
    pe('pointermove', cx + 60, cy + 150);
    pe('pointerup', cx + 60, cy + 150);
    out.drawingsAfterArrow = s.drawings.length;
    out.arrowIsArrow = s.drawings[s.drawings.length - 1].tool;

    // --- 矩形 ---
    buttonByText('#toolGrid .tool-item', '矩形').click();
    pe('pointerdown', cx + 90, cy - 120);
    pe('pointermove', cx + 200, cy - 40);
    pe('pointerup', cx + 200, cy - 40);
    out.drawingsAfterRect = s.drawings.length;

    // --- 文字 ---
    buttonByText('#toolGrid .tool-item', '文字').click();
    clickAt(cx - 60, cy + 200);
    out.drawingsAfterText = s.drawings.length;
    out.textContent = s.drawings[s.drawings.length - 1].text;
    out.defaultDrawColor = s.color;
    out.drawColors = s.drawings.slice(baseDrawings).map(d => d.color).join(',');

    // --- 切换颜色后应即时生效，并可再切回默认红色 ---
    document.querySelector('#colorGrid .color-item[data-color="#8AACDF"]').click();
    out.colorAfterPickBlue = s.color;
    out.activeAfterPickBlue = (document.querySelector('#colorGrid .color-item.active') || { dataset: {} }).dataset.color || '';
    document.querySelector('#colorGrid .color-item[data-color="#E04B4B"]').click();
    out.colorAfterPickRed = s.color;
    out.activeAfterPickRed = (document.querySelector('#colorGrid .color-item.active') || { dataset: {} }).dataset.color || '';

    // --- 队员：面板只有 CT / T 两个按钮；点击一次直接在出生位添加 ---
    out.paletteLabels = Array.prototype.map.call(
      document.querySelectorAll('#teamGrid .mini-player'), n => n.textContent).join(',');
    out.iconSizesDust2 = sizesDust2;
    out.mapBoundsDust2 = boundsDust2;
    const teamBtnT = document.querySelector('#teamGrid .entity-item.t');
    const teamBtnCT = document.querySelector('#teamGrid .entity-item.ct');
    const spawnTDust2 = window.__CS2_DEBUG__.spawnArea('t');
    const spawnCTDust2 = window.__CS2_DEBUG__.spawnArea('ct');
    const beforeT = s.entities.length;
    teamBtnT.click();
    out.autoAddedT = s.entities.length === beforeT + 1;
    out.pendingAfterTeamClick = s.pending ? (s.pending.type || 'pending') : null;
    out.teamBtnActiveAfterClick = teamBtnT.classList.contains('active');
    out.entitiesAfterPlayer1 = s.entities.length;
    out.lastKind = s.entities[s.entities.length - 1].kind;
    out.playerTeam = s.entities[s.entities.length - 1].team;
    out.playerIndex = s.entities[s.entities.length - 1].index;
    const firstT = s.entities[s.entities.length - 1];
    out.playerInitialSize = firstT.size;
    out.tSpawnInArea = inArea(firstT, spawnTDust2);
    out.tokenTextT = (document.querySelector(
      '.entity[data-id="' + s.entities[s.entities.length - 1].id + '"] .token') || {}).textContent;

    // --- 再点一次 CT：同样直接在 CT 出生位添加 ---
    teamBtnCT.click();
    out.entitiesAfterPlayer2 = s.entities.length;
    const firstCT = s.entities[s.entities.length - 1];
    out.ctTeam = firstCT.team;
    out.ctIndex = firstCT.index;
    out.ctSpawnInArea = inArea(firstCT, spawnCTDust2);
    out.tokenTextCT = (document.querySelector(
      '.entity[data-id="' + s.entities[s.entities.length - 1].id + '"] .token') || {}).textContent;
    // 队员标记的底色应为队伍色（CT 蓝 #8AACDF / T 黄 #E3D085），文字深色
    const ctToken = document.querySelector('.entity.player.ct .token');
    const tToken = document.querySelector('.entity.player.t .token');
    out.ctTokenBg = ctToken ? getComputedStyle(ctToken).backgroundColor : '';
    out.tTokenBg = tToken ? getComputedStyle(tToken).backgroundColor : '';
    out.ctTokenFg = ctToken ? getComputedStyle(ctToken).color : '';
    out.paletteCtBg = (function () {
      const n = document.querySelector('#teamGrid .entity-item.ct .mini-player');
      return n ? getComputedStyle(n).backgroundColor : '';
    })();

    // --- 队员上限：每队最多 5 人，达到 5 人时及之后继续点击都提示「人员已满」---
    const toastEl = document.getElementById('toast');
    // T 队已有 1 人：再连点 4 次补到 5 人（第 5 次点击时应提示人员已满）
    for (let i = 0; i < 4; i++) teamBtnT.click();
    out.tCountAtCap = window.__CS2_DEBUG__.teamCount('t');
    out.tToastAtCap = toastEl.textContent;
    const totalBeforeSixthT = s.entities.length;
    teamBtnT.click(); // 第 6 次：应被拦下
    out.tCountAfterSixth = window.__CS2_DEBUG__.teamCount('t');
    out.tSixthBlocked = s.entities.length === totalBeforeSixthT;
    out.tFullToast = toastEl.textContent;
    // CT 队已有 1 人：同样补到 5 人，再点第 6 次
    for (let i = 0; i < 4; i++) teamBtnCT.click();
    out.ctCountAtCap = window.__CS2_DEBUG__.teamCount('ct');
    out.ctToastAtCap = toastEl.textContent;
    const totalBeforeSixthCT = s.entities.length;
    teamBtnCT.click();
    out.ctCountAfterSixth = window.__CS2_DEBUG__.teamCount('ct');
    out.ctSixthBlocked = s.entities.length === totalBeforeSixthCT;
    out.ctFullToast = toastEl.textContent;
    // 10 名队员都在各自出生区内、互不重叠，编号 1..5，两队上限互不影响
    const tPlayersCap = s.entities.filter(e => e.kind === 'player' && e.team === 't');
    const ctPlayersCap = s.entities.filter(e => e.kind === 'player' && e.team === 'ct');
    out.tSpawnAllIn = tPlayersCap.length === 5 && tPlayersCap.every(e => inArea(e, spawnTDust2));
    out.ctSpawnAllIn = ctPlayersCap.length === 5 && ctPlayersCap.every(e => inArea(e, spawnCTDust2));
    out.tDistinctSlots = new Set(tPlayersCap.map(e => Math.round(e.x) + ',' + Math.round(e.y))).size;
    out.ctDistinctSlots = new Set(ctPlayersCap.map(e => Math.round(e.x) + ',' + Math.round(e.y))).size;
    out.tIndicesCap = tPlayersCap.map(e => e.index).sort().join(',');
    out.ctIndicesCap = ctPlayersCap.map(e => e.index).sort().join(',');
    out.totalPlayersCap = s.entities.filter(e => e.kind === 'player').length;
    out.teamButtonsAtCap = document.querySelectorAll('#teamGrid .entity-item').length;
    out.playerNodesCap = document.querySelectorAll('.entity.player').length;
    // 满员时右键「复制对象」也必须被拦下，不能绕过上限
    const tNodeFull = document.querySelector('.entity.player.t');
    tNodeFull.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
    out.dupMenuOpen = !document.getElementById('contextMenu').hidden;
    document.querySelector('#contextMenu button[data-act="duplicate"]').click();
    out.dupBlocked = s.entities.filter(e => e.kind === 'player' && e.team === 't').length === 5 &&
                     s.entities.filter(e => e.kind === 'player').length === 10;
    out.dupToast = toastEl.textContent;
    // 撤销这 8 次新增，恢复到上限测试前的 2 名队员，继续后面的流程
    for (let i = 0; i < 8; i++) document.getElementById('btnUndo').click();
    out.undoBackToTwo = s.entities.filter(e => e.kind === 'player').length;

    // --- 放烟雾弹 ---
    document.querySelectorAll('#utilGrid .entity-item')[0].click();
    clickAt(cx + 140, cy + 20);
    out.entitiesAfterSmoke = s.entities.length;
    out.utilKind = s.entities[s.entities.length - 1].kind;
    out.smokeInitialSize = s.entities[s.entities.length - 1].size;

    // --- 拖动烟雾弹 ---
    const smoke = s.entities[s.entities.length - 1];
    const smokeScreen = { x: cx + 140, y: cy + 20 };
    const before = { x: smoke.x, y: smoke.y };
    document.querySelectorAll('#toolGrid .tool-item')[0].click(); // 移动
    const node = document.querySelector('.entity[data-id="' + smoke.id + '"]');
    const nr = node.getBoundingClientRect();
    out.dragNode = node ? (node.className + ' ' + Math.round(nr.width) + 'x' + Math.round(nr.height)) : 'no-node';
    out.elementAtPoint = (function(){
      const el = document.elementFromPoint(nr.left + nr.width / 2, nr.top + nr.height / 2);
      return el ? (el.tagName + '.' + (el.className || '') + ' closest=' + !!el.closest('.entity')) : 'null';
    })();
    out.toolBeforeDrag = s.tool;
    out.pendingBeforeDrag = !!s.pending;
    hitAt('pointerdown', nr.left + nr.width / 2, nr.top + nr.height / 2);
    out.panDecision = window.__CS2_DEBUG__ ? window.__CS2_DEBUG__.lastPanDecision : 'n/a';
    out.dragStateAfterDown = window.__CS2_DEBUG__ ? window.__CS2_DEBUG__.dragMode() : 'n/a';
    hitAt('pointermove', nr.left + nr.width / 2 + 60, nr.top + nr.height / 2 + 30);
    hitAt('pointerup', nr.left + nr.width / 2 + 60, nr.top + nr.height / 2 + 30);
    out.dragMoved = Math.round(smoke.x - before.x) + ',' + Math.round(smoke.y - before.y);

    // --- 撤销 / 重做（用拖动前后对象坐标判定，比数量更可靠） ---
    const H = window.__CS2_DEBUG__.history;
    const smokeId = smoke.id;
    const posOf = () => {
      const e2 = s.entities.find(x => x.id === smokeId);
      return e2 ? { x: e2.x, y: e2.y } : null;
    };
    const idxBefore = H().index;
    const dragSnapshot = posOf();
    document.getElementById('btnUndo').click();
    const idxAfterUndo = H().index;
    const posAfterUndo = posOf();
    document.getElementById('btnRedo').click();
    const idxAfterRedo = H().index;
    const posAfterRedo = posOf();
    out.undoIndex = idxBefore + '→' + idxAfterUndo + '→' + idxAfterRedo;
    out.undoRevertedPos = !!posAfterUndo &&
      (Math.abs(posAfterUndo.x - dragSnapshot.x) > 1 || Math.abs(posAfterUndo.y - dragSnapshot.y) > 1);
    out.redoRestoredPos = !!posAfterRedo &&
      Math.abs(posAfterRedo.x - dragSnapshot.x) < 0.01 && Math.abs(posAfterRedo.y - dragSnapshot.y) < 0.01;
    out.undoWorked = out.undoRevertedPos && out.redoRestoredPos &&
                     idxAfterUndo === idxBefore - 1 && idxAfterRedo === idxBefore;

    // --- 橡皮擦 ---
    buttonByText('#toolGrid .tool-item', '橡皮').click();
    const drawBefore = s.drawings.length;
    const firstStroke = smokeScreen; // 用已有笔迹坐标附近的命中测试
    if (s.drawings.length) {
      const d = s.drawings[0];
      const bbPoint = d.tool === 'pen' ? d.d.split('L')[0].replace('M', '').split(',') : [d.x1, d.y1];
      const bx = rect.left + s.view.x + Number(bbPoint[0]) * s.view.scale;
      const by = rect.top + s.view.y + Number(bbPoint[1]) * s.view.scale;
      clickAt(bx, by);
    }
    out.drawingsAfterErase = s.drawings.length;
    out.eraseWorked = s.drawings.length < drawBefore;

    // --- 鼠标右键点击地图上的笔迹区域：撤回上一步（被擦掉的笔迹应回来）---
    const rcDrawIndexBefore = window.__CS2_DEBUG__.history().index;
    const rcDrawNode = document.querySelector('#layerDraw .draw-node');
    if (rcDrawNode) {
      const rr = rcDrawNode.getBoundingClientRect();
      rcDrawNode.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: rr.left + rr.width / 2, clientY: rr.top + rr.height / 2
      }));
      await sleep(60);
    }
    out.rightClickDrawingUndo = {
      indexBefore: rcDrawIndexBefore,
      indexAfter: window.__CS2_DEBUG__.history().index,
      drawingsBefore: out.drawingsAfterErase,
      drawingsAfter: s.drawings.length,
      toast: document.getElementById('toast').textContent,
      menuHidden: document.getElementById('contextMenu').hidden
    };
    document.getElementById('btnRedo').click();
    await sleep(40);
    out.rightClickDrawingRedo = {
      index: window.__CS2_DEBUG__.history().index,
      drawings: s.drawings.length
    };

    // --- 地图拖动排序 ---
    const gridOf = () => Array.prototype.map.call(
      document.querySelectorAll('#mapGrid .map-item'), n => n.dataset.mapId);
    const orderBefore = gridOf();
    const items = document.querySelectorAll('#mapGrid .map-item');
    const src = items[0];
    const dst = items[3];
    const sr = src.getBoundingClientRect();
    const dr = dst.getBoundingClientRect();
    const dt = new DataTransfer();
    function fireDrag(type, node, x, y) {
      node.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        clientX: x, clientY: y, dataTransfer: dt
      }));
    }
    fireDrag('dragstart', src, sr.left + 4, sr.top + 4);
    fireDrag('dragover', dst, dr.right - 4, dr.top + 4);   // 落在右半边 → 插到后面
    fireDrag('drop', dst, dr.right - 4, dr.top + 4);
    fireDrag('dragend', src, sr.left + 4, sr.top + 4);
    await sleep(120);
    const orderAfter = gridOf();
    out.mapOrderBefore = orderBefore.join(',');
    out.mapOrderAfter = orderAfter.join(',');
    out.mapOrderChanged = orderBefore.join(',') !== orderAfter.join(',');
    // 期望：原来的第 1 张被移到第 4 张之后
    const expectOrder = orderBefore.slice();
    const moved = expectOrder.shift();
    expectOrder.splice(3, 0, moved);
    out.mapOrderExpected = expectOrder.join(',');
    out.mapOrderCorrect = orderAfter.join(',') === expectOrder.join(',');
    out.mapOrderPersisted = JSON.stringify(window.__CS2_DEBUG__.mapOrder()) === JSON.stringify(orderAfter);
    // 还原顺序，避免影响后续断言
    window.__CS2_DEBUG__.resetMapOrder();
    await sleep(80);
    out.mapOrderRestored = gridOf().join(',') === orderBefore.join(',');

    // --- 切换地图：应清空页面所有内容（对象、笔迹、选中、待放置、撤销历史）---
    out.beforeSwitch = { entities: s.entities.length, drawings: s.drawings.length };
    // 先进入待放置状态，验证切图也会取消它
    document.querySelectorAll('#utilGrid .entity-item')[1].click();
    await sleep(40);
    out.pendingBeforeSwitch = !!s.pending;
    document.querySelectorAll('#mapGrid .map-item')[6].click();  // 阿努比斯
    await sleep(500);
    out.mapAfterSwitch = s.mapId;
    out.radarLoaded = document.getElementById('boardRadar').complete &&
                      document.getElementById('boardRadar').naturalWidth > 0;
    out.radarSrc = document.getElementById('boardRadar').getAttribute('src');
    out.iconSizesAnubis = window.__CS2_DEBUG__.iconSizes();
    out.mapBoundsAnubis = window.__CS2_DEBUG__.mapBounds();
    out.afterSwitch = {
      entities: s.entities.length,
      drawings: s.drawings.length,
      selectedId: s.selectedId,
      pending: s.pending,
      tool: s.tool,
      historyIndex: window.__CS2_DEBUG__.history().index,
      historyLength: window.__CS2_DEBUG__.history().length,
      playerNodes: document.querySelectorAll('.entity.player').length,
      utilNodes: document.querySelectorAll('.entity.util').length,
      drawNodes: document.querySelectorAll('#layerDraw .draw-node').length,
      activePalette: document.querySelectorAll('.entity-item.active').length,
      activeTool: (document.querySelector('#toolGrid .tool-item.active') || { dataset: {} }).dataset.tool || '',
      undoDisabled: document.getElementById('btnUndo').disabled,
      redoDisabled: document.getElementById('btnRedo').disabled,
      toast: document.getElementById('toast').textContent
    };

    // 切换地图后历史已重置为空白：此时右键地图应提示「没有可撤回的操作」
    const rcEmptyPoint = { x: rect.left + 20, y: rect.top + 20 };
    const rcEmptyTarget = document.elementFromPoint(rcEmptyPoint.x, rcEmptyPoint.y) || vp;
    rcEmptyTarget.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: rcEmptyPoint.x, clientY: rcEmptyPoint.y
    }));
    await sleep(50);
    out.rightClickAtEmptyHistory = {
      target: rcEmptyTarget.tagName + '.' + (rcEmptyTarget.className || ''),
      index: window.__CS2_DEBUG__.history().index,
      entities: s.entities.length,
      toast: document.getElementById('toast').textContent
    };

    // 在新地图上重新放 2 名队员 + 1 个烟雾弹，继续验证缩放与交互
    document.querySelector('#teamGrid .entity-item.t').click();
    document.querySelector('#teamGrid .entity-item.t').click();
    await sleep(40);
    out.newMapPlayers = s.entities.filter(e => e.kind === 'player' && e.team === 't').length;
    out.newMapPlayerIndices = s.entities.filter(e => e.kind === 'player').map(e => e.index).sort().join(',');
    out.newMapPlayerSize = (s.entities.find(e => e.kind === 'player') || {}).size;
    document.querySelectorAll('#utilGrid .entity-item')[0].click();
    await sleep(40);
    clickAt(cx + 130, cy + 30);
    await sleep(100);
    out.newMapEntities = s.entities.length;

    // --- 缩放：队员与道具图标应随地图同比例放大 / 缩小 ---
    const measureIcons = () => {
      const w = (sel) => { const n = document.querySelector(sel); return n ? n.getBoundingClientRect().width : 0; };
      return { player: w('.entity.player'), util: w('.entity.util') };
    };
    const iconRectBefore = measureIcons();
    const scaleBefore = s.view.scale;
    document.getElementById('btnZoomIn').click();
    out.zoomInWorked = s.view.scale > scaleBefore;
    const scaleAfterIn = s.view.scale;
    const iconRectAfterIn = measureIcons();
    out.zoomExpectedRatio = Math.round((scaleAfterIn / scaleBefore) * 10000) / 10000;
    out.zoomPlayerRatio = Math.round((iconRectAfterIn.player / iconRectBefore.player) * 10000) / 10000;
    out.zoomUtilRatio = Math.round((iconRectAfterIn.util / iconRectBefore.util) * 10000) / 10000;
    out.zoomPlayerBefore = Math.round(iconRectBefore.player * 100) / 100;
    out.zoomPlayerAfter = Math.round(iconRectAfterIn.player * 100) / 100;
    out.zoomUtilBefore = Math.round(iconRectBefore.util * 100) / 100;
    out.zoomUtilAfter = Math.round(iconRectAfterIn.util * 100) / 100;
    // 再点缩小：图标应同比例缩回
    document.getElementById('btnZoomOut').click();
    const iconRectAfterOut = measureIcons();
    out.zoomOutWorked = s.view.scale < scaleAfterIn;
    out.zoomOutExpectedRatio = Math.round((s.view.scale / scaleAfterIn) * 10000) / 10000;
    out.zoomOutPlayerRatio = Math.round((iconRectAfterOut.player / iconRectAfterIn.player) * 10000) / 10000;
    out.zoomOutUtilRatio = Math.round((iconRectAfterOut.util / iconRectAfterIn.util) * 10000) / 10000;

    // --- 队员标记不应有朝向箭头，只保留圆圈 + 队伍文字 ---
    out.playerHasFacing = !!document.querySelector('.entity.player .facing');
    out.playerNodeCount = document.querySelectorAll('.entity.player').length;
    const firstToken = document.querySelector('.entity.player .token');
    out.playerChildCount = firstToken && firstToken.parentNode
      ? firstToken.parentNode.childElementCount : -1;

    // --- 缩放道具图标（拖动右下角把手）---
    document.querySelectorAll('#toolGrid .tool-item')[0].click(); // 移动工具
    const util = s.entities.find(e2 => e2.kind !== 'player');
    const utilId = util.id;
    const sizeBefore = util.size;
    // 先在空白处点一下取消选中
    clickAt(rect.left + s.view.x + 40 * s.view.scale, rect.top + s.view.y + 40 * s.view.scale);
    await sleep(60);
    out.deselectWorked = !s.selectedId;
    const unselectedHandle = document.querySelector('.entity[data-id="' + utilId + '"] .resize-handle');
    out.handleExists = !!unselectedHandle;
    out.handleHiddenWhenUnselected = !unselectedHandle ||
      getComputedStyle(unselectedHandle).display === 'none';
    clickAt(rect.left + s.view.x + util.x * s.view.scale,
            rect.top + s.view.y + util.y * s.view.scale);   // 选中
    await sleep(60);
    const handle = document.querySelector('.entity[data-id="' + utilId + '"] .resize-handle');
    out.handleVisibleWhenSelected = !!handle && getComputedStyle(handle).display !== 'none';
    if (handle) {
      const hr = handle.getBoundingClientRect();
      const hx = hr.left + hr.width / 2;
      const hy = hr.top + hr.height / 2;
      const cxb = rect.left + s.view.x + util.x * s.view.scale;
      const cyb = rect.top + s.view.y + util.y * s.view.scale;
      // 沿「中心 → 把手」方向继续往外拖，尺寸应放大
      const k = 1.9;
      hitAt('pointerdown', hx, hy);
      out.resizeDragMode = window.__CS2_DEBUG__.dragMode();
      hitAt('pointermove', cxb + (hx - cxb) * k, cyb + (hy - cyb) * k);
      hitAt('pointerup', cxb + (hx - cxb) * k, cyb + (hy - cyb) * k);
      out.sizeBefore = sizeBefore;
      out.sizeAfter = util.size;
      out.resizeGrew = util.size > sizeBefore;
      // 按比例还原数值应接近 1.9 倍
      out.resizeRatio = Math.round((util.size / sizeBefore) * 100) / 100;
      // 缩回原大小：右键菜单「缩小图标」
      document.getElementById('btnUndo').click();
      out.sizeAfterUndo = s.entities.find(e2 => e2.id === utilId).size;
      out.resizeUndoWorked = Math.abs(out.sizeAfterUndo - sizeBefore) < 0.51;
    }
    // 右键菜单缩放（对道具可用、对队员隐藏）
    const menuItems = () => Array.prototype.map.call(
      document.querySelectorAll('#contextMenu button'), n => n.dataset.act + (n.hidden ? ':hidden' : ''));
    const hiBeforeEntityMenus = window.__CS2_DEBUG__.history().index;
    const utilNode = document.querySelector('.entity[data-id="' + utilId + '"]');
    utilNode.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: cx, clientY: cy
    }));
    out.menuForUtil = menuItems().join(',');
    document.getElementById('contextMenu').hidden = true;
    const playerEnt = s.entities.find(e2 => e2.kind === 'player');
    if (playerEnt) {
      document.querySelector('.entity[data-id="' + playerEnt.id + '"]').dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      out.menuForPlayer = menuItems().join(',');
      document.getElementById('contextMenu').hidden = true;
    }
    // 右键点在队员/道具上只应打开对象菜单，不应触发撤回
    out.entityMenuDidNotUndo = window.__CS2_DEBUG__.history().index === hiBeforeEntityMenus;
    // 键盘快捷键应已彻底移除
    out.keyboardHandlersGone = (function () {
      let fired = false;
      const before = JSON.stringify({ tool: s.tool, entities: s.entities.length, drawings: s.drawings.length });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      const after = JSON.stringify({ tool: s.tool, entities: s.entities.length, drawings: s.drawings.length });
      fired = before !== after;
      return !fired;
    })();

    // --- 鼠标右键点击地图空白处：撤回上一步，可再重做恢复 ---
    const rcBlankPoint = { x: rect.left + 24, y: rect.top + 24 };
    const rcBlankTarget = document.elementFromPoint(rcBlankPoint.x, rcBlankPoint.y) || vp;
    const hiBlankBefore = window.__CS2_DEBUG__.history().index;
    const entBlankBefore = s.entities.length;
    const drawBlankBefore = s.drawings.length;
    rcBlankTarget.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: rcBlankPoint.x, clientY: rcBlankPoint.y
    }));
    await sleep(60);
    out.rightClickBlankUndo = {
      target: rcBlankTarget.tagName + '.' + (rcBlankTarget.className || ''),
      indexBefore: hiBlankBefore,
      indexAfter: window.__CS2_DEBUG__.history().index,
      entitiesBefore: entBlankBefore,
      entitiesAfter: s.entities.length,
      drawingsBefore: drawBlankBefore,
      drawingsAfter: s.drawings.length,
      toast: document.getElementById('toast').textContent,
      menuHidden: document.getElementById('contextMenu').hidden
    };
    document.getElementById('btnRedo').click();
    await sleep(50);
    out.rightClickBlankRedo = {
      index: window.__CS2_DEBUG__.history().index,
      entities: s.entities.length,
      restored: window.__CS2_DEBUG__.history().index === hiBlankBefore && s.entities.length === entBlankBefore
    };

    // --- 已移到顶栏左侧的「收起 / 展开侧栏」按钮仍可正常使用 ---
    const collapseBtn = document.getElementById('btnCollapse');
    collapseBtn.click();
    out.collapseClicked = document.getElementById('app').classList.contains('collapsed');
    collapseBtn.click();
    await sleep(260);
    out.collapseRestored = !document.getElementById('app').classList.contains('collapsed');

    // --- 确认导入 / 保存 / 导出入口及其前端已全部删除 ---
    out.removedUi = ['btnImport', 'btnSaveLocal', 'btnExportJson', 'btnExportPng', 'fileInput', 'saveBadge']
      .filter(id => !!document.getElementById(id));
    out.removedUiText = /导出图片|导出战术|导出位置|导入本地战术|保存到浏览器/.test(
      document.body.textContent);
    out.offlineCache = window.__CS2_DEBUG__.cache();
    out.liveEntities = s.entities.length;
    out.liveDrawings = s.drawings.length;
    out.nDrawPen = out.drawingsAfterPen - baseDrawings;
    out.nDrawArrow = out.drawingsAfterArrow - baseDrawings;
    out.nDrawRect = out.drawingsAfterRect - baseDrawings;
    out.nDrawText = out.drawingsAfterText - baseDrawings;
    out.nEntPlayer1 = out.entitiesAfterPlayer1 - baseEntities;
    out.nEntPlayer2 = out.entitiesAfterPlayer2 - baseEntities;
    out.nEntSmoke = out.entitiesAfterSmoke - baseEntities;
    out.logs = window.__TEST__.logs.slice();
    out.entityCount = s.entities.length;
    out.drawingCount = s.drawings.length;
    return out;
  })()`);

  console.log('[4] 交互结果:');
  for (const k of Object.keys(interact)) {
    const v = interact[k];
    console.log('    ' + k + ' = ' + (typeof v === 'object' ? JSON.stringify(v) : v));
  }

  // 4. 断言
  const fails = [];
  const expect = (cond, msg) => { if (!cond) fails.push(msg); };
  expect(boot.ready, '状态未初始化');
  expect(boot.defaultMap === 'de_dust2', '默认地图应为炙热沙城 II（de_dust2），实际 ' + boot.defaultMap);
  expect(boot.activeMapId === 'de_dust2', '地图缩略图中应高亮默认地图 de_dust2，实际 ' + boot.activeMapId);
  expect(boot.radarSrcBoot === 'assets/maps/de_dust2.png', '首屏雷达图应为 de_dust2，实际 ' + boot.radarSrcBoot);
  // 画笔默认颜色：红色 #E04B4B
  expect(boot.activeColors === '#E04B4B', '首屏应只高亮默认红色色块 #E04B4B，实际 ' + boot.activeColors);
  expect(boot.activeColorBg === 'rgb(224, 75, 75)', '默认色块应为红色 rgb(224, 75, 75)，实际 ' + boot.activeColorBg);
  expect(boot.maps === 10, `地图数量应为 10（已删除意大利小镇），实际 ${boot.maps}`);
  expect(boot.tools === 8, `工具数量应为 8，实际 ${boot.tools}`);
  expect(boot.colors === 8, `颜色数量应为 8，实际 ${boot.colors}`);
  expect(boot.team === 2, `队员按钮应只有 CT / T 两个，实际 ${boot.team}`);
  expect(boot.teamLabels === 'CT,T', '队员按钮文字应为 CT,T，实际 ' + boot.teamLabels);
  expect(boot.util === 5, `道具图标应为 5（已删除诱饵弹），实际 ${boot.util}`);
  expect(boot.utilIcons.every(w => w > 0), '有道具图标未加载: ' + JSON.stringify(boot.utilIcons));
  expect(boot.title === 'CS2 战术板', '页面标题应为「CS2 战术板」，实际「' + boot.title + '」');
  expect(boot.hasLocalTag === false, '顶栏不应再有「本地版」字样');
  expect(boot.favicon === 'assets/icons/cs2.png',
         'favicon 应指向官方 CS2 图标，实际 ' + boot.favicon);
  expect(boot.brandSrc === 'assets/icons/cs2.png',
         '顶栏图标应使用官方 CS2 图标，实际 ' + boot.brandSrc);
  expect(boot.brandLoaded === 512, '顶栏图标未按 512px 加载，naturalWidth=' + boot.brandLoaded);
  // 已删除导入 / 保存 / 导出 / 帮助功能；收起侧栏按钮移到顶栏最左侧
  expect(boot.topbarButtons === 'btnCollapse,btnUndo,btnRedo,btnClearAll',
         '顶栏按钮应为 收起侧栏、撤销、重做、清空（帮助已删除），实际 ' + boot.topbarButtons);
  expect(boot.removedIds === '', '页面不应再包含导入/保存/导出/文件输入/导出位置节点，仍存在: ' + boot.removedIds);
  expect(boot.exportPanelGone === true, '侧栏的「导出位置」面板应已删除');
  expect(boot.removedHelpIds === '', '帮助按钮 / 关闭按钮 / 帮助弹窗应已删除，仍存在: ' + boot.removedHelpIds);
  expect(boot.helpModalGone === true, '页面仍存在帮助弹窗节点');
  expect(boot.topbarRightGone === true, '顶栏右侧旧按钮容器 .topbar-right 应已删除');
  expect(boot.collapseAtLeft === true, '收起侧栏按钮应位于顶栏最左侧（品牌 Logo 之前）');
  // 侧栏结构调整：地图 -> 队员 -> 道具 -> 绘图工具；删除当前地图框与三段提示；标题样式统一
  expect(boot.sidebarTitles === '地图,队员,道具,绘图工具',
         '侧栏面板顺序应为 地图/队员/道具/绘图工具，实际 ' + boot.sidebarTitles);
  expect(boot.sidebarRemovedNodes === false, '侧栏仍包含已删除的当前地图框或 .tip 提示节点');
  expect(boot.sidebarOldLabels === false, '侧栏仍出现已删除/改名的旧文案或旧提示');
  expect(boot.sidebarTitleStyleMatch === true, '队员 / 道具 / 绘图工具 标题字体样式未完全一致');
  // 侧栏加宽 + 地图 4 列 + 隐藏滚动条：内容在测试窗口高度（855px）下应完整显示
  const sbm = boot.sidebarMetrics || {};
  expect(sbm.w === 360, '侧栏宽度应为 360px，实际 ' + sbm.w);
  expect(sbm.cols === 4 && sbm.rows === 3, '地图应排成 4 列 3 行，实际 ' + sbm.cols + ' 列 ' + sbm.rows + ' 行');
  expect(sbm.scrollbarWidth === 'none', '侧栏应隐藏滚动条（scrollbar-width: none），实际 ' + sbm.scrollbarWidth);
  expect(sbm.scrollH <= sbm.clientH + 1, '侧栏内容应完整显示无需滚动: scrollHeight=' + sbm.scrollH + ' clientHeight=' + sbm.clientH);
  expect(boot.cacheOffline && boot.cacheOffline.enabled === false && boot.cacheOffline.active === false,
         'file:// 直接打开时不应启用缓存: ' + JSON.stringify(boot.cacheOffline));
  expect(interact.removedUi.length === 0, '交互阶段仍找到已删除的导入/保存/导出节点: ' + interact.removedUi.join(','));
  expect(interact.removedUiText === false, '页面或帮助中仍出现导出/导入/保存入口文案');
  expect(interact.offlineCache && interact.offlineCache.enabled === false,
         'file:// 模式下不应启用会话缓存: ' + JSON.stringify(interact.offlineCache));
  expect(interact.nDrawPen === 1, '画笔未生成笔迹');
  expect(interact.nDrawArrow === 2 && interact.arrowIsArrow === 'arrow', '箭头未生成');
  expect(interact.nDrawRect === 3, '矩形未生成');
  expect(interact.nDrawText === 4, '文字未生成');
  expect(interact.textContent === '测试战术', '文字内容不正确: ' + interact.textContent);
  // 默认画笔为红色：四类笔迹都使用 #E04B4B；切换色块可换色
  expect(interact.defaultDrawColor === '#E04B4B', '默认绘图颜色应为红色 #E04B4B，实际 ' + interact.defaultDrawColor);
  expect(interact.drawColors === '#E04B4B,#E04B4B,#E04B4B,#E04B4B',
         '默认状态下画笔/箭头/矩形/文字应全部为红色，实际 ' + interact.drawColors);
  expect(interact.colorAfterPickBlue === '#8AACDF' && interact.activeAfterPickBlue === '#8AACDF',
         '点击蓝色色块后当前颜色与高亮未更新: ' + JSON.stringify([interact.colorAfterPickBlue, interact.activeAfterPickBlue]));
  expect(interact.colorAfterPickRed === '#E04B4B' && interact.activeAfterPickRed === '#E04B4B',
         '切回红色色块后当前颜色与高亮未恢复: ' + JSON.stringify([interact.colorAfterPickRed, interact.activeAfterPickRed]));
  expect(interact.nEntPlayer1 === 1, '队员未放置');
  expect(interact.autoAddedT === true, '点击 T 后未直接添加队员');
  expect(interact.pendingAfterTeamClick === null, '点击队员按钮不应进入待放置状态');
  expect(interact.teamBtnActiveAfterClick === false, '队员按钮不应保持高亮选中');
  expect(interact.tSpawnInArea === true, '点击 T 未出生在 T 出生位');
  expect(interact.ctSpawnInArea === true, '点击 CT 未出生在 CT 出生位');
  expect(interact.lastKind === 'player' && interact.playerTeam === 't' && interact.playerIndex === 1, '队员属性不正确');
  expect(interact.tokenTextT === 'T', '黄色队员圈中间应显示 T，实际 ' + interact.tokenTextT);
  expect(interact.tokenTextCT === 'CT', '蓝色队员圈中间应显示 CT，实际 ' + interact.tokenTextCT);
  expect(interact.paletteLabels === 'CT,T',
         '队员面板图标文字不正确: ' + interact.paletteLabels);
  expect(interact.ctTokenBg === 'rgb(138, 172, 223)',
         'CT 标记底色应为蓝色 rgb(138, 172, 223)，实际 ' + interact.ctTokenBg);
  expect(interact.tTokenBg === 'rgb(227, 208, 133)',
         'T 标记底色应为黄色 rgb(227, 208, 133)，实际 ' + interact.tTokenBg);
  expect(interact.paletteCtBg === 'rgb(138, 172, 223)',
         '队员面板里的 CT 图标底色应为蓝色，实际 ' + interact.paletteCtBg);
  expect(/rgb\(20, 23, 27\)/.test(interact.ctTokenFg || ''),
         '队员标记文字应为深色，实际 ' + interact.ctTokenFg);
  expect(interact.nEntPlayer2 === 2, '第二个队员未放置');
  // 初始大小：按当前地图 2D 边界自动计算，且明显小于旧版固定尺寸
  const expDust2Player = Math.round(Math.sqrt(interact.mapBoundsDust2.w * interact.mapBoundsDust2.h) * 0.03);
  expect(interact.playerInitialSize < 46 && interact.playerInitialSize === expDust2Player &&
         interact.playerInitialSize === interact.iconSizesDust2.player,
         '队员初始大小应按地图边界自动计算且小于旧版 46: ' + interact.playerInitialSize);
  expect(interact.smokeInitialSize < 88 && interact.smokeInitialSize === interact.iconSizesDust2.smoke,
         '烟雾弹初始大小应按地图边界自动计算且小于旧版 88: ' + interact.smokeInitialSize);
  expect(interact.iconSizesDust2.smoke > interact.iconSizesDust2.flash &&
         interact.iconSizesDust2.smoke > interact.iconSizesDust2.player &&
         interact.iconSizesDust2.flash >= interact.iconSizesDust2.he &&
         interact.iconSizesDust2.player >= 24 && interact.iconSizesDust2.player <= 32,
         '按地图边界换算的图标初始大小比例异常: ' + JSON.stringify(interact.iconSizesDust2));
  // 每队 5 人上限、满员提示与出生位队形
  expect(interact.tCountAtCap === 5, 'T 队补到 5 人失败: ' + interact.tCountAtCap);
  expect(/人员已满/.test(interact.tToastAtCap || ''), 'T 队达到 5 人时应提示人员已满: ' + interact.tToastAtCap);
  expect(interact.tSixthBlocked === true && interact.tCountAfterSixth === 5,
         'T 队第 6 人应被拦下: ' + interact.tCountAfterSixth);
  expect(/人员已满/.test(interact.tFullToast || ''), 'T 队满员后继续点击应提示人员已满: ' + interact.tFullToast);
  expect(interact.ctCountAtCap === 5, 'CT 队补到 5 人失败: ' + interact.ctCountAtCap);
  expect(/人员已满/.test(interact.ctToastAtCap || ''), 'CT 队达到 5 人时应提示人员已满: ' + interact.ctToastAtCap);
  expect(interact.ctSixthBlocked === true && interact.ctCountAfterSixth === 5,
         'CT 队第 6 人应被拦下: ' + interact.ctCountAfterSixth);
  expect(/人员已满/.test(interact.ctFullToast || ''), 'CT 队满员后继续点击应提示人员已满: ' + interact.ctFullToast);
  expect(interact.tSpawnAllIn === true && interact.ctSpawnAllIn === true,
         '5 名队员应全部落在各自出生区域内: T=' + interact.tSpawnAllIn + ' CT=' + interact.ctSpawnAllIn);
  expect(interact.tDistinctSlots === 5 && interact.ctDistinctSlots === 5,
         '同队 5 名队员应错开落位: T=' + interact.tDistinctSlots + ' CT=' + interact.ctDistinctSlots);
  expect(interact.tIndicesCap === '1,2,3,4,5' && interact.ctIndicesCap === '1,2,3,4,5',
         '队员编号应为 1..5: T=' + interact.tIndicesCap + ' CT=' + interact.ctIndicesCap);
  expect(interact.totalPlayersCap === 10, '两队各 5 人应可共存，实际 ' + interact.totalPlayersCap);
  expect(interact.teamButtonsAtCap === 2, '队员按钮数量应保持 2 个，实际 ' + interact.teamButtonsAtCap);
  expect(interact.playerNodesCap === 10, '满员时页面应有 10 个队员节点，实际 ' + interact.playerNodesCap);
  expect(interact.dupMenuOpen === true, '满员时右键菜单未打开');
  expect(interact.dupBlocked === true, '满员时右键复制不应增加队员');
  expect(/人员已满/.test(interact.dupToast || ''), '满员时右键复制应提示人员已满: ' + interact.dupToast);
  expect(interact.undoBackToTwo === 2, '撤销上限测试的 8 次新增后应恢复 2 名队员，实际 ' + interact.undoBackToTwo);
  expect(interact.nEntSmoke === 3 && interact.utilKind === 'smoke', '烟雾弹未放置');
  expect(interact.dragMoved !== '0,0', '拖动未生效: ' + interact.dragMoved);
  expect(interact.undoWorked, '撤销/重做异常');
  expect(interact.eraseWorked, '橡皮擦未删除笔迹');
  // 鼠标右键点击地图（笔迹区域）撤回上一步
  const rcd = interact.rightClickDrawingUndo || {};
  expect(rcd.indexAfter === rcd.indexBefore - 1 && rcd.indexBefore > 0,
         '右键点击地图上的笔迹未撤回上一步: ' + JSON.stringify(rcd));
  expect(rcd.drawingsAfter === rcd.drawingsBefore + 1,
         '右键撤回后应恢复刚被橡皮擦掉的笔迹: ' + JSON.stringify(rcd));
  expect(/已撤回上一步/.test(rcd.toast || '') && rcd.menuHidden === true,
         '右键撤回缺少提示或误弹出对象菜单: ' + JSON.stringify(rcd));
  expect(interact.rightClickDrawingRedo && interact.rightClickDrawingRedo.index === rcd.indexBefore &&
         interact.rightClickDrawingRedo.drawings === rcd.drawingsBefore,
         '右键撤回后点击重做未恢复原状态: ' + JSON.stringify(interact.rightClickDrawingRedo));
  expect(interact.handleExists, '道具缺少缩放把手');
  expect(interact.handleHiddenWhenUnselected, '未选中时缩放把手不应显示');
  expect(interact.deselectWorked, '空白处点击未能取消选中');
  expect(interact.handleVisibleWhenSelected, '选中后缩放把手未显示');
  expect(interact.resizeDragMode === 'resize', '按下把手未进入缩放状态: ' + interact.resizeDragMode);
  expect(interact.resizeGrew, '拖动把手未放大图标: ' + interact.sizeBefore + ' → ' + interact.sizeAfter);
  expect(interact.resizeRatio > 1.7 && interact.resizeRatio < 2.1,
         '缩放比例不符合预期（应约 1.9）: ' + interact.resizeRatio);
  expect(interact.resizeUndoWorked, '撤销后图标大小未还原: ' + interact.sizeAfterUndo);
  expect(!interact.playerHasFacing, '队员标记不应再有朝向箭头（.facing）');
  expect(interact.playerNodeCount >= 2, '队员标记数量异常: ' + interact.playerNodeCount);
  expect(interact.playerChildCount === 1,
         '队员标记应只包含圆圈与文字两层，实际子元素数 ' + interact.playerChildCount);
  expect(/rotate-cw:hidden/.test(interact.menuForPlayer || '') &&
         /rotate-ccw:hidden/.test(interact.menuForPlayer || ''),
         '队员的右键菜单不应显示旋转: ' + interact.menuForPlayer);
  expect(/scale-up:hidden/.test(interact.menuForPlayer || '') &&
         /scale-down:hidden/.test(interact.menuForPlayer || ''),
         '队员的右键菜单不应显示放大/缩小: ' + interact.menuForPlayer);
  expect(!/:hidden/.test(interact.menuForUtil || ''),
         '道具的右键菜单应显示放大/缩小: ' + interact.menuForUtil);
  expect(/scale-up/.test(interact.menuForUtil || '') && /scale-down/.test(interact.menuForUtil || ''),
         '道具的右键菜单缺少放大/缩小项: ' + interact.menuForUtil);
  expect(interact.entityMenuDidNotUndo === true, '右键点击队员/道具只应打开对象菜单，不应触发撤回');
  expect(interact.keyboardHandlersGone, '仍存在键盘快捷键响应');
  // 鼠标右键点击地图空白处撤回上一步，并可重做恢复
  const rcb = interact.rightClickBlankUndo || {};
  expect(rcb.indexAfter === rcb.indexBefore - 1 && rcb.indexBefore > 0,
         '右键点击地图空白处未撤回上一步: ' + JSON.stringify(rcb));
  expect(rcb.entitiesAfter === rcb.entitiesBefore - 1,
         '右键撤回后应移除上一步放置的烟雾弹: ' + JSON.stringify(rcb));
  expect(/已撤回上一步/.test(rcb.toast || '') && rcb.menuHidden === true,
         '右键点击地图空白处缺少撤回提示或误弹菜单: ' + JSON.stringify(rcb));
  expect(interact.rightClickBlankRedo && interact.rightClickBlankRedo.restored === true,
         '右键撤回后重做未恢复对象: ' + JSON.stringify(interact.rightClickBlankRedo));
  // 收起/展开侧栏按钮移到左侧后行为正常
  expect(interact.collapseClicked === true && interact.collapseRestored === true,
         '移到顶栏左侧的收起/展开侧栏按钮应正常工作: ' + JSON.stringify({ clicked: interact.collapseClicked, restored: interact.collapseRestored }));
  expect(interact.mapOrderChanged, '地图拖动后顺序未变化');
  expect(interact.mapOrderCorrect,
         '地图拖动结果不正确: 实际 ' + interact.mapOrderAfter + ' 期望 ' + interact.mapOrderExpected);
  expect(interact.mapOrderPersisted, '地图顺序未在当前会话内记住');
  expect(interact.mapOrderRestored, '恢复默认地图顺序失败');
  expect(interact.mapAfterSwitch === 'de_anubis', '切换地图失败: ' + interact.mapAfterSwitch);
  expect(interact.radarLoaded, '切换后雷达图未加载');
  // 切换地图应清空页面所有内容：对象、笔迹、选中、待放置状态、工具与撤销历史
  expect(interact.beforeSwitch.entities > 0 && interact.beforeSwitch.drawings > 0,
         '切图前应有对象与笔迹用于验证清理: ' + JSON.stringify(interact.beforeSwitch));
  expect(interact.pendingBeforeSwitch === true, '切图前应能进入待放置状态');
  const sw = interact.afterSwitch || {};
  expect(sw.entities === 0 && sw.drawings === 0 && sw.selectedId === null && sw.pending === null,
         '切换地图后应清空全部对象/笔迹并取消选中与待放置: ' + JSON.stringify(sw));
  expect(sw.playerNodes === 0 && sw.utilNodes === 0 && sw.drawNodes === 0,
         '切换地图后画布 DOM 应完全清空: ' + JSON.stringify(sw));
  expect(sw.tool === 'move' && sw.activePalette === 0 && sw.activeTool === 'move',
         '切换地图后应恢复移动工具并清除调色板高亮: ' + JSON.stringify(sw));
  expect(sw.historyIndex === 0 && sw.historyLength === 1 && sw.undoDisabled === true && sw.redoDisabled === true,
         '切换地图后撤销历史应从空白画布重新开始: ' + JSON.stringify(sw));
  expect(/已清空画面/.test(sw.toast || ''), '切换地图后应提示已清空画面: ' + sw.toast);
  // 历史为空时右键地图只提示，不改变状态
  const rce = interact.rightClickAtEmptyHistory || {};
  expect(rce.index === 0 && rce.entities === 0 && /没有可撤回的操作/.test(rce.toast || ''),
         '历史为空时右键地图应提示「没有可撤回的操作」: ' + JSON.stringify(rce));
  // 新地图上重新添加的内容应是全新的、尺寸按新地图自动计算
  expect(interact.newMapPlayers === 2 && interact.newMapPlayerIndices === '1,2' && interact.newMapEntities === 3,
         '切换后应能在新地图上重新添加内容: players=' + interact.newMapPlayers +
         ' indices=' + interact.newMapPlayerIndices + ' entities=' + interact.newMapEntities);
  expect(interact.newMapPlayerSize === interact.iconSizesAnubis.player,
         '切换后新队员应按新地图边界计算尺寸: ' + interact.newMapPlayerSize + ' / ' + interact.iconSizesAnubis.player);
  // 自动初始大小应随地图 2D 边界变化：阿努比斯与炙热沙城 II 的尺寸不同，且符合边界公式
  const expAnubisPlayer = Math.round(Math.sqrt(interact.mapBoundsAnubis.w * interact.mapBoundsAnubis.h) * 0.03);
  expect(interact.iconSizesAnubis.player === expAnubisPlayer &&
         interact.iconSizesAnubis.player !== interact.iconSizesDust2.player &&
         interact.iconSizesAnubis.smoke !== interact.iconSizesDust2.smoke,
         '换图后自动初始大小未按新地图边界变化: dust2=' + JSON.stringify(interact.iconSizesDust2) +
         ' anubis=' + JSON.stringify(interact.iconSizesAnubis));
  expect(interact.zoomInWorked, '放大未生效');
  expect(interact.zoomOutWorked, '缩小未生效');
  expect(Math.abs(interact.zoomPlayerRatio - interact.zoomExpectedRatio) < 0.02,
         '放大时队员图标未随地图同比例放大: 期望 ' + interact.zoomExpectedRatio + ' 实际 ' + interact.zoomPlayerRatio);
  expect(Math.abs(interact.zoomUtilRatio - interact.zoomExpectedRatio) < 0.02,
         '放大时道具图标未随地图同比例放大: 期望 ' + interact.zoomExpectedRatio + ' 实际 ' + interact.zoomUtilRatio);
  expect(Math.abs(interact.zoomOutPlayerRatio - interact.zoomOutExpectedRatio) < 0.02,
         '缩小时队员图标未随地图同比例缩小: 期望 ' + interact.zoomOutExpectedRatio + ' 实际 ' + interact.zoomOutPlayerRatio);
  expect(Math.abs(interact.zoomOutUtilRatio - interact.zoomOutExpectedRatio) < 0.02,
         '缩小时道具图标未随地图同比例缩小: 期望 ' + interact.zoomOutExpectedRatio + ' 实际 ' + interact.zoomOutUtilRatio);
  const errLogs = ([] .concat(boot.errors || [], interact.logs || [])).filter(l => /^ERROR|^REJECT/.test(l));

  expect(errLogs.length === 0, '页面存在运行时错误: ' + JSON.stringify(errLogs));

  // 5. 本地服务 + 会话缓存生命周期自测（真实 http 页面）
  console.log('\n[5] 会话缓存与关闭服务清理自测 …');
  let srv1 = null, srv2 = null;
  try {
    srv1 = await startTestServer(8231);
    const base = 'http://127.0.0.1:' + srv1.port;
    const headRes = await fetch(base + '/index.html', { method: 'HEAD' });
    const cc = headRes.headers.get('cache-control') || '';
    const sess = await (await fetch(base + '/__session')).json();
    const saveRes = await fetch(base + '/__save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(cc.indexOf('no-store') >= 0, '静态资源应禁止浏览器缓存（Cache-Control 含 no-store），实际: ' + cc);
    expect(!!sess.instance, '服务应返回会话实例 ID: ' + JSON.stringify(sess));
    expect(saveRes.status === 405, 'POST /__save 应已移除并返回 405，实际 ' + saveRes.status);
    expect(!fs.existsSync(path.join(ROOT, '导出图片')) && !fs.existsSync(path.join(ROOT, '导出战术')),
           '启动服务不应再创建导出图片 / 导出战术目录');

    await cdp.send('Page.navigate', { url: base + '/index.html' });
    await sleep(2600);
    const online1 = await cdp.eval(`(async function(){
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const s = window.__CS2_BOARD__;
      const keys = () => { const a = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf('cs2-tactics-board::') === 0) a.push(k); } return a.sort(); };
      const cache0 = window.__CS2_DEBUG__.cache();
      const before = keys();
      const mapAtLoad = s.mapId;
      document.querySelector('#teamGrid .entity-item.t').click();
      await sleep(300);
      let stored = null;
      try { stored = JSON.parse(localStorage.getItem('cs2-tactics-board::current') || 'null'); } catch (e) {}
      return {
        cache0, before, after: keys(), mapAtLoad,
        tCount: window.__CS2_DEBUG__.teamCount('t'),
        storedEntities: stored && stored.entities ? stored.entities.length : -1,
        removedButtons: ['btnImport','btnSaveLocal','btnExportJson','btnExportPng','fileInput','saveBadge','btnHelp','btnHelpClose','helpModal'].filter(id => !!document.getElementById(id)).length,
        topbarButtons: Array.prototype.map.call(document.querySelectorAll('.topbar button'), b => b.id).join(',')
      };
    })()`);
    expect(online1.mapAtLoad === 'de_dust2', '新会话首次打开应默认进入炙热沙城 II（de_dust2），实际 ' + online1.mapAtLoad);
    expect(online1.cache0.enabled === true && online1.cache0.active === true && !!online1.cache0.instance,
           'http 页面应启用会话缓存: ' + JSON.stringify(online1.cache0));
    expect(online1.cache0.instance === sess.instance, '页面缓存应绑定当前服务实例: ' + JSON.stringify([online1.cache0.instance, sess.instance]));
    expect(online1.tCount === 1 && online1.storedEntities === 1,
           '操作后应把当前画布写入会话缓存: tCount=' + online1.tCount + ' stored=' + online1.storedEntities);
    expect(online1.before.indexOf('cs2-tactics-board::instance') >= 0 && online1.before.indexOf('cs2-tactics-board::current') >= 0,
           '会话缓存键不完整: ' + JSON.stringify(online1.before));
    expect(online1.removedButtons === 0 && online1.topbarButtons === 'btnCollapse,btnUndo,btnRedo,btnClearAll',
           '真实页面顶栏应为 收起侧栏、撤销、重做、清空（无导入/保存/导出/帮助）: ' + online1.topbarButtons);

    // 同一服务会话内刷新：画布缓存应恢复
    await cdp.send('Page.reload');
    await sleep(2500);
    const online2 = await cdp.eval(`(function(){
      const s = window.__CS2_BOARD__;
      let stored = null;
      try { stored = JSON.parse(localStorage.getItem('cs2-tactics-board::current') || 'null'); } catch (e) {}
      return { cache: window.__CS2_DEBUG__.cache(), mapId: s.mapId, tCount: window.__CS2_DEBUG__.teamCount('t'),
               entities: s.entities.length, storedEntities: stored && stored.entities ? stored.entities.length : -1 };
    })()`);
    expect(online2.cache.enabled === true && online2.cache.instance === online1.cache0.instance,
           '同一服务会话内刷新后缓存实例应保持不变: ' + JSON.stringify(online2.cache));
    expect(online2.mapId === 'de_dust2' && online2.tCount === 1 && online2.entities === 1 && online2.storedEntities === 1,
           '同一服务会话内刷新应恢复默认地图上的画布: ' + JSON.stringify(online2));
    const shotOnline = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(REF, 'shot-session.png'), Buffer.from(shotOnline.data, 'base64'));
    console.log('    会话内刷新恢复画布: OK');

    // 关闭服务：页面应自动清除全部缓存
    const firstPort = srv1.port;
    await stopTestServer(srv1);
    srv1 = null;
    let afterStop = null;
    for (let i = 0; i < 24; i++) {
      await sleep(400);
      afterStop = await cdp.eval(`(function(){
        const keys = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf('cs2-tactics-board::') === 0) keys.push(k); }
        return { keys, cache: window.__CS2_DEBUG__.cache(), toast: document.getElementById('toast').textContent || '' };
      })()`);
      if (afterStop.cache.shutdownHandled) break;
    }
    expect(afterStop && afterStop.cache.shutdownHandled === true && afterStop.cache.enabled === false && afterStop.cache.active === false,
           '服务关闭后页面应停止会话缓存: ' + JSON.stringify(afterStop && afterStop.cache));
    expect(afterStop && afterStop.keys.length === 0, '服务关闭后应清除全部浏览器缓存键: ' + JSON.stringify(afterStop && afterStop.keys));
    expect(afterStop && /缓存已清除/.test(afterStop.toast), '服务关闭后应提示缓存已清除: ' + (afterStop && afterStop.toast));
    console.log('    服务关闭后缓存清理: OK');

    // 重新启动服务并刷新：必须是全新的空白画布，并回到默认地图
    srv2 = await startTestServer(firstPort);
    await cdp.send('Page.navigate', { url: 'http://127.0.0.1:' + srv2.port + '/index.html' });
    await sleep(2600);
    const fresh = await cdp.eval(`(function(){
      const s = window.__CS2_BOARD__;
      let stored = null; try { stored = JSON.parse(localStorage.getItem('cs2-tactics-board::current') || 'null'); } catch (e) {}
      return { cache: window.__CS2_DEBUG__.cache(), mapId: s.mapId, entities: s.entities.length, drawings: s.drawings.length,
               tCount: window.__CS2_DEBUG__.teamCount('t'), storedEntities: stored && stored.entities ? stored.entities.length : -1,
               storedMapId: stored && stored.mapId ? stored.mapId : '',
               activeMapId: (document.querySelector('#mapGrid .map-item.active') || { dataset: {} }).dataset.mapId || '',
               instanceKey: localStorage.getItem('cs2-tactics-board::instance') || '' };
    })()`);
    expect(fresh.cache.enabled === true && !!fresh.cache.instance && fresh.cache.instance !== online1.cache0.instance,
           '重启服务后应使用新的会话实例 ID: ' + JSON.stringify(fresh.cache));
    expect(fresh.instanceKey === fresh.cache.instance, '实例 ID 应写入会话缓存');
    expect(fresh.mapId === 'de_dust2' && fresh.storedMapId === 'de_dust2' && fresh.activeMapId === 'de_dust2',
           '重启服务后的空白画布应回到默认地图 de_dust2，实际 ' + JSON.stringify({ mapId: fresh.mapId, storedMapId: fresh.storedMapId, activeMapId: fresh.activeMapId }));
    expect(fresh.entities === 0 && fresh.drawings === 0 && fresh.tCount === 0 && fresh.storedEntities === 0,
           '重启服务后应得到空白画布（旧缓存已清除）: ' + JSON.stringify(fresh));
    console.log('    重启服务后空白画布（默认炙热沙城 II）: OK');
  } catch (e) {
    fails.push('会话缓存 / 服务自测异常: ' + (e && e.stack || e));
  } finally {
    if (srv1) await stopTestServer(srv1);
    if (srv2) await stopTestServer(srv2);
  }

  // 6. 截图
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(REF, 'shot-test.png'), Buffer.from(shot.data, 'base64'));
  console.log('[6] 截图已保存: _ref/shot-test.png');

  chrome.kill();
  try { cdp.ws.close(); } catch (e) { /* noop */ }

  if (fails.length) {
    console.log('\n=== 失败 ' + fails.length + ' 项 ===');
    fails.forEach(f => console.log('  ✗ ' + f));
    process.exit(1);
  }
  console.log('\n=== 全部检查通过 ===');
  process.exit(0);
})().catch(err => {
  console.error('测试驱动异常:', err);
  process.exit(2);
});
