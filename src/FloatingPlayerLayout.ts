/*
 * FloatingPlayer 的纯几何计算：默认窗口、视口约束、拖动吸附、八方向缩放与列表面板定位。
 * 不依赖 DOM/React，可在 Node 中直接单测。
 */
export type Rect = {x: number; y: number; w: number; h: number};
export type Viewport = {w: number; h: number};
export type Point = {x: number; y: number};
export type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export type ListPlacement = {mode: 'right' | 'left' | 'overlay' | 'hidden'; x: number; y: number; w: number; h: number};

export const LIST_W = 300;
export const LIST_GAP = 8;
export const MARGIN = 12;
export const SNAP = 14;
export const MIN_W = 360;
export const MIN_H = 240;
export const MINI_W = 352;
export const MINI_H = 64;

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

/* 迷你条：窄视口下宽度跟随视口收缩，避免超出屏幕。 */
export function miniSize(vp: Viewport) {
  return {
    w: Math.min(MINI_W, Math.max(180, vp.w - 16)),
    h: Math.min(MINI_H, Math.max(48, vp.h - 16)),
  };
}

export function clampMini(pos: Point, vp: Viewport): Point {
  const size = miniSize(vp);
  return {
    x: clamp(Math.round(pos.x), 0, Math.max(0, vp.w - size.w)),
    y: clamp(Math.round(pos.y), 0, Math.max(0, vp.h - size.h)),
  };
}

export function defaultMini(vp: Viewport): Point {
  const size = miniSize(vp);
  return {x: Math.max(0, vp.w - size.w - 16), y: Math.max(0, vp.h - size.h - 16)};
}

export function moveMini(start: Point, dx: number, dy: number, vp: Viewport): Point {
  const size = miniSize(vp);
  const maxX = Math.max(0, vp.w - size.w);
  const maxY = Math.max(0, vp.h - size.h);
  let x = start.x + dx;
  let y = start.y + dy;
  if (Math.abs(x) <= SNAP) x = 0;
  else if (maxX > 0 && Math.abs(x - maxX) <= SNAP) x = maxX;
  else x = clamp(x, 0, maxX);
  if (Math.abs(y) <= SNAP) y = 0;
  else if (maxY > 0 && Math.abs(y - maxY) <= SNAP) y = maxY;
  else y = clamp(y, 0, maxY);
  return {x: Math.round(x), y: Math.round(y)};
}

/* 列表打开且窗口 + 列表能同时放进视口时，为右侧列表预留 GAP + LIST_W。 */
export function reserveFor(vp: Viewport, list: boolean) {
  return list && vp.w >= MIN_W + LIST_GAP + LIST_W + MARGIN * 2 ? LIST_GAP + LIST_W : 0;
}

export function maxRectX(vp: Viewport, w: number, list: boolean) {
  return Math.max(0, vp.w - w - reserveFor(vp, list));
}

export function fitRect(rect: Rect, vp: Viewport, list: boolean): Rect {
  const w = Math.round(clamp(rect.w, Math.min(MIN_W, vp.w), vp.w));
  const h = Math.round(clamp(rect.h, Math.min(MIN_H, vp.h), vp.h));
  const x = Math.round(clamp(rect.x, 0, maxRectX(vp, w, list)));
  const y = Math.round(clamp(rect.y, 0, Math.max(0, vp.h - h)));
  return {x, y, w, h};
}

/* 首次打开：右下角浮动，并为列表预留并排空间。 */
export function defaultRect(vp: Viewport, list: boolean): Rect {
  const reserve = reserveFor(vp, list);
  const maxW = Math.max(220, vp.w - MARGIN * 2 - reserve);
  const w = Math.round(Math.min(880, maxW));
  const maxH = Math.max(160, vp.h - MARGIN * 2);
  const h = Math.round(Math.min(600, maxH, Math.max(MIN_H, w * 0.62)));
  const x = Math.max(MARGIN, vp.w - reserve - w - 16);
  const y = Math.max(MARGIN, vp.h - h - 16);
  return fitRect({x, y, w, h}, vp, list);
}

