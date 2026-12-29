/**
 * 浏览器端 API 客户端：配对、实时速度、媒体库与图片/视频预览。
 * 会话令牌只经 Authorization 头发送，不写入 URL、Cookie、存储或日志。
 */

export const WEB_PAGE_SIZE = 60;
export const WEB_EXPIRED_MESSAGE = '会话已过期或已失效，请重新配对。';

export type WebGroup = {peer: string; name: string; count: number};
export type WebMediaItem = {id: number; peer: string; name: string; format: string; bytes: number};
export type WebMediaKind = 'image' | 'video' | 'other';

export class WebRequestError extends Error {
  status: number;
  retryAfterMs?: number;
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'WebRequestError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const IMAGE_FORMATS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff']);
const VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'avi', 'flv', 'wmv', 'mpeg', 'mpg', 'ts', '3gp', 'ogv']);

export function isAbortError(error: unknown) {
  return typeof error === 'object' && error !== null && (error as {name?: string}).name === 'AbortError';
}

export function isUnauthorized(error: unknown) {
  return error instanceof WebRequestError && error.status === 401;
}

export function webErrorMessage(error: unknown) {
  if (error instanceof WebRequestError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return '操作未完成，请重试。';
}

export function mediaKind(format: string): WebMediaKind {
  const value = format.trim().toLowerCase();
  if (IMAGE_FORMATS.has(value)) return 'image';
  if (VIDEO_FORMATS.has(value)) return 'video';
  return 'other';
}

export function formatLabel(format: string) {
  const value = format.trim();
  return value ? value.toUpperCase() : '文件';
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** 将字节每秒拆成数值与单位，便于分别控制数字与单位排版。 */
export function formatSpeed(bytesPerSecond: number): {value: string; unit: string} {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return {value: '0', unit: 'B/s'};
  if (bytesPerSecond < 1024) return {value: String(Math.round(bytesPerSecond)), unit: 'B/s'};
  const trim = (value: number) => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2));
  const kb = bytesPerSecond / 1024;
  if (kb < 1024) return {value: trim(kb), unit: 'KB/s'};
  const mb = kb / 1024;
  if (mb < 1024) return {value: trim(mb), unit: 'MB/s'};
  return {value: trim(mb / 1024), unit: 'GB/s'};
}

function seconds(ms: number) {
  return Math.max(1, Math.ceil(ms / 1000));
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const wait = Number(text) * 1000;
    return Number.isFinite(wait) ? Math.max(0, wait) : undefined;
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

function statusMessage(status: number, kind: 'pair' | 'api', retryAfterMs?: number) {
  if (status === 429) {
    if (kind === 'pair') return '配对尝试过于频繁，请稍后重试。';
    const wait = retryAfterMs === undefined ? undefined : seconds(retryAfterMs);
    return wait === undefined ? '操作过于频繁，请稍后重试。' : `操作过于频繁，请在 ${wait} 秒后重试。`;
  }
  if (kind === 'pair') {
    if (status === 400 || status === 401 || status === 403) return '配对码无效或已过期，请核对桌面端显示的一次性配对码。';
    if (status === 404) return '本机 Web 服务未提供配对接口。';
    if (status >= 500) return '本机服务暂时不可用，请稍后重试。';
    return `配对未完成（HTTP ${status}）。`;
  }
  if (status === 401) return WEB_EXPIRED_MESSAGE;
  if (status === 403) return '请求被拒绝，请重新配对后再试。';
  if (status === 404) return '请求的内容不存在或已被移除。';
  if (status >= 500) return '本机服务暂时不可用，请稍后重试。';
  return `请求失败（HTTP ${status}）。`;
}

async function request(path: string, init: RequestInit, kind: 'pair' | 'api'): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new WebRequestError('无法连接本机 Web 服务，请确认桌面端仍开启 Web 访问。', 0);
  }
  if (!response.ok) {
    const retryAfterMs = response.status === 429 ? parseRetryAfter(response.headers.get('Retry-After')) : undefined;
    throw new WebRequestError(statusMessage(response.status, kind, retryAfterMs), response.status, retryAfterMs);
  }
  return response;
}

async function readJson(response: Response, message: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new WebRequestError(message, 0);
  }
}

function authHeaders(token: string, accept: string) {
  return {Authorization: `Bearer ${token}`, Accept: accept};
}

function assertId(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new WebRequestError('媒体编号无效。', 0);
}

function normalizeSpeed(data: unknown): number {
  if (!data || typeof data !== 'object') throw new WebRequestError('速度数据格式异常。', 0);
  const value = (data as {bytesPerSecond?: unknown}).bytesPerSecond;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new WebRequestError('速度数据格式异常。', 0);
  }
  return value;
}

function normalizeGroups(data: unknown): WebGroup[] {
  if (!Array.isArray(data)) throw new WebRequestError('群组数据格式异常。', 0);
  const groups: WebGroup[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') throw new WebRequestError('群组数据格式异常。', 0);
    const row = item as Record<string, unknown>;
    if (typeof row.peer !== 'string' || !row.peer) throw new WebRequestError('群组数据格式异常。', 0);
    if (typeof row.name !== 'string') throw new WebRequestError('群组数据格式异常。', 0);
    if (typeof row.count !== 'number' || !Number.isFinite(row.count) || row.count < 0) {
      throw new WebRequestError('群组数据格式异常。', 0);
    }
    groups.push({peer: row.peer, name: row.name, count: row.count});
  }
  return groups;
}

