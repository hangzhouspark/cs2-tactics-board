/**
 * maps.js —— 地图与图标注册表
 * 雷达图资源取自 scope.gg 战术板（CS2 官方雷达图），已本地化到 assets/ 目录。
 * 道具图标为项目自绘的矢量图（assets/icons/*.svg）：scope.gg 只提供柔和光晕
 * 风格的 PNG，放大后偏模糊，矢量图在任意缩放下都保持锐利。
 * 战术板坐标系：所有地图统一归一化到 1024 x 1024 的逻辑坐标空间，
 * 因此切换地图时对象坐标无需换算，雷达图按 1024 x 1024 铺满显示。
 */

const BOARD_SIZE = 1024;

/** 每队人数上限：一支队伍最多 5 名队员 */
const TEAM_LIMIT = 5;

/**
 * 地图列表（默认顺序，用户可在界面上拖动调整，顺序存于浏览器本地）
 *
 * bounds：雷达图里「非透明像素」的实际边界（已换算到 1024 逻辑坐标）。
 *   由 assets/maps/*.png 的 alpha 通道取包围盒后按 1024 / 图片边长换算得到，
 *   不是整张 1024 画布，而是 2D 地图真正画到的地方。
 * spawns：各队出生区域（同样为 1024 逻辑坐标），直接对齐雷达图上画出的绿色出生框。
 *   x / y 是绿色出生框的中心，w / h 是出生框外接矩形宽高。
 *   nudgeX / nudgeY（可选）：形状不规则的出生框（上/下边缘有缺口）里，把 5 人队形整体微调几像素，
 *   保证每个队员图标都落在可站立的地图区域内。
 *   其中 de_overpass 的 CT 出生位在 A 包点（雷达上没有绿框），取 BombsiteA 区域；
 *   de_train 雷达没有绿色出生框，取官方 TSpawn / CTSpawn 区域并按地图实际可站立范围修正。
 */
const MAPS = [
  {
    id: 'de_dust2', name: '炙热沙城 II', en: 'Dust II', img: 'assets/maps/de_dust2.png',
    bounds: { x: 53.76, y: 14.34, w: 920.58, h: 991.23 },
    spawns: {
      ct: { x: 624.6, y: 206.1, w: 106.5, h: 112.1 },
      t:  { x: 392.0, y: 916.5, w: 204.3, h: 93.2 }
    }
  },
  {
    id: 'de_mirage', name: '荒漠迷城', en: 'Mirage', img: 'assets/maps/de_mirage.png',
    bounds: { x: 77.31, y: 94.72, w: 912.90, h: 844.80 },
    spawns: {
      ct: { x: 295.9, y: 713.8, w: 117.7, h: 124.9, nudgeY: 4 },
      t:  { x: 901.9, y: 368.9, w: 74.2,  h: 109.0 }
    }
  },
  {
    id: 'de_inferno', name: '炼狱小镇', en: 'Inferno', img: 'assets/maps/de_inferno.png',
    bounds: { x: 69.63, y: 65.54, w: 903.68, h: 883.71 },
    spawns: {
      ct: { x: 917.0, y: 359.5, w: 58.4,  h: 141.3 },
      t:  { x: 100.3, y: 681.5, w: 59.3,  h: 118.8, nudgeX: 5, nudgeY: 6 }
    }
  },
  {
    id: 'de_nuke', name: '核子危机', en: 'Nuke', img: 'assets/maps/de_nuke.png',
    bounds: { x: 0.00, y: 0.00, w: 1009.15, h: 1024.00 },
    spawns: {
      ct: { x: 822.3, y: 651.0, w: 111.6, h: 57.8 },
      t:  { x: 192.2, y: 738.3, w: 100.9, h: 64.6 }
    }
  },
  {
    id: 'de_overpass', name: '死亡游乐园', en: 'Overpass', img: 'assets/maps/de_overpass.png',
    bounds: { x: 162.30, y: 19.46, w: 773.12, h: 1004.54 },
    spawns: {
      ct: { x: 473.4, y: 211.7, w: 271.3, h: 110.8 },
      t:  { x: 665.4, y: 953.6, w: 129.5, h: 129.6 }
    }
  },
  {
    id: 'de_ancient', name: '远古遗迹', en: 'Ancient', img: 'assets/maps/de_ancient.png',
    bounds: { x: 126.46, y: 76.29, w: 747.01, h: 861.18 },
    spawns: {
      ct: { x: 515.9, y: 156.9, w: 125.5, h: 160.3 },
      t:  { x: 496.1, y: 886.0, w: 102.4, h: 100.8 }
    }
  },
  {
    id: 'de_anubis', name: '阿努比斯', en: 'Anubis', img: 'assets/maps/de_anubis.png',
    bounds: { x: 152.06, y: 26.62, w: 734.72, h: 960.00 },
    spawns: {
      ct: { x: 430.1, y: 226.1, w: 153.6, h: 100.9 },
      t:  { x: 482.3, y: 925.2, w: 211.0, h: 91.2 }
    }
  },
  {
    id: 'de_vertigo', name: '殒命大厦', en: 'Vertigo', img: 'assets/maps/de_vertigo.png',
    bounds: { x: 53.17, y: 38.99, w: 943.66, h: 950.35 },
    spawns: {
      ct: { x: 403.7, y: 512.2, w: 87.4,  h: 89.4 },
      t:  { x: 274.4, y: 907.0, w: 132.7, h: 100.0 }
    }
  },
  {
    id: 'de_train', name: '列车停放站', en: 'Train', img: 'assets/maps/de_train.png',
    bounds: { x: 28.67, y: 68.61, w: 977.92, h: 887.81 },
    spawns: {
      ct: { x: 933.8, y: 777.6, w: 141.1, h: 254.7 },
      t:  { x: 195.0, y: 177.0, w: 340.0, h: 54.0 }
    }
  },
  {
    id: 'de_cache', name: '死城之谜', en: 'Cache', img: 'assets/maps/de_cache.png',
    bounds: { x: 30.72, y: 175.62, w: 935.94, h: 700.93 },
    spawns: {
      ct: { x: 90.2, y: 482.1, w: 114.7, h: 170.5 },
      t:  { x: 908.3, y: 596.5, w: 112.6, h: 149.5 }
    }
  }
];