/* 拖动窗口：靠近视口四边时吸附；snap 1 = 起始边（左/上），2 = 结束边（右/下）。 */
export function moveRect(start: Rect, dx: number, dy: number, vp: Viewport, list: boolean) {
  const maxX = maxRectX(vp, start.w, list);
  const maxY = Math.max(0, vp.h - start.h);
  let x = start.x + dx;
  let y = start.y + dy;
  let snapX: 0 | 1 | 2 = 0;
  let snapY: 0 | 1 | 2 = 0;
  if (Math.abs(x) <= SNAP) {
    x = 0;
    snapX = 1;
  } else if (maxX > 0 && Math.abs(x - maxX) <= SNAP) {
    x = maxX;
    snapX = 2;
  } else {
    x = clamp(x, 0, maxX);
  }
  if (Math.abs(y) <= SNAP) {
    y = 0;
    snapY = 1;
  } else if (maxY > 0 && Math.abs(y - maxY) <= SNAP) {
    y = maxY;
    snapY = 2;
  } else {
    y = clamp(y, 0, maxY);
  }
  return {rect: {x: Math.round(x), y: Math.round(y), w: start.w, h: start.h}, snapX, snapY};
}

/* 八方向缩放：被拖动的边/角在接近视口边缘时吸附，另一侧固定，保持最小尺寸与视口内。 */
export function resizeRect(start: Rect, dir: ResizeDir, dx: number, dy: number, vp: Viewport): Rect {
  const minW = Math.min(MIN_W, vp.w);
  const minH = Math.min(MIN_H, vp.h);
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (dir.includes('e')) {
    let edge = right + dx;
    if (Math.abs(edge - vp.w) <= SNAP) edge = vp.w;
    right = clamp(edge, left + minW, Math.max(left + minW, vp.w));
  }
  if (dir.includes('w')) {
    let edge = left + dx;
    if (Math.abs(edge) <= SNAP) edge = 0;
    left = clamp(edge, 0, right - minW);
  }
  if (dir.includes('s')) {
    let edge = bottom + dy;
    if (Math.abs(edge - vp.h) <= SNAP) edge = vp.h;
    bottom = clamp(edge, top + minH, Math.max(top + minH, vp.h));
  }
  if (dir.includes('n')) {
    let edge = top + dy;
    if (Math.abs(edge) <= SNAP) edge = 0;
    top = clamp(edge, 0, bottom - minH);
  }
  return {x: Math.round(left), y: Math.round(top), w: Math.round(right - left), h: Math.round(bottom - top)};
}

/* 列表优先贴在窗口右侧；右侧放不下改放左侧；都放不下时覆盖在窗口内侧右缘，
 * 上下让开顶栏按钮（约 54px）与控制栏（约 92px），保证按钮始终可点。 */
export const OVERLAY_TOP = 54;
export const OVERLAY_BOTTOM = 92;
export function placeList(rect: Rect, vp: Viewport, list: boolean): ListPlacement {
  if (!list) return {mode: 'hidden', x: 0, y: 0, w: 0, h: 0};
  const rightX = rect.x + rect.w + LIST_GAP;
  if (rightX + LIST_W <= vp.w) return {mode: 'right', x: rightX, y: rect.y, w: LIST_W, h: rect.h};
  const leftX = rect.x - LIST_GAP - LIST_W;
  if (leftX >= 0) return {mode: 'left', x: leftX, y: rect.y, w: LIST_W, h: rect.h};
  const w = Math.min(LIST_W, Math.max(200, rect.w - 16));
  const y = rect.y + OVERLAY_TOP;
  const h = Math.max(96, rect.h - OVERLAY_TOP - OVERLAY_BOTTOM);
  return {mode: 'overlay', x: rect.x + rect.w - w - 8, y, w, h};
}