function normalizeMedia(data: unknown): WebMediaItem[] {
  if (!Array.isArray(data)) throw new WebRequestError('媒体库数据格式异常。', 0);
  const items: WebMediaItem[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') throw new WebRequestError('媒体库数据格式异常。', 0);
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0) {
      throw new WebRequestError('媒体库数据格式异常。', 0);
    }
    if (typeof row.peer !== 'string') throw new WebRequestError('媒体库数据格式异常。', 0);
    if (typeof row.name !== 'string') throw new WebRequestError('媒体库数据格式异常。', 0);
    if (typeof row.format !== 'string') throw new WebRequestError('媒体库数据格式异常。', 0);
    if (typeof row.bytes !== 'number' || !Number.isFinite(row.bytes) || row.bytes < 0) {
      throw new WebRequestError('媒体库数据格式异常。', 0);
    }
    items.push({id: row.id, peer: row.peer, name: row.name, format: row.format, bytes: row.bytes});
  }
  return items;
}

/** POST /api/pair，请求体为纯文本配对码，返回 30 分钟内存会话令牌。 */
export async function pairWeb(code: string, signal?: AbortSignal): Promise<string> {
  const response = await request('/api/pair', {
    method: 'POST',
    headers: {'Content-Type': 'text/plain;charset=UTF-8', Accept: 'application/json'},
    body: code,
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'pair');
  const data = await readJson(response, '配对响应无法解析，请重试。');
  if (!data || typeof data !== 'object' || typeof (data as {token?: unknown}).token !== 'string') {
    throw new WebRequestError('配对响应无效，请重试。', 0);
  }
  const token = (data as {token: string}).token;
  if (!token) throw new WebRequestError('配对响应无效，请重试。', 0);
  return token;
}

/** GET /api/speed => {bytesPerSecond}；每 2 秒轮询一次。 */
export async function getSpeed(token: string, signal?: AbortSignal): Promise<number> {
  const response = await request('/api/speed', {
    method: 'GET',
    headers: authHeaders(token, 'application/json'),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
  const data = await readJson(response, '速度响应无法解析，请稍后重试。');
  return normalizeSpeed(data);
}

/** GET /api/groups => 已下载群组列表。 */
export async function getGroups(token: string, signal?: AbortSignal): Promise<WebGroup[]> {
  const response = await request('/api/groups', {
    method: 'GET',
    headers: authHeaders(token, 'application/json'),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
  const data = await readJson(response, '群组响应无法解析，请稍后重试。');
  return normalizeGroups(data);
}

/** GET /api/media?before=…&peer=… => 降序媒体列表，每页 60 项；全部模式省略 peer。 */
export async function getMedia(
  token: string,
  options: {before?: number; peer?: string} = {},
  signal?: AbortSignal,
): Promise<WebMediaItem[]> {
  const before = options.before ?? 0;
  if (!Number.isSafeInteger(before) || before < 0) throw new WebRequestError('分页参数无效。', 0);
  const query = new URLSearchParams();
  query.set('before', String(before));
  const peer = options.peer?.trim();
  if (peer) query.set('peer', peer);
  const response = await request(`/api/media?${query.toString()}`, {
    method: 'GET',
    headers: authHeaders(token, 'application/json'),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
  const data = await readJson(response, '媒体库响应无法解析，请稍后重试。');
  return normalizeMedia(data);
}

async function fetchImageBlob(token: string, path: string, help: string, signal?: AbortSignal): Promise<Blob> {
  const response = await request(path, {
    method: 'GET',
    headers: authHeaders(token, 'image/*'),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
  try {
    return await response.blob();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new WebRequestError(help, 0);
  }
}

/** GET /api/thumbnail/{id}：仅图片提供缩略图，使用 Bearer 读取二进制后转为 blob URL。 */
export async function getThumbnail(token: string, id: number, signal?: AbortSignal): Promise<Blob> {
  assertId(id);
  return fetchImageBlob(token, `/api/thumbnail/${id}`, '缩略图读取失败。', signal);
}

/** GET /api/file/{id}：图片原图，使用 Bearer 读取二进制后转为 blob URL。 */
export async function getImageFile(token: string, id: number, signal?: AbortSignal): Promise<Blob> {
  assertId(id);
  return fetchImageBlob(token, `/api/file/${id}`, '图片读取失败。', signal);
}

/** POST /api/play/{id}：由服务端设置仅限该文件的 HttpOnly 播放 Cookie，供 <video> 原生 Range 播放。 */
export async function authorizeVideo(token: string, id: number, signal?: AbortSignal): Promise<void> {
  assertId(id);
  await request(`/api/play/${id}`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`},
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
}

/** POST /api/disconnect：注销当前会话与播放 Cookie。 */
export async function disconnectWeb(token: string, signal?: AbortSignal): Promise<void> {
  await request('/api/disconnect', {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`},
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  }, 'api');
}