/** 默认地图：炙热沙城 II（Dust II） */
const DEFAULT_MAP = 'de_dust2';

function getMap(id) {
  return MAPS.find(m => m.id === id) || MAPS.find(m => m.id === DEFAULT_MAP) || MAPS[0];
}

/** 地图 2D 实际边界（1024 逻辑坐标），用于按地图大小自动计算图标初始尺寸 */
function getMapBounds(mapId) {
  const map = getMap(mapId);
  return map.bounds || { x: 0, y: 0, w: BOARD_SIZE, h: BOARD_SIZE };
}

/** 地图参考边长：取 2D 实际边界外接矩形的几何平均，兼容横图与竖图 */
function getMapReferenceSize(mapId) {
  const b = getMapBounds(mapId);
  return Math.sqrt(Math.max(1, b.w * b.h));
}

/** 某张地图某一队的出生区域（x/y 为中心，w/h 为外接矩形），用于自动落位 */
function getSpawnArea(mapId, team) {
  const map = getMap(mapId);
  const key = team === 'ct' ? 'ct' : 't';
  const area = map.spawns && map.spawns[key];
  return area || { x: BOARD_SIZE / 2, y: BOARD_SIZE / 2, w: BOARD_SIZE * 0.2, h: BOARD_SIZE * 0.2 };
}

/* ---------------------------------------------------------
 * 图标初始尺寸：按当前地图 2D 边界自动计算
 *   initialSize = round(地图参考边长 × 比例)
 * 地图越大（实际可视范围越广），图标初始逻辑尺寸就越大；
 * 图标位于 .board 内，会随地图缩放一起放大 / 缩小。
 * ------------------------------------------------------- */
/**
 * 队员图标初始比例：参考边长的 3.0%（比旧版固定 46 逻辑像素更小，并随地图边界变化）。
 * 这个大小保证 5 名队员能完整排进各图的绿色出生框（含 Nuke、Inferno 等较窄的出生框），
 * 同时圆标里的 CT / T 文字仍清晰可读。
 */
const PLAYER_ICON_RATIO = 0.030;

/** 计算某个图标在当前地图上的初始逻辑尺寸（单位：1024 逻辑坐标） */
function getInitialIconSize(mapId, kind) {
  const ref = getMapReferenceSize(mapId);
  let ratio = PLAYER_ICON_RATIO;
  if (kind !== 'player') {
    const item = ICON_BY_TYPE[kind];
    ratio = item && item.sizeRatio ? item.sizeRatio : 0.038;
  }
  return Math.round(Math.max(16, Math.min(420, ref * ratio)));
}

/* ---------------------------------------------------------
 * 地图顺序（支持拖动排序；仅在有本地服务、会话缓存启用期间记住，服务关闭即清除）
 * ------------------------------------------------------- */
const MAP_ORDER_KEY = 'cs2-tactics-board::mapOrder';
let mapOrderCache = null;

function defaultMapOrder() {
  return MAPS.map(m => m.id);
}

/** 读取本地顺序：过滤失效 id，并补上新增的地图（放在末尾） */
function loadMapOrder() {
  let stored = [];
  try { stored = JSON.parse(localStorage.getItem(MAP_ORDER_KEY) || '[]'); } catch (e) { stored = []; }
  if (!Array.isArray(stored)) stored = [];
  const known = MAPS.map(m => m.id);
  const kept = stored.filter(id => known.indexOf(id) >= 0);
  const rest = known.filter(id => kept.indexOf(id) < 0);
  return kept.concat(rest);
}

