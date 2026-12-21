/* ==========================================================
   CS2 战术板 · 本地版
   纯前端实现：Canvas 逻辑坐标系 1024 x 1024
   ========================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------
   * 常量
   * ------------------------------------------------------- */
  const SVG_NS   = 'http://www.w3.org/2000/svg';
  const MIN_SCALE = 0.12;
  const MAX_SCALE = 8;
  /** 浏览器端会话缓存：仅本地服务在线期间有效，关闭服务即清除 */
  const CACHE_PREFIX = 'cs2-tactics-board::';
  const CACHE_INSTANCE_KEY = CACHE_PREFIX + 'instance';
  const STORE_KEY = CACHE_PREFIX + 'current';
  const HEARTBEAT_MS = 1600;
  const PLACE_TOOLS = ['player', 'smoke', 'flash', 'he', 'fire', 'decoy', 'c4'];
  const UTIL_ICONS = ['smoke', 'flash', 'he', 'fire', 'c4'];
  /** 道具/炸弹图标在 1024 逻辑坐标下的可调尺寸范围 */
  const MIN_ICON_SIZE = 16;
  const MAX_ICON_SIZE = 420;
  const SCALE_STEP = 1.15;
  /** 默认绘图颜色：红色 */
  const DEFAULT_DRAW_COLOR = '#E04B4B';
  /** 队伍显示名 */
  const TEAM_LABEL = { ct: 'CT', t: 'T' };

  /* ---------------------------------------------------------
   * 状态
   * ------------------------------------------------------- */
  const state = {
    mapId: DEFAULT_MAP,
    view: { x: 0, y: 0, scale: 1 },
    tool: 'move',
    color: DEFAULT_DRAW_COLOR,
    width: 3,
    entities: [],
    drawings: [],
    selectedId: null,
    pending: null,        // 待放置对象（点击调色板后）
    seq: 1,
    history: [],
    hIndex: -1
  };

  const stage      = document.getElementById('stage');
  const viewport   = document.getElementById('viewport');
  const board      = document.getElementById('board');
  const boardRadar = document.getElementById('boardRadar');
  const layerDraw  = document.getElementById('layerDraw');
  const layerEntity = document.getElementById('layerEntity');
  const appEl      = document.getElementById('app');
  const contextMenu = document.getElementById('contextMenu');
  const toastEl    = document.getElementById('toast');
  const stageHint  = document.getElementById('stageHint');

  let svg = null;
  let userZoomed  = false;   // 用户是否手动调整过缩放
  let dragState   = null;    // 指针交互状态

  /* ---------------------------------------------------------
   * 工具函数
   * ------------------------------------------------------- */
  const uid = (p) => (p || 'id') + '-' + (state.seq++) + '-' + Math.random().toString(36).slice(2, 7);

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    requestAnimationFrame(() => toastEl.classList.add('show'));
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
      toastEl.classList.remove('show');
      setTimeout(() => { toastEl.hidden = true; }, 220);
    }, 1900);
  }

  function setHint(text) {
    if (text) {
      stageHint.textContent = text;
      stageHint.hidden = false;
    } else {
      stageHint.hidden = true;
    }
  }

  function el(tag, cls, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  /* ---------------------------------------------------------
   * 视图变换
   * ------------------------------------------------------- */
  function applyView() {
    const v = state.view;
    board.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
    board.dataset.zoom = String(v.scale);
    // 所有队员 / 道具图标都是 .board 的后代节点，会随 board 的 scale 一起放大缩小，
    // 因此滚轮缩放、+/− 按钮与重置视图都会让图标按当前缩放比例自动调整屏幕尺寸。
    document.getElementById('hudZoom').textContent = Math.round(v.scale * 100) + '%';
  }

  function fitView(animate) {
    const rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = 40;
    const scale = Math.min(
      (rect.width  - pad * 2) / BOARD_SIZE,
      (rect.height - pad * 2) / BOARD_SIZE
    );
    const s = clamp(scale, MIN_SCALE, MAX_SCALE);
    state.view.scale = s;
    state.view.x = (rect.width  - BOARD_SIZE * s) / 2;
    state.view.y = (rect.height - BOARD_SIZE * s) / 2;
    applyView();
  }

  function zoomAt(clientX, clientY, factor) {
    const v = state.view;
    const rect = viewport.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const next = clamp(v.scale * factor, MIN_SCALE, MAX_SCALE);
    const k = next / v.scale;
    v.x = px - (px - v.x) * k;
    v.y = py - (py - v.y) * k;
    v.scale = next;
    userZoomed = true;
    applyView();
  }

  function screenToBoard(clientX, clientY) {
    const rect = viewport.getBoundingClientRect();
    const v = state.view;
    return {
      x: (clientX - rect.left - v.x) / v.scale,
      y: (clientY - rect.top  - v.y) / v.scale
    };
  }

  /* ---------------------------------------------------------
   * 历史记录（撤销 / 重做）
   * ------------------------------------------------------- */
  function snapshot() {
    return {
      version: 2,
      mapId: state.mapId,
      entities: state.entities.map(e => Object.assign({}, e)),
      drawings: state.drawings.map(d => Object.assign({}, d)),
      selectedId: state.selectedId
    };
  }

  function applySnapshot(snap) {
    const mapId = snap.mapId || state.mapId;
    if (mapId !== state.mapId) {
      state.mapId = mapId;
      loadMapImage(mapId);
      syncMapUI();
    }
    state.entities = (snap.entities || []).map(e => Object.assign({}, e));
    state.drawings = (snap.drawings || []).map(d => Object.assign({}, d));
    state.selectedId = snap.selectedId || null;
    renderEntities();
    renderDrawings();
    updateHud();
  }

  function commit() {
    const snap = snapshot();
    state.history = state.history.slice(0, state.hIndex + 1);
    state.history.push(snap);
    if (state.history.length > 80) state.history.shift();
    state.hIndex = state.history.length - 1;
    updateHistoryButtons();
    persistLocal();
  }

  function undo() {
    if (state.hIndex <= 0) return;
    state.hIndex--;
    applySnapshot(state.history[state.hIndex]);
    updateHistoryButtons();
    persistLocal();
  }

  function redo() {
    if (state.hIndex >= state.history.length - 1) return;
    state.hIndex++;
    applySnapshot(state.history[state.hIndex]);
    updateHistoryButtons();
    persistLocal();
  }

  /**
   * 鼠标右键点击地图（非对象区域，包含雷达图和笔迹）撤回上一步。
   * 右键点在队员/道具上仍打开对象菜单，不触发撤回。
   */
  function undoByRightClick() {
    hideContextMenu();
    if (state.hIndex <= 0) {
      toast('没有可撤回的操作');
      return;
    }
    undo();
    toast('已撤回上一步');
  }

  function updateHistoryButtons() {
    document.getElementById('btnUndo').disabled = state.hIndex <= 0;
    document.getElementById('btnRedo').disabled = state.hIndex >= state.history.length - 1;
  }

  /* ---------------------------------------------------------
   * 地图
   * ------------------------------------------------------- */
  function loadMapImage(mapId) {
    const map = getMap(mapId);
    board.classList.add('loading');
    boardRadar.classList.remove('failed');
    boardRadar.onload = () => board.classList.remove('loading');
    boardRadar.onerror = () => {
      board.classList.remove('loading');
      boardRadar.classList.add('failed');
      toast('雷达图加载失败：' + map.img);
    };
    boardRadar.src = map.img;
    boardRadar.alt = map.name + ' 雷达图';
  }

  /**
   * 切换地图：清空当前地图上的全部对象、笔迹、选中/待放置状态和撤销历史，
   * 然后加载新地图并从空白画布开始。切换地图本身不可撤销回上一张图的内容。
   * @returns {boolean} 是否真的切换了地图
   */
  function switchMap(mapId) {
    if (state.mapId === mapId) return false;
    hideContextMenu();
    dragState = null;
    state.mapId = mapId;
    state.entities = [];
    state.drawings = [];
    state.selectedId = null;
    state.pending = null;
    state.tool = 'move';
    state.history = [];
    state.hIndex = -1;
    loadMapImage(mapId);
    syncMapUI();
    setTool('move');          // 清掉工具 / 道具按钮的高亮和待放置提示
    renderEntities();
    renderDrawings();
    userZoomed = false;
    fitView();
    // 历史从「新地图的空白画布」重新开始，撤销不会把上一张图的内容带回来
    state.history = [snapshot()];
    state.hIndex = 0;
    updateHistoryButtons();
    updateHud();
    persistLocal();
    return true;
  }

  /* ---------------------------------------------------------
   * 侧栏渲染
   * ------------------------------------------------------- */
  let dragMapId = null;

  function clearDropMarks() {
    document.querySelectorAll('#mapGrid .map-item').forEach(n => {
      n.classList.remove('drop-before', 'drop-after', 'dragging');
    });
  }

  /** 按用户自定义顺序渲染地图网格（可拖动调整顺序） */
  function buildMapGrid() {
    const grid = document.getElementById('mapGrid');
    grid.innerHTML = '';
    orderedMaps().forEach(map => {
      const btn = el('button', 'map-item', {
        type: 'button',
        title: map.name + ' · ' + map.en + '（可拖动排序）',
        draggable: 'true'
      });
      btn.dataset.mapId = map.id;
      const img = el('img', null, { src: map.img, alt: map.name, loading: 'lazy' });
      const span = el('span');
      span.textContent = map.name;
      btn.append(img, span);

      btn.addEventListener('click', () => {
        if (!switchMap(map.id)) return;
        toast('已切换到 ' + map.name + '，已清空画面');
      });

      // ---- 拖动排序 ----
      btn.addEventListener('dragstart', (ev) => {
        dragMapId = map.id;
        btn.classList.add('dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          try { ev.dataTransfer.setData('text/plain', map.id); } catch (e) { /* 忽略 */ }
        }
      });

      btn.addEventListener('dragover', (ev) => {
        if (!dragMapId || dragMapId === map.id) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        const r = btn.getBoundingClientRect();
        const after = ev.clientX > r.left + r.width / 2;
        btn.classList.toggle('drop-after', after);
        btn.classList.toggle('drop-before', !after);
      });

      btn.addEventListener('dragleave', () => {
        btn.classList.remove('drop-before', 'drop-after');
      });

      btn.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const r = btn.getBoundingClientRect();
        const after = ev.clientX > r.left + r.width / 2;
        const from = dragMapId;
        dragMapId = null;
        if (!from || from === map.id) { clearDropMarks(); return; }
        if (moveMap(from, map.id, after)) {
          buildMapGrid();
          syncMapUI();
          toast('地图顺序已保存');
        }
        clearDropMarks();
      });

      btn.addEventListener('dragend', () => {
        dragMapId = null;
        clearDropMarks();
      });

      grid.appendChild(btn);
    });
  }

  function syncMapUI() {
    document.querySelectorAll('#mapGrid .map-item').forEach(node => {
      node.classList.toggle('active', node.dataset.mapId === state.mapId);
    });
  }

  function buildToolGrid() {
    const grid = document.getElementById('toolGrid');
    grid.innerHTML = '';
    TOOLS.forEach(tool => {
      const btn = el('button', 'tool-item', { type: 'button', 'data-tool': tool.id, title: tool.label });
      const icon = document.createElementNS(SVG_NS, 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.innerHTML = tool.svg;
      const label = el('span');
      label.textContent = tool.label;
      btn.append(icon, label);
      btn.addEventListener('click', () => setTool(tool.id));
      grid.appendChild(btn);
    });
  }

  function setTool(toolId) {
    state.tool = toolId;
    if (toolId !== 'move') state.pending = null;
    document.querySelectorAll('#toolGrid .tool-item').forEach(n => {
      n.classList.toggle('active', n.dataset.tool === toolId);
    });
    document.querySelectorAll('.entity-item').forEach(n => n.classList.remove('active'));
    viewport.className = 'viewport' + (toolId === 'move' ? '' : ' drawing');
    updateHud();
    if (toolId !== 'move' && toolId !== 'erase') {
      const t = TOOLS.find(x => x.id === toolId);
      setHint('工具：' + (t ? t.label : toolId) + ' —— 在地图上按住并拖动');
    } else {
      setHint('');
    }
  }

  function buildColorGrid() {
    const grid = document.getElementById('colorGrid');
    grid.innerHTML = '';
    COLORS.forEach(c => {
      const btn = el('button', 'color-item', { type: 'button', title: c.label });
      btn.style.background = c.value;
      btn.dataset.color = c.value;
      btn.addEventListener('click', () => {
        state.color = c.value;
        document.querySelectorAll('#colorGrid .color-item').forEach(n => {
          n.classList.toggle('active', n.dataset.color === c.value);
        });
      });
      grid.appendChild(btn);
    });
    const active = grid.querySelector('.color-item[data-color="' + state.color + '"]');
    if (active) active.classList.add('active');
  }

  function buildEntityGrids() {
    const teamGrid = document.getElementById('teamGrid');
    const utilGrid = document.getElementById('utilGrid');
    teamGrid.innerHTML = '';
    utilGrid.innerHTML = '';

    // 队员：只有一个 CT 和一个 T；点击一次直接在当前地图的出生位添加一人
    TEAM_ITEMS.forEach(item => {
      const name = TEAM_LABEL[item.team];
      const btn = el('button', 'entity-item team ' + item.team, {
        type: 'button',
        title: '添加 ' + name + ' 队员：在当前地图的 ' + name + ' 出生位添加（每队最多 ' + TEAM_LIMIT + ' 人）'
      });
      const mini = el('span', 'mini-player');
      mini.textContent = name;
      btn.appendChild(mini);
      bindTeamPalette(btn, item);
      teamGrid.appendChild(btn);
    });

    UTIL_ITEMS.forEach(item => {
      const btn = el('button', 'entity-item util', { type: 'button', title: item.label });
      const img = el('img', null, { src: item.icon, alt: item.label, draggable: 'false' });
      btn.appendChild(img);
      bindPalette(btn, { type: item.type });
      utilGrid.appendChild(btn);
    });
  }

  /** 队员按钮：点击一次 → 直接在出生位添加；也支持拖到地图（仍然按出生位添加，不算手动落点） */
  function bindTeamPalette(btn, item) {
    btn.addEventListener('click', () => { addPlayerAtSpawn(item.team); });
    btn.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/plain', JSON.stringify({ type: 'player', team: item.team }));
      ev.dataTransfer.effectAllowed = 'copy';
    });
  }

  /** 道具按钮：点击进入待放置状态，再点地图落点；再次点击同一图标取消 */
  function bindPalette(btn, descriptor) {
    btn.addEventListener('click', () => {
      const isSame = state.pending && state.pending.type === descriptor.type;
      document.querySelectorAll('.entity-item').forEach(n => n.classList.remove('active'));
      if (isSame) {
        state.pending = null;
        viewport.className = 'viewport' + (state.tool === 'move' ? '' : ' drawing');
        setHint('');
        updateHud();
        return;
      }
      state.pending = descriptor;
      state.selectedId = null;
      renderEntities();
      btn.classList.add('active');
      viewport.className = 'viewport placeable';
      const label = (ICON_BY_TYPE[descriptor.type] || {}).label || descriptor.type;
      setHint('点击地图放置：' + label + '（再次点击该图标可取消）');
      updateHud();
    });

    // 支持直接拖拽到地图
    btn.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/plain', JSON.stringify(descriptor));
      ev.dataTransfer.effectAllowed = 'copy';
    });
  }

  /* ---------------------------------------------------------
   * 队员：出生位添加、队形与人数上限
   * ------------------------------------------------------- */
  function countTeamPlayers(team) {
    return state.entities.reduce((n, e) =>
      n + (e.kind === 'player' && e.team === team ? 1 : 0), 0);
  }

  /** 取该队当前可用的最小编号（1..5），写进存档里的 index 字段 */
  function nextPlayerIndex(team) {
    const used = new Set(state.entities
      .filter(e => e.kind === 'player' && e.team === team)
      .map(e => e.index));
    for (let i = 1; i <= TEAM_LIMIT; i++) {
      if (!used.has(i)) return i;
    }
    return countTeamPlayers(team) + 1;
  }

  /** 取消待放置状态（例如刚点过道具还没落点时，又点了队员按钮） */
  function clearPendingPlacement() {
    if (!state.pending) return;
    state.pending = null;
    document.querySelectorAll('.entity-item').forEach(n => n.classList.remove('active'));
    viewport.className = 'viewport' + (state.tool === 'move' ? '' : ' drawing');
    setHint('');
  }

  /**
   * 在雷达图的绿色出生框里排 5 人队形。
   *  - 框够排 3 列时用 3 + 2 两排（上 3 下 2，下排与上排错开半个间距）；
   *  - 框较窄排不下 3 列时（如炼狱小镇、荒漠迷城 T 出生位）用 2 + 2 + 1（两列三排）。
   * 间距按图标直径和出生框宽高自动收紧，保证 5 个圆标全部落在出生框内且互不重叠。
   */
  function spawnSlotOffsets(w, h, d) {
    const W = Math.max(0, w - d);   // 圆心可活动的横向范围
    const H = Math.max(0, h - d);   // 圆心可活动的纵向范围
    // 方案 A：3 + 2
    const gap3 = Math.min(W / 2, d * 1.1);
    if (gap3 >= d - 1e-6) {
      const needDy = Math.sqrt(Math.max(0, d * d - (gap3 * gap3) / 4));
      if (H + 1e-6 >= needDy) {
        const dy = Math.min(H, Math.max(needDy, d * 1.05));
        return [
          [-gap3, -dy / 2], [0, -dy / 2], [gap3, -dy / 2],
          [-gap3 / 2, dy / 2], [gap3 / 2, dy / 2]
        ];
      }
    }
    // 方案 B：2 + 2 + 1
    const gapX = Math.min(W, Math.max(d, d * 1.08));
    const gapY = Math.min(H / 2, d * 1.08);
    if (W >= d - 1e-6 && H >= 2 * d - 1e-6) {
      return [
        [-gapX / 2, -gapY], [gapX / 2, -gapY],
        [-gapX / 2, 0], [gapX / 2, 0],
        [0, gapY]
      ];
    }
    // 兜底：出生框比图标还小时，把 3 + 2 压缩进框内
    const sx = Math.min(1, W / (2 * d || 1));
    const sy = Math.min(1, H / (2 * d || 1));
    return [
      [-d * sx, -d * sy], [0, -d * sy], [d * sx, -d * sy],
      [-d * sx / 2, d * sy], [d * sx / 2, d * sy]
    ];
  }

  /**
   * 计算当前地图某队第 index 个队员的站位：
   * 以雷达图上的绿色出生框中心为基准（nudgeX / nudgeY 用于不规则框内微调），
   * 按出生框宽高与当前图标尺寸排成 3 + 2 或 2 + 2 + 1 队形，
   * 保证 5 人都在绿框内、互不重叠，且连点 5 次顺序稳定。
   */
  function spawnSlotPosition(mapId, team, index, size) {
    const area = getSpawnArea(mapId, team);
    const slot = clamp((index || 1) - 1, 0, TEAM_LIMIT - 1);
    const w = area.w || BOARD_SIZE * 0.2;
    const h = area.h || BOARD_SIZE * 0.2;
    const offsets = spawnSlotOffsets(w, h, size);
    const off = offsets[slot] || [0, 0];
    return {
      x: clamp(area.x + (area.nudgeX || 0) + off[0], 8, BOARD_SIZE - 8),
      y: clamp(area.y + (area.nudgeY || 0) + off[1], 8, BOARD_SIZE - 8)
    };
  }

  /**
   * 点击 CT / T：直接在当前地图对应的出生位添加一名队员。
   * 每队最多 TEAM_LIMIT（5）人；达到 5 人时提示「人员已满」，继续点击也不会再添加。
   */
  function addPlayerAtSpawn(team) {
    const name = TEAM_LABEL[team] || String(team || '').toUpperCase();
    const count = countTeamPlayers(team);
    if (count >= TEAM_LIMIT) {
      toast(name + ' 人员已满（每队最多 ' + TEAM_LIMIT + ' 人）');
      return null;
    }
    const item = TEAM_ITEMS.find(t => t.team === team);
    if (!item) return null;
    clearPendingPlacement();
    const index = nextPlayerIndex(team);
    const size = getInitialIconSize(state.mapId, 'player');
    const pos = spawnSlotPosition(state.mapId, team, index, size);
    const e = createEntity({ type: 'player', team: item.team, color: item.color, index }, pos.x, pos.y);
    state.entities.push(e);
    state.selectedId = e.id;
    renderEntities();
    commit();
    updateHud();
    if (count + 1 >= TEAM_LIMIT) {
      toast(name + ' 人员已满（' + TEAM_LIMIT + '/' + TEAM_LIMIT + '）');
    }
    return e;
  }

  /* ---------------------------------------------------------
   * 对象创建
   * ------------------------------------------------------- */
  function createEntity(descriptor, x, y) {
    const mapId = state.mapId;
    if (descriptor.type === 'player') {
      return {
        id: uid('p'),
        kind: 'player',
        team: descriptor.team,
        color: descriptor.color,
        index: descriptor.index,
        x, y,
        size: getInitialIconSize(mapId, 'player'),
        rot: 0
      };
    }
    return {
      id: uid('u'),
      kind: descriptor.type,
      team: null,
      color: null,
      index: null,
      x, y,
      size: getInitialIconSize(mapId, descriptor.type),
      rot: 0
    };
  }

  function addEntityAt(descriptor, x, y) {
    const e = createEntity(descriptor, x, y);
    state.entities.push(e);
    state.selectedId = e.id;
    renderEntities();
    commit();
    updateHud();
    return e;
  }

  /* ---------------------------------------------------------
   * 渲染：队员与道具对象
   * ------------------------------------------------------- */
  function renderEntities() {
    layerEntity.innerHTML = '';
    state.entities.forEach(e => layerEntity.appendChild(buildEntityNode(e)));
  }

  function buildEntityNode(e) {
    const node = el('div', 'entity ' + (e.kind === 'player' ? 'player' : 'util'));
    node.dataset.id = e.id;
    node.style.left = (e.x - e.size / 2) + 'px';
    node.style.top  = (e.y - e.size / 2) + 'px';
    node.style.width  = e.size + 'px';
    node.style.height = e.size + 'px';

    if (e.kind === 'player') {
      node.classList.add(e.team);
      node.style.color = e.color;
      node.style.setProperty('--tok', e.size + 'px');
      const token = el('div', 'token');
      token.textContent = playerLabel(e);
      node.appendChild(token);
    } else {
      // 道具/炸弹整体旋转（旋转的是图标本身）
      node.style.transform = 'rotate(' + (e.rot || 0) + 'deg)';
      const icon = ICON_BY_TYPE[e.kind];
      node.style.color = '#FFFFFF';
      const img = el('img', null, { src: icon.icon, alt: icon.label, draggable: 'false' });
      // 道具/炸弹：选中后可拖动右下角把手自由缩放
      const handle = el('div', 'resize-handle', { title: '拖动调整大小' });
      handle.dataset.resizeFor = e.id;
      node.append(img, handle);
    }

    if (state.selectedId === e.id) node.classList.add('selected');
    return node;
  }

  /** 队员标记中间的队伍文字：蓝色圈为 CT，黄色圈为 T */
  function playerLabel(e) {
    return (e.team === 'ct' || e.color === '#8AACDF') ? 'CT' : 'T';
  }

  /** 只更新单个对象节点的位置与尺寸（拖动/缩放时避免整层重渲染） */
  function updateEntityNode(e) {
    const node = layerEntity.querySelector(`.entity[data-id="${e.id}"]`);
    if (!node) return;
    node.style.left = (e.x - e.size / 2) + 'px';
    node.style.top  = (e.y - e.size / 2) + 'px';
    node.style.width  = e.size + 'px';
    node.style.height = e.size + 'px';
    node.style.setProperty('--tok', e.size + 'px');
  }

  /* ---------------------------------------------------------
   * 渲染：绘图
   * ------------------------------------------------------- */
  function ensureSvg() {
    if (svg) return svg;
    layerDraw.innerHTML = '';
    svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + BOARD_SIZE + ' ' + BOARD_SIZE);
    svg.setAttribute('preserveAspectRatio', 'none');
    layerDraw.appendChild(svg);
    return svg;
  }

  function renderDrawings(live) {
    const root = ensureSvg();
    root.innerHTML = '';
    state.drawings.forEach(d => root.appendChild(buildDrawNode(d)));
    if (live) root.appendChild(buildDrawNode(live, true));
  }

  function buildDrawNode(d, isLive) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'draw-node' + (isLive ? ' dim' : ''));
    g.dataset.id = d.id;
    const common = {
      stroke: d.color,
      'stroke-width': d.width,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      fill: 'none'
    };

    let node;
    if (d.tool === 'pen') {
      node = document.createElementNS(SVG_NS, 'path');
      node.setAttribute('d', d.d || '');
      apply(node, common);
      // 箭头笔迹（可选）——暂不使用
    } else if (d.tool === 'line') {
      node = document.createElementNS(SVG_NS, 'line');
      node.setAttribute('x1', d.x1); node.setAttribute('y1', d.y1);
      node.setAttribute('x2', d.x2); node.setAttribute('y2', d.y2);
      apply(node, common);
    } else if (d.tool === 'arrow') {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', d.x1); line.setAttribute('y1', d.y1);
      line.setAttribute('x2', d.x2); line.setAttribute('y2', d.y2);
      apply(line, common);
      const head = document.createElementNS(SVG_NS, 'path');
      head.setAttribute('d', arrowHead(d.x1, d.y1, d.x2, d.y2, d.width));
      apply(head, Object.assign({}, common, { fill: d.color }));
      g.append(line, head);
      return g;
    } else if (d.tool === 'rect') {
      node = document.createElementNS(SVG_NS, 'rect');
      const x = Math.min(d.x1, d.x2), y = Math.min(d.y1, d.y2);
      node.setAttribute('x', x);
      node.setAttribute('y', y);
      node.setAttribute('width', Math.abs(d.x2 - d.x1));
      node.setAttribute('height', Math.abs(d.y2 - d.y1));
      apply(node, common);
    } else if (d.tool === 'circle') {
      node = document.createElementNS(SVG_NS, 'ellipse');
      const cx = (d.x1 + d.x2) / 2, cy = (d.y1 + d.y2) / 2;
      node.setAttribute('cx', cx);
      node.setAttribute('cy', cy);
      node.setAttribute('rx', Math.abs(d.x2 - d.x1) / 2);
      node.setAttribute('ry', Math.abs(d.y2 - d.y1) / 2);
      apply(node, common);
    } else if (d.tool === 'text') {
      node = document.createElementNS(SVG_NS, 'text');
      node.setAttribute('x', d.x1);
      node.setAttribute('y', d.y1);
      node.setAttribute('fill', d.color);
      node.setAttribute('font-size', Math.max(14, d.width * 7));
      node.setAttribute('font-family', 'Manrope, PingFang SC, Microsoft YaHei, sans-serif');
      node.setAttribute('font-weight', '700');
      node.setAttribute('paint-order', 'stroke');
      node.setAttribute('stroke', 'rgba(0,0,0,.55)');
      node.setAttribute('stroke-width', Math.max(2, d.width * 1.4));
      node.setAttribute('stroke-linejoin', 'round');
      node.textContent = d.text || '';
      g.appendChild(node);
      return g;
    }
    if (node) g.appendChild(node);
    return g;
  }

  function apply(node, attrs) {
    for (const k in attrs) node.setAttribute(k, attrs[k]);
  }

  function arrowHead(x1, y1, x2, y2, w) {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = clamp(w * 3.4, 12, 40);
    const spread = Math.PI / 7;
    const p1x = x2 - len * Math.cos(ang - spread);
    const p1y = y2 - len * Math.sin(ang - spread);
    const p2x = x2 - len * Math.cos(ang + spread);
    const p2y = y2 - len * Math.sin(ang + spread);
    return `M${x2},${y2} L${p1x},${p1y} L${p2x},${p2y} Z`;
  }

  /* ---------------------------------------------------------
   * HUD
   * ------------------------------------------------------- */
  function updateHud() {
    const tool = TOOLS.find(t => t.id === state.tool);
    let mode = tool ? tool.label : state.tool;
    if (state.pending) mode = '放置中…';
    document.getElementById('hudMode').textContent = '工具：' + mode;
    document.getElementById('hudCount').textContent =
      '对象：' + state.entities.length + ' ｜ 笔迹：' + state.drawings.length;
    document.getElementById('widthValue').textContent = state.width + ' px';
  }

  /* ---------------------------------------------------------
   * 指针交互
   * ------------------------------------------------------- */
  function onPointerDown(ev) {
    hideContextMenu();

    // 中键 → 平移；move 工具在空白处也平移（不使用键盘）
    const hitEntity = ev.target.closest('.entity');
    const isPan = ev.button === 1 ||
                  (ev.button === 0 && state.tool === 'move' && !hitEntity);
    if (window.__CS2_DEBUG__) {
      window.__CS2_DEBUG__.lastPanDecision = {
        button: ev.button, tool: state.tool,
        pending: !!state.pending, hit: hitEntity ? hitEntity.dataset.id : null,
        isPan: isPan, target: ev.target.tagName + '.' + (ev.target.className || '')
      };
    }
    if (isPan && !state.pending && state.tool === 'move') {
      ev.preventDefault();
      viewport.classList.add('panning');
      dragState = {
        mode: 'pan',
        startX: ev.clientX,
        startY: ev.clientY,
        origin: { x: state.view.x, y: state.view.y },
        pointerId: ev.pointerId,
        moved: false,
        fromMoveTool: ev.button === 0 && state.tool === 'move'
      };
      try { viewport.setPointerCapture(ev.pointerId); } catch (err) { /* noop */ }
      return;
    }

    if (ev.button !== 0) return;

    const target = ev.target.closest('.entity');
    const pt = screenToBoard(ev.clientX, ev.clientY);

    // 放置待放置对象
    if (state.pending) {
      ev.preventDefault();
      addEntityAt(state.pending, pt.x, pt.y);
      setHint('');
      viewport.className = 'viewport' + (state.tool === 'move' ? '' : ' drawing');
      state.pending = null;
      document.querySelectorAll('.entity-item').forEach(n => n.classList.remove('active'));
      return;
    }

    // 橡皮擦
    if (state.tool === 'erase') {
      if (target) {
        deleteEntity(target.dataset.id);
      } else {
        eraseDrawingAt(pt);
      }
      return;
    }

    // 拖动缩放把手：自由改变道具/炸弹图标大小
    const handle = ev.target.closest('.resize-handle');
    if (handle) {
      const entity = state.entities.find(e => e.id === handle.dataset.resizeFor);
      if (!entity) return;
      ev.preventDefault();
      const center = screenToBoard(ev.clientX, ev.clientY);
      dragState = {
        mode: 'resize',
        id: entity.id,
        startSize: entity.size,
        startDist: Math.max(6, Math.hypot(center.x - entity.x, center.y - entity.y)),
        pointerId: ev.pointerId
      };
      handle.parentNode.classList.add('resizing');
      try { viewport.setPointerCapture(ev.pointerId); } catch (err) { /* noop */ }
      return;
    }

    // 移动已有对象
    if (target) {
      const id = target.dataset.id;
      const entity = state.entities.find(e => e.id === id);
      if (!entity) return;
      ev.preventDefault();
      state.selectedId = id;
      renderEntities();
      dragState = {
        mode: 'entity',
        id,
        startX: ev.clientX,
        startY: ev.clientY,
        origin: { x: entity.x, y: entity.y },
        moved: false,
        pointerId: ev.pointerId
      };
      try { viewport.setPointerCapture(ev.pointerId); } catch (err) { /* noop */ }
      updateHud();
      return;
    }

    // 文字工具
    if (state.tool === 'text') {
      const text = window.prompt('输入战术标注文字：', '');
      if (text && text.trim()) {
        state.drawings.push({
          id: uid('d'),
          tool: 'text',
          x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y,
          color: state.color,
          width: state.width,
          text: text.trim().slice(0, 60)
        });
        renderDrawings();
        commit();
        updateHud();
      }
      return;
    }

    // 绘图工具
    if (['pen', 'line', 'arrow', 'rect', 'circle'].includes(state.tool)) {
      ev.preventDefault();
      state.selectedId = null;
      renderEntities();
      const draft = {
        id: uid('d'),
        tool: state.tool,
        x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y,
        color: state.color,
        width: state.width,
        d: state.tool === 'pen' ? `M${pt.x.toFixed(1)},${pt.y.toFixed(1)}` : ''
      };
      dragState = { mode: 'draw', draft, pointerId: ev.pointerId };
      try { viewport.setPointerCapture(ev.pointerId); } catch (err) { /* noop */ }
      renderDrawings(draft);
      return;
    }

    // 空白处点击：取消选中
    state.selectedId = null;
    renderEntities();
  }

  function onPointerMove(ev) {
    if (!dragState) return;

    if (dragState.mode === 'pan') {
      const dx = ev.clientX - dragState.startX;
      const dy = ev.clientY - dragState.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragState.moved = true;
      state.view.x = dragState.origin.x + dx;
      state.view.y = dragState.origin.y + dy;
      applyView();
      return;
    }

    if (dragState.mode === 'entity') {
      const entity = state.entities.find(e => e.id === dragState.id);
      if (!entity) return;
      const dx = (ev.clientX - dragState.startX) / state.view.scale;
      const dy = (ev.clientY - dragState.startY) / state.view.scale;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) dragState.moved = true;
      entity.x = dragState.origin.x + dx;
      entity.y = dragState.origin.y + dy;
      updateEntityNode(entity);
      return;
    }

    if (dragState.mode === 'resize') {
      const entity = state.entities.find(e => e.id === dragState.id);
      if (!entity) return;
      const pt = screenToBoard(ev.clientX, ev.clientY);
      const dist = Math.max(4, Math.hypot(pt.x - entity.x, pt.y - entity.y));
      const next = dragState.startSize * (dist / dragState.startDist);
      entity.size = clamp(next, MIN_ICON_SIZE, MAX_ICON_SIZE);
      dragState.moved = true;
      updateEntityNode(entity);
      return;
    }

    if (dragState.mode === 'draw') {
      const pt = screenToBoard(ev.clientX, ev.clientY);
      const d = dragState.draft;
      d.x2 = pt.x;
      d.y2 = pt.y;
      if (d.tool === 'pen') {
        if (!dragState.lastPt ||
            Math.hypot(pt.x - dragState.lastPt.x, pt.y - dragState.lastPt.y) > 2.5) {
          d.d += ` L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
          dragState.lastPt = pt;
        }
      }
      renderDrawings(d);
      return;
    }
  }

  function onPointerUp(ev) {
    if (!dragState) return;
    const ds = dragState;
    dragState = null;
    viewport.classList.remove('panning');
    document.querySelectorAll('.entity.resizing').forEach(n => n.classList.remove('resizing'));
    try { viewport.releasePointerCapture(ds.pointerId); } catch (e) { /* noop */ }

    if (ds.mode === 'entity') {
      if (ds.moved) commit();
      return;
    }

    if (ds.mode === 'resize') {
      if (ds.moved) {
        commit();
        const entity = state.entities.find(e => e.id === ds.id);
        if (entity) {
          const icon = ICON_BY_TYPE[entity.kind];
          toast((icon ? icon.label : '图标') + ' 大小：' + Math.round(entity.size));
        }
      }
      return;
    }

    if (ds.mode === 'pan') {
      // 用「移动」工具在空白处轻点 → 取消选中
      if (!ds.moved && ds.fromMoveTool && state.selectedId) {
        state.selectedId = null;
        renderEntities();
      }
      return;
    }

    if (ds.mode === 'draw') {
      const d = ds.draft;
      const len = Math.hypot(d.x2 - d.x1, d.y2 - d.y1);
      const isDot = d.tool === 'pen' && (d.d || '').length < 12;
      if (d.tool === 'pen') {
        if (len > 2 || (d.d || '').split('L').length > 2) {
          state.drawings.push(d);
          commit();
        } else if (isDot) {
          // 单击点一个圆点
          d.d += ` L${(d.x1 + 0.6).toFixed(1)},${d.y1.toFixed(1)}`;
          state.drawings.push(d);
          commit();
        }
      } else if (len > 4) {
        state.drawings.push(d);
        commit();
      }
      renderDrawings();
      updateHud();
    }
  }

  function deleteEntity(id) {
    const i = state.entities.findIndex(e => e.id === id);
    if (i < 0) return;
    state.entities.splice(i, 1);
    if (state.selectedId === id) state.selectedId = null;
    renderEntities();
    commit();
    updateHud();
  }

  function eraseDrawingAt(pt) {
    // 从后往前找命中，用 SVG 元素的命中测试
    const nodes = Array.from(svg ? svg.querySelectorAll('.draw-node') : []);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      const stroke = node.querySelector('path, line, rect, ellipse, text');
      if (!stroke) continue;
      // 扩大命中范围
      try {
        if (stroke.isPointInStroke && stroke.isPointInStroke(pt.x, pt.y)) {
          removeDrawing(node.dataset.id);
          return;
        }
      } catch (e) { /* noop */ }
      const bb = stroke.getBBox ? stroke.getBBox() : null;
      if (bb) {
        const pad = 12;
        if (pt.x >= bb.x - pad && pt.x <= bb.x + bb.width + pad &&
            pt.y >= bb.y - pad && pt.y <= bb.y + bb.height + pad) {
          removeDrawing(node.dataset.id);
          return;
        }
      }
    }
  }

  function removeDrawing(id) {
    const i = state.drawings.findIndex(d => d.id === id);
    if (i < 0) return;
    state.drawings.splice(i, 1);
    renderDrawings();
    commit();
    updateHud();
  }

  /* ---------------------------------------------------------
   * 右键菜单
   * ------------------------------------------------------- */
  function showContextMenu(ev, entityId) {
    state.selectedId = entityId;
    renderEntities();
    const entity = state.entities.find(e => e.id === entityId);
    const isUtil = !!entity && entity.kind !== 'player';
    // 旋转与放大/缩小只对道具有意义（队员是没有方向的圆标）
    contextMenu.querySelectorAll('.util-only').forEach(n => { n.hidden = !isUtil; });
    contextMenu.hidden = false;
    const rect = contextMenu.getBoundingClientRect();
    contextMenu.style.left = Math.min(ev.clientX, window.innerWidth - rect.width - 8) + 'px';
    contextMenu.style.top  = Math.min(ev.clientY, window.innerHeight - rect.height - 8) + 'px';
  }

  function hideContextMenu() { contextMenu.hidden = true; }

  contextMenu.addEventListener('click', (ev) => {
    const act = ev.target.dataset.act;
    if (!act) return;
    const id = state.selectedId;
    const entity = state.entities.find(e => e.id === id);
    hideContextMenu();
    if (!entity) return;

    if (act === 'rotate-cw')  entity.rot = (entity.rot || 0) + 15;
    if (act === 'rotate-ccw') entity.rot = (entity.rot || 0) - 15;
    if (act === 'scale-up' && entity.kind !== 'player') {
      entity.size = clamp(entity.size * SCALE_STEP, MIN_ICON_SIZE, MAX_ICON_SIZE);
    }
    if (act === 'scale-down' && entity.kind !== 'player') {
      entity.size = clamp(entity.size / SCALE_STEP, MIN_ICON_SIZE, MAX_ICON_SIZE);
    }
    if (act === 'duplicate') {
      // 复制队员同样受每队 5 人上限约束，避免绕过「人员已满」
      if (entity.kind === 'player' && countTeamPlayers(entity.team) >= TEAM_LIMIT) {
        toast((TEAM_LABEL[entity.team] || '队员') + ' 人员已满（每队最多 ' + TEAM_LIMIT + ' 人）');
        return;
      }
      const copy = Object.assign({}, entity, { id: uid(entity.kind === 'player' ? 'p' : 'u'), x: entity.x + 40, y: entity.y + 40 });
      if (entity.kind === 'player') copy.index = nextPlayerIndex(entity.team);
      state.entities.push(copy);
      state.selectedId = copy.id;
    }
    if (act === 'bring-front') {
      state.entities = state.entities.filter(e => e.id !== id).concat([entity]);
    }
    if (act === 'delete') {
      deleteEntity(id);
      return;
    }
    renderEntities();
    commit();
  });

  viewport.addEventListener('contextmenu', (ev) => {
    const target = ev.target.closest('.entity');
    ev.preventDefault();
    if (target) {
      showContextMenu(ev, target.dataset.id);
    } else {
      undoByRightClick();
    }
  });

  /* ---------------------------------------------------------
   * 拖拽放置
   * ------------------------------------------------------- */
  viewport.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer.types.includes('text/plain')) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'copy';
    }
  });

  viewport.addEventListener('drop', (ev) => {
    ev.preventDefault();
    let descriptor = null;
    try { descriptor = JSON.parse(ev.dataTransfer.getData('text/plain')); } catch (e) { /* noop */ }
    if (!descriptor || !descriptor.type) return;
    // 队员无论拖到哪里，都按「点击一次在出生位添加」的规则处理
    if (descriptor.type === 'player') {
      addPlayerAtSpawn(descriptor.team);
      return;
    }
    const pt = screenToBoard(ev.clientX, ev.clientY);
    addEntityAt(descriptor, pt.x, pt.y);
    state.pending = null;
    document.querySelectorAll('.entity-item').forEach(n => n.classList.remove('active'));
    setHint('');
  });

  /* ---------------------------------------------------------
   * 缩放（仅鼠标操作：滚轮缩放、中键/移动工具拖动平移）
   * 说明：本项目不提供键盘快捷键，所有操作都在界面上完成。
   * ------------------------------------------------------- */
  viewport.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(ev.clientX, ev.clientY, factor);
  }, { passive: false });

  /* ---------------------------------------------------------
   * 顶栏动作
   * ------------------------------------------------------- */
  function bindTopbar() {
    document.getElementById('btnUndo').addEventListener('click', undo);
    document.getElementById('btnRedo').addEventListener('click', redo);

    document.getElementById('btnClearAll').addEventListener('click', () => {
      if (!state.entities.length && !state.drawings.length) return;
      if (!window.confirm('确定要清空当前地图上的全部对象与笔迹吗？')) return;
      state.entities = [];
      state.drawings = [];
      state.selectedId = null;
      renderEntities();
      renderDrawings();
      commit();
      updateHud();
      toast('已清空');
    });

    document.getElementById('btnCollapse').addEventListener('click', () => {
      appEl.classList.toggle('collapsed');
      setTimeout(() => { if (!userZoomed) fitView(); }, 220);
    });

    document.getElementById('btnZoomIn').addEventListener('click', () => {
      const r = viewport.getBoundingClientRect();
      zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1.2);
    });
    document.getElementById('btnZoomOut').addEventListener('click', () => {
      const r = viewport.getBoundingClientRect();
      zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1 / 1.2);
    });
    document.getElementById('btnZoomReset').addEventListener('click', () => {
      userZoomed = false;
      fitView();
    });

    document.getElementById('widthRange').addEventListener('input', (ev) => {
      state.width = Number(ev.target.value);
      updateHud();
    });
  }

  /* ---------------------------------------------------------
   * 会话缓存与关闭服务时清除
   * 有本地服务时，画布只暂存在 localStorage 的「当前会话缓存」里（刷新不丢）；
   * 服务一旦关闭（收到服务端 shutdown 事件或心跳发现服务已不在），立即清空：
   *   localStorage 中所有 cs2-tactics-board:: 键、sessionStorage、Cache Storage。
   * 下次启动后若实例 ID 变了，也会先清除上次遗留的缓存，保证从空白画布开始。
   * ------------------------------------------------------- */
  let cacheEnabled = false;
  let cacheInstance = null;
  let cacheShutdownHandled = false;
  let heartbeatTimer = null;
  let persistTimer = null;
  let eventSource = null;
  window.__CS2_CACHE_ACTIVE__ = false;

  function clearAppCache() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(CACHE_PREFIX) === 0) keys.push(k);
      }
      keys.forEach((k) => localStorage.removeItem(k));
    } catch (e) { /* 存储不可用时忽略 */ }
    try { sessionStorage.clear(); } catch (e) { /* 忽略 */ }
    try {
      if (typeof caches !== 'undefined' && caches && typeof caches.keys === 'function') {
        caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).catch(() => {});
      }
    } catch (e) { /* 忽略 */ }
  }

  function persistLocal() {
    if (!cacheEnabled) return;
    try {
      const snap = snapshot();
      snap.view = { x: state.view.x, y: state.view.y, scale: state.view.scale };
      snap.tool = state.tool;
      snap.color = state.color;
      snap.width = state.width;
      localStorage.setItem(STORE_KEY, JSON.stringify(snap));
    } catch (e) { /* 存储不可用时静默忽略 */ }
  }

  function loadLocal() {
    if (!cacheEnabled) return false;
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return false;
      const snap = JSON.parse(raw);
      state.mapId = snap.mapId || DEFAULT_MAP;
      state.entities = (snap.entities || []).map(e => Object.assign({}, e));
      state.drawings = (snap.drawings || []).map(d => Object.assign({}, d));
      state.tool = snap.tool || 'move';
      state.color = snap.color || DEFAULT_DRAW_COLOR;
      state.width = snap.width || 3;
      loadMapImage(state.mapId);
      if (snap.view) {
        state.view = snap.view;
        userZoomed = true;
      }
      return true;
    } catch (e) { return false; }
  }

  /** 本地服务已关闭：停止缓存、清空浏览器存储，并提示用户 */
  function handleServerShutdown() {
    if (cacheShutdownHandled) return;
    cacheShutdownHandled = true;
    cacheEnabled = false;
    window.__CS2_CACHE_ACTIVE__ = false;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (persistTimer) { clearInterval(persistTimer); persistTimer = null; }
    if (eventSource) { try { eventSource.close(); } catch (e) { /* 忽略 */ } eventSource = null; }
    clearAppCache();
    toast('本地服务已关闭，浏览器缓存已清除');
  }

  /** 监听服务端关闭事件（SSE），并用实例心跳兜底（服务被直接结束进程时也能清除） */
  function startServerWatch() {
    if (!cacheEnabled) return;
    if (typeof EventSource === 'function') {
      try {
        eventSource = new EventSource('/__events');
        eventSource.addEventListener('shutdown', handleServerShutdown);
        eventSource.onerror = () => { /* 断线由心跳兜底 */ };
      } catch (e) { eventSource = null; }
    }
    let misses = 0;
    heartbeatTimer = setInterval(async () => {
      if (!cacheEnabled) return;
      let ok = false;
      try {
        const res = await fetch('/__session', { cache: 'no-store' });
        if (res.ok) {
          const info = await res.json();
          ok = !!info && info.instance === cacheInstance;
        }
      } catch (e) { ok = false; }
      if (!cacheEnabled) return;
      if (ok) { misses = 0; return; }
      misses++;
      if (misses >= 2) handleServerShutdown();
    }, HEARTBEAT_MS);
  }

  /**
   * 初始化会话：向本地服务要一个实例 ID。
   * - 同一服务会话内刷新页面：实例 ID 不变，保留并恢复当前画布缓存；
   * - 新启动的服务（实例 ID 变了）：先清掉上次的服务缓存，再开始本次会话；
   * - file:// 直接打开或服务异常：不启用任何缓存，并清掉旧键。
   */
  async function initCacheSession() {
    let instance = null;
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      try {
        const res = await fetch('/__session', { cache: 'no-store' });
        if (res.ok) {
          const info = await res.json();
          if (info && info.instance) instance = String(info.instance);
        }
      } catch (e) { instance = null; }
    }
    if (!instance) {
      cacheEnabled = false;
      window.__CS2_CACHE_ACTIVE__ = false;
      clearAppCache();
      return;
    }
    let prev = null;
    try { prev = localStorage.getItem(CACHE_INSTANCE_KEY); } catch (e) { prev = null; }
    if (prev !== instance) clearAppCache();
    try { localStorage.setItem(CACHE_INSTANCE_KEY, instance); } catch (e) { /* 忽略 */ }
    cacheInstance = instance;
    cacheEnabled = true;
    cacheShutdownHandled = false;
    window.__CS2_CACHE_ACTIVE__ = true;
  }

  /* ---------------------------------------------------------
   * 初始化
   * ------------------------------------------------------- */
  async function init() {
    // 先确认本地服务会话：同一会话刷新保留缓存，新会话/无服务先清旧缓存
    await initCacheSession();
    ensureSvg();
    buildMapGrid();
    buildToolGrid();
    buildColorGrid();
    buildEntityGrids();
    bindTopbar();

    const hadLocal = loadLocal();
    if (!hadLocal) loadMapImage(state.mapId);
    syncMapUI();
    setTool(state.tool || 'move');
    document.getElementById('colorGrid').querySelectorAll('.color-item').forEach(n => {
      n.classList.toggle('active', n.dataset.color === state.color);
    });
    document.getElementById('widthRange').value = state.width;

    renderEntities();
    renderDrawings();
    updateHud();

    // 初始视图
    fitView();
    if (!hadLocal) {
      state.history = [];
      state.hIndex = -1;
      commit();
    } else {
      state.history = [snapshot()];
      state.hIndex = 0;
      updateHistoryButtons();
    }

    setHint('选择左侧工具开始布置战术');
    setTimeout(() => setHint(''), 4200);

    // 事件
    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('pointermove', onPointerMove);
    viewport.addEventListener('pointerup', onPointerUp);
    viewport.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('pointerdown', (ev) => {
      if (!contextMenu.hidden && !contextMenu.contains(ev.target)) hideContextMenu();
    });
    document.addEventListener('click', (ev) => {
      if (!contextMenu.hidden && !contextMenu.contains(ev.target)) hideContextMenu();
    });

    // 视口尺寸变化
    if (window.ResizeObserver) {
      new ResizeObserver(() => { if (!userZoomed) fitView(); }).observe(viewport);
    } else {
      window.addEventListener('resize', () => { if (!userZoomed) fitView(); });
    }

    // 只有本地服务在线时才启用会话缓存，并监听服务关闭以清理缓存
    if (cacheEnabled) {
      window.addEventListener('beforeunload', persistLocal);
      persistTimer = setInterval(persistLocal, 20000);
      startServerWatch();
    }
  }

  function boot() {
    init().catch((err) => {
      console.error('初始化失败:', err);
      toast('初始化失败：' + (err && err.message || err));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 便于调试
  window.__CS2_BOARD__ = state;
  window.__CS2_DEBUG__ = {
    dragMode: () => (dragState ? dragState.mode : 'none'),
    drag: () => dragState,
    state: () => state,
    history: () => ({ index: state.hIndex, length: state.history.length }),
    render: () => { renderEntities(); renderDrawings(); },
    hud: () => updateHud(),
    mapOrder: () => getMapOrder().slice(),
    resetMapOrder: () => { resetMapOrder(); buildMapGrid(); syncMapUI(); },
    /** 当前地图按 2D 边界自动算出的各图标初始逻辑尺寸 */
    iconSizes: () => {
      const out = { player: getInitialIconSize(state.mapId, 'player') };
      UTIL_ITEMS.forEach(i => { out[i.type] = getInitialIconSize(state.mapId, i.type); });
      return out;
    },
    mapBounds: () => getMapBounds(state.mapId),
    spawnArea: (team) => getSpawnArea(state.mapId, team),
    teamCount: (team) => countTeamPlayers(team),
    /** 会话缓存状态，供自测检查服务关闭后是否已清理 */
    cache: () => ({
      enabled: cacheEnabled,
      instance: cacheInstance,
      shutdownHandled: cacheShutdownHandled,
      active: window.__CS2_CACHE_ACTIVE__ === true
    })
  };
})();