function getMapOrder() {
  if (!mapOrderCache) mapOrderCache = loadMapOrder();
  return mapOrderCache;
}

/** 按用户自定义顺序返回地图对象数组 */
function orderedMaps() {
  const byId = {};
  MAPS.forEach(m => { byId[m.id] = m; });
  return getMapOrder().map(id => byId[id]).filter(Boolean);
}

/**
 * 把 dragId 移动到 targetId 之前/之后
 * @returns {boolean} 顺序是否真的发生变化
 */
function moveMap(dragId, targetId, placeAfter) {
  const order = getMapOrder().slice();
  if (dragId === targetId) return false;
  const from = order.indexOf(dragId);
  if (from < 0 || order.indexOf(targetId) < 0) return false;
  order.splice(from, 1);
  const to = order.indexOf(targetId);
  order.splice(placeAfter ? to + 1 : to, 0, dragId);
  const changed = order.join(',') !== getMapOrder().join(',');
  mapOrderCache = order;
  if (window.__CS2_CACHE_ACTIVE__ !== false) {
    try { localStorage.setItem(MAP_ORDER_KEY, JSON.stringify(order)); } catch (e) { /* 存储不可用则忽略 */ }
  }
  return changed;
}

/** 恢复默认顺序 */
function resetMapOrder() {
  mapOrderCache = defaultMapOrder();
  try { localStorage.removeItem(MAP_ORDER_KEY); } catch (e) { /* 忽略 */ }
  return mapOrderCache;
}

/** 可用绘图颜色（贴近 scope.gg 战术板配色） */
const COLORS = [
  { value: '#E3D085', label: '黄色' },
  { value: '#8AACDF', label: '队友蓝' },
  { value: '#FFFFFF', label: '白色' },
  { value: '#E04B4B', label: '红色（默认）' },
  { value: '#F08B3C', label: '燃烧橙' },
  { value: '#4FD1A5', label: '薄荷绿' },
  { value: '#B27BFF', label: '紫色' },
  { value: '#2B3038', label: '深灰' }
];

/** 绘图工具 */
const TOOLS = [
  { id: 'move',   label: '移动',   svg: '<path d="M12 3v18M3 12h18"/><path d="m12 3 3 3-3 3-3-3M12 21l3-3-3 3-3-3M3 12l3-3-3 3 3 3M21 12l-3-3 3 3-3 3"/>' },
  { id: 'pen',    label: '画笔',   svg: '<path d="M3 21c3 0 4-2 6-4l9-9-3-3-9 9c-2 2-4 3-4 6"/><path d="m14 5 3 3"/>' },
  { id: 'line',   label: '直线',   svg: '<path d="M4 20 20 4"/>' },
  { id: 'arrow',  label: '箭头',   svg: '<path d="M4 20 20 4"/><path d="M13 4h7v7"/>' },
  { id: 'rect',   label: '矩形',   svg: '<rect x="4" y="4" width="16" height="16" rx="1"/>' },
  { id: 'circle', label: '圆形',   svg: '<circle cx="12" cy="12" r="8"/>' },
  { id: 'text',   label: '文字',   svg: '<path d="M5 5h14M12 5v14M9 19h6"/>' },
  { id: 'erase',  label: '橡皮',   svg: '<path d="M4 16 14 6a2 2 0 0 1 3 0l3 3a2 2 0 0 1 0 3l-8 8H6z"/><path d="M20 20H9"/>' }
];

/**
 * 队员图标：只保留一个 CT 和一个 T。
 * 点击一次即可在当前地图对应的出生区域添加一名队员（每队最多 5 人）。
 */
const TEAM_ITEMS = [
  { type: 'player', team: 'ct', color: '#8AACDF', label: 'CT 队员' },
  { type: 'player', team: 't',  color: '#E3D085', label: 'T 队员' }
];

/**
 * 道具图标（自绘矢量图，viewBox 0 0 64 64）。
 * sizeRatio：初始逻辑尺寸占「地图参考边长」的比例，按当前地图 2D 边界自动换算；
 * 相比旧版固定 88 / 56 / 52 / 58 / 56 的初始尺寸明显缩小，且随地图缩放同步放大缩小。
 */
const UTIL_ITEMS = [
  { type: 'smoke', label: '烟雾弹', icon: 'assets/icons/smoke.svg', sizeRatio: 0.056 },
  { type: 'flash', label: '闪光弹', icon: 'assets/icons/flash.svg', sizeRatio: 0.038 },
  { type: 'he',    label: '手雷',   icon: 'assets/icons/he.svg',    sizeRatio: 0.036 },
  { type: 'fire',  label: '燃烧弹', icon: 'assets/icons/fire.svg',  sizeRatio: 0.040 },
  { type: 'c4',    label: 'C4 炸弹', icon: 'assets/icons/c4.svg',   sizeRatio: 0.038 }
];

/** 图标查找表 */
const ICON_BY_TYPE = Object.fromEntries(UTIL_ITEMS.map(i => [i.type, i]));
