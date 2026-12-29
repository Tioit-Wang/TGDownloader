import type {Row} from './desktop';

/**
 * M7 persistence for the media collection and watch history.
 *
 * Design rules:
 * - Favorites are scoped to [account, directory]. History is shared by account;
 *   only opaque hashes and resource metadata cross workspace boundaries.
 * - A favorite / history record identifies the *resource*, not one version:
 *   the identity is (peer, message, media family). A changed media in the same
 *   message becomes a different resource; alternate document versions of the
 *   same media collapse onto one record through a per-scope alias index.
 * - Persisted row snapshots are whitelisted. Temporary URLs (`imageUrl`),
 *   proxy strings, local paths, `variants`, `reason`, `line` and any unknown
 *   fields never leave the runtime store. Only content-safe metadata, sizes,
 *   small embedded posters and numeric local media ids are stored.
 * - Before the stored record has loaded, mutating calls are queued and
 *   replayed on top of the loaded data, so an early toggle/record can neither
 *   be lost nor overwrite persisted data with an empty default.
 */
export const DEFAULT_FOLDER = 'default';
export const WATCH_LATER_FOLDER = 'watch';
export const HISTORY_MIN_SECONDS = 10;
export const HISTORY_DONE_RATIO = 0.95;
export const HISTORY_LIMIT = 2000;
export const FOLDER_NAME_MAX = 40;

export type Folder = {id: string; name: string; createdAt: number; builtin?: 'default' | 'watch'};

export type StoredRow = {
  peer?: string;
  message_id?: number;
  media_id?: string;
  kind?: string;
  title?: string;
  caption?: string;
  album?: string;
  size?: number;
  width?: number;
  height?: number;
  duration?: number;
  date?: number;
  localId?: number;
  poster?: string;
};

export type CollectionItem = {
  key: string;
  row: Row;
  folders: string[];
  savedAt: number;
  updatedAt: number;
  missing: boolean;
  missingReason?: string;
};

export type HistoryItem = {
  key: string;
  row: Row;
  at: number;
  position: number;
  duration: number;
  completed: boolean;
  progress: number;
  missing: boolean;
  missingReason?: string;
};

type PersistedFolder = {id: string; name: string; createdAt: number};

type EntryRecord = {
  key: string;
  ids: string[];
  row: StoredRow;
  /** Freshest full row seen this session. Never serialized. */
  live?: Row;
  folders: string[];
  savedAt: number;
  updatedAt: number;
  missing?: number;
  missingReason?: string;
};

type HistoryRecord = {
  key: string;
  ids: string[];
  row: StoredRow;
  live?: Row;
  at: number;
  position: number;
  duration: number;
  completed: boolean;
  missing?: number;
  origin?: string;
  missingReason?: string;
};

type PersistedEntry = Omit<EntryRecord, 'live'>;
type PersistedHistory = Omit<HistoryRecord, 'live'>;

type Persisted = {
  version: 1;
  key: string;
  folders: PersistedFolder[];
  entries: PersistedEntry[];
  history: PersistedHistory[];
  historyEnabled: boolean;
  updatedAt: number;
  legacyImported?: boolean;
  historyClearedAt?: number;
  historyPreferenceSet?: boolean;
};

type Data = {
  userFolders: PersistedFolder[];
  entries: Map<string, EntryRecord>;
  history: Map<string, HistoryRecord>;
  historyEnabled: boolean;
};

type RowInfo = {ids: string[]; row: StoredRow; live: Row};

const DB_NAME = 'tgd-collection';
const DB_VERSION = 1;
const STORE_NAME = 'scopes';
const SAVE_SOON_MS = 90;
const RECORD_SAVE_MS = 1000;
const RECORD_EMIT_MS = 180;
const BUILTIN_DEFAULT: Folder = {id: DEFAULT_FOLDER, name: '默认收藏', builtin: 'default', createdAt: 0};
const BUILTIN_WATCH: Folder = {id: WATCH_LATER_FOLDER, name: '稍后观看', builtin: 'watch', createdAt: 0};
const RESERVED_FOLDER_NAMES = new Set(['默认收藏', '稍后观看']);
const POSTER_LIMIT = 32768;

const memoryRecords = new Map<string, Persisted>();
let dbPromise: Promise<IDBDatabase> | null = null;

/* ------------------------------------------------------------------ */
/* Small value helpers                                                 */
/* ------------------------------------------------------------------ */

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function textOf(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\u0000-\u0008\u000e-\u001f]/g, '').trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function idText(value: unknown, max: number): string | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).slice(0, max) : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f]/.test(trimmed)) return undefined;
  return trimmed;
}

function nonNegNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function intNum(value: unknown, min: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min ? value : undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return (message || '未知错误').slice(0, 160);
}

function shortHash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h = Math.imul(h ^ value.charCodeAt(i), 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Hashed IndexedDB key for an opaque scope. Never persist the raw scope. */
export function scopeKeyOf(scope: string): string {
  const value = 'tgd-collection-v1:' + (typeof scope === 'string' ? scope : String(scope ?? ''));
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function historyScope(scope: string): string | undefined {
  try {
    const parts: unknown = JSON.parse(scope);
    if (Array.isArray(parts) && parts.length === 2 && typeof parts[0] === 'string' && parts[0].trim() && typeof parts[1] === 'string') {
      return JSON.stringify(['account-history-v2', parts[0], null]);
    }
  } catch { /* Non-workspace scopes stay isolated. */ }
}

// A local-only row without a stable resource id must never match a different
// workspace by task number. Legacy anonymous rows stay private to their origin.
function accountInfo(info: RowInfo, origin: string): RowInfo {
  const row = {...info.row};
  if (!info.ids.length || !row.peer || !row.message_id) {
    const id = `local:${origin}:${shortHash(keyForIds(info.ids, row))}`;
    return {row, ids: [id], live: storedToRow(row)};
  }
  return {...info, row, live: storedToRow(row)};
}

/* ------------------------------------------------------------------ */
/* Row snapshot + identity                                             */
/* ------------------------------------------------------------------ */

/** Only embedded, content-like covers are kept; URLs/capabilities are rejected. */
function safePoster(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const poster = value.trim();
  if (poster.length < 16 || poster.length > POSTER_LIMIT) return undefined;
  if (/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(poster)) return poster;
  if (/^\/9j\/[A-Za-z0-9+/=\s]+$/.test(poster)) return poster;
  return undefined;
}

function sanitizeStoredRow(value: unknown): StoredRow {
  const raw = objectOf(value);
  const out: StoredRow = {};
  if (!raw) return out;
  const peer = idText(raw.peer, 64);
  if (peer) out.peer = peer;
  const message = intNum(raw.message_id, 0);
  if (message !== undefined) out.message_id = message;
  const media = idText(raw.media_id, 160);
  if (media) out.media_id = media;
  const kind = textOf(raw.kind, 24);
  if (kind) out.kind = kind.toLowerCase();
  const title = textOf(raw.title, 200);
  if (title) out.title = title;
  const caption = textOf(raw.caption, 600);
  if (caption) out.caption = caption;
  const album = idText(raw.album, 80);
  if (album) out.album = album;
  const size = nonNegNum(raw.size);
  if (size !== undefined) out.size = size;
  const width = nonNegNum(raw.width);
  if (width !== undefined) out.width = width;
  const height = nonNegNum(raw.height);
  if (height !== undefined) out.height = height;
  const duration = nonNegNum(raw.duration);
  if (duration !== undefined) out.duration = duration;
  const date = nonNegNum(raw.date);
  if (date !== undefined) out.date = date;
  const localId = intNum(raw.localId, 0);
  if (localId !== undefined && localId > 0) out.localId = localId;
  const poster = safePoster(raw.poster);
  if (poster) out.poster = poster;
  return out;
}

/** Stable, persisted-friendly description of a live Row. */
function rowInfo(row: Row): RowInfo {
  const raw = objectOf(row) ?? {};
  const stored = sanitizeStoredRow(raw);
  const ids: string[] = [];
  const add = (value: unknown) => {
    const id = idText(value, 160);
    if (id && !ids.includes(id)) ids.push(id);
  };
  add(raw.media_id);
  // Variants are versions of the same resource: use their ids for identity
  // only. They are never written to storage.
  const variants = raw.variants;
  if (Array.isArray(variants)) {
    for (const item of variants) {
      const variant = objectOf(item);
      if (!variant) continue;
      add(variant.media_id);
      if (stored.localId === undefined && variant.media_id === stored.media_id) {
        const variantLocal = intNum(variant.localId, 0);
        if (variantLocal !== undefined && variantLocal > 0) stored.localId = variantLocal;
      }
    }
  }
  if (!stored.media_id && ids.length) stored.media_id = ids[0];
  return {ids, row: stored, live: row};
}

function storedToRow(row: StoredRow): Row {
  return {...row, line: 0} as Row;
}

function mergeIds(oldIds: readonly string[], newIds: readonly string[]): string[] {
  const out = oldIds.slice();
  for (const id of newIds) if (!out.includes(id)) out.push(id);
  return out.slice(0, 64);
}

function mergeRows(oldRow: StoredRow, fresh: StoredRow): StoredRow {
  const out: StoredRow = {...oldRow};
  if (fresh.media_id && oldRow.media_id !== fresh.media_id) delete out.localId;
  const strings = ['peer', 'media_id', 'kind', 'title', 'caption', 'album'] as const;
  for (const field of strings) {
    const value = fresh[field];
    if (value !== undefined && value !== '') out[field] = value;
  }
  const numbers = ['message_id', 'size', 'width', 'height', 'duration', 'date', 'localId'] as const;
  for (const field of numbers) {
    const value = fresh[field];
    if (value !== undefined) out[field] = value;
  }
  if (fresh.poster) out.poster = fresh.poster;
  return out;
}

function mediaRank(id: string): number {
  const match = /(\d+)$/.exec(id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function minMediaId(ids: readonly string[]): string {
  let best = ids[0];
  for (let i = 1; i < ids.length; i++) {
    const candidate = ids[i];
    const a = mediaRank(candidate);
    const b = mediaRank(best);
    if (a < b || (a === b && candidate < best)) best = candidate;
  }
  return best;
}

function baseKey(row: StoredRow): string {
  return `${encodeURIComponent(row.peer ?? '')}|${row.message_id ?? ''}|`;
}

function fallbackTag(row: StoredRow): string {
  const parts = [row.kind ?? '', row.size ?? '', row.duration ?? '', row.date ?? '', row.width ?? '', row.height ?? '', row.localId ?? ''];
  if (parts.some(part => part !== '')) return 'x:' + parts.join(':');
  return 'x:' + shortHash(JSON.stringify([row.caption ?? '', row.title ?? '', row.media_id ?? '', row.album ?? '']));
}

function keyForIds(ids: readonly string[], row: StoredRow): string {
  const base = baseKey(row);
  if (ids.length > 1) return `${base}f:${minMediaId(ids)}`;
  if (ids.length === 1) return `${base}m:${ids[0]}`;
  return `${base}${fallbackTag(row)}`;
}

function candidateKeys(ids: readonly string[], row: StoredRow): string[] {
  const base = baseKey(row);
  const out: string[] = [];
  if (ids.length > 1) out.push(`${base}f:${minMediaId(ids)}`);
  for (const id of ids) out.push(`${base}m:${id}`);
  if (!ids.length) out.push(`${base}${fallbackTag(row)}`);
  return out;
}

function rowInfoCandidates(info: RowInfo): string[] {
  return candidateKeys(info.ids, info.row);
}

function historyProgress(record: HistoryRecord): number {
  if (record.completed) return 1;
  if (record.duration > 0) return clamp01(record.position / record.duration);
  return 0;
}

/* ------------------------------------------------------------------ */
/* Persistence layer                                                   */
/* ------------------------------------------------------------------ */

function collectionDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const created = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, {keyPath: 'key'});
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('无法打开本地收藏存储'));
    request.onblocked = () => reject(new Error('本地收藏存储被其他窗口占用'));
  });
  dbPromise = created;
  created.catch(() => {
    if (dbPromise === created) dbPromise = null;
  });
  return created;
}

async function readScope(key: string): Promise<Persisted | null> {
  const db = await collectionDb();
  return await new Promise<Persisted | null>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE_NAME, 'readonly');
    } catch (err) {
      reject(err);
      return;
    }
    const request = tx.objectStore(STORE_NAME).get(key);
    request.onsuccess = () => {
      try {
        resolve(sanitizePersisted(request.result, key));
      } catch (err) {
        reject(err);
      }
    };
    request.onerror = () => reject(request.error ?? new Error('读取本地收藏失败'));
    tx.onabort = () => reject(tx.error ?? new Error('读取本地收藏被中止'));
  });
}

async function writeScope(payload: Persisted): Promise<void> {
  const db = await collectionDb();
  await new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE_NAME, 'readwrite');
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('保存本地收藏失败'));
    tx.onabort = () => reject(tx.error ?? new Error('保存本地收藏被中止'));
    try {
      tx.objectStore(STORE_NAME).put(payload);
    } catch (err) {
      reject(err);
    }
  });
}

function cleanFolderName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name || name.length > FOLDER_NAME_MAX) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function sanitizeIds(value: unknown, fallback?: string): string[] {
  const ids: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = idText(item, 160);
      if (id && !ids.includes(id)) ids.push(id);
      if (ids.length >= 64) break;
    }
  }
  if (fallback && !ids.includes(fallback) && ids.length < 64) ids.unshift(fallback);
  return ids;
}

function recordKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key || key.length > 600 || /[\u0000-\u001f]/.test(key)) return null;
  return key;
}

function sanitizePersisted(value: unknown, expectedKey: string): Persisted | null {
  const raw = objectOf(value);
  if (!raw || raw.version !== 1 || raw.key !== expectedKey) return null;

  const folders: PersistedFolder[] = [];
  const folderNames = new Set<string>();
  if (Array.isArray(raw.folders)) {
    for (const item of raw.folders) {
      const folder = objectOf(item);
      if (!folder) continue;
      const id = idText(folder.id, 48);
      const name = cleanFolderName(folder.name);
      if (!id || !name || id === DEFAULT_FOLDER || id === WATCH_LATER_FOLDER) continue;
      if (folders.some(existing => existing.id === id)) continue;
      const lower = name.toLocaleLowerCase();
      if (folderNames.has(lower) || RESERVED_FOLDER_NAMES.has(lower)) continue;
      folders.push({id, name, createdAt: nonNegNum(folder.createdAt) ?? 0});
      folderNames.add(lower);
    }
  }
  const knownFolders = new Set<string>([DEFAULT_FOLDER, WATCH_LATER_FOLDER, ...folders.map(folder => folder.id)]);

  const entries: PersistedEntry[] = [];
  const entryKeys = new Set<string>();
  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      const entry = objectOf(item);
      if (!entry) continue;
      const key = recordKey(entry.key);
      if (!key || entryKeys.has(key)) continue;
      const row = sanitizeStoredRow(entry.row);
      const ids = sanitizeIds(entry.ids, row.media_id);
      if (!row.media_id && ids.length) row.media_id = ids[0];
      const memberships: string[] = [];
      if (Array.isArray(entry.folders)) {
        for (const folder of entry.folders) {
          const id = idText(folder, 48);
          if (id && knownFolders.has(id) && !memberships.includes(id)) memberships.push(id);
        }
      }
      if (!memberships.length) continue;
      const savedAt = nonNegNum(entry.savedAt) ?? 0;
      const updatedAt = nonNegNum(entry.updatedAt) ?? savedAt;
      const record: PersistedEntry = {key, ids, row, folders: memberships, savedAt, updatedAt};
      const missing = nonNegNum(entry.missing);
      if (missing !== undefined) {
        record.missing = missing;
        const reason = textOf(entry.missingReason, 120);
        if (reason) record.missingReason = reason;
      }
      entries.push(record);
      entryKeys.add(key);
    }
  }

  const history: PersistedHistory[] = [];
  const historyKeys = new Set<string>();
  if (Array.isArray(raw.history)) {
    for (const item of raw.history) {
      const entry = objectOf(item);
      if (!entry) continue;
      const key = recordKey(entry.key);
      if (!key || historyKeys.has(key)) continue;
      const row = sanitizeStoredRow(entry.row);
      const ids = sanitizeIds(entry.ids, row.media_id);
      if (!row.media_id && ids.length && !ids[0].startsWith('local:')) row.media_id = ids[0];
      const at = nonNegNum(entry.at) ?? 0;
      const duration = nonNegNum(entry.duration) ?? 0;
      const completed = entry.completed === true;
      const position = completed ? 0 : nonNegNum(entry.position) ?? 0;
      const record: PersistedHistory = {key, ids, row, at, position, duration, completed};
      if (typeof entry.origin === 'string' && /^[a-f0-9]{16}$/.test(entry.origin)) record.origin = entry.origin;
      const missing = nonNegNum(entry.missing);
      if (missing !== undefined) {
        record.missing = missing;
        const reason = textOf(entry.missingReason, 120);
        if (reason) record.missingReason = reason;
      }
      history.push(record);
      historyKeys.add(key);
    }
  }
  history.sort((a, b) => b.at - a.at);

  return {
    version: 1,
    key: expectedKey,
    folders,
    entries,
    history: history.slice(0, HISTORY_LIMIT),
    historyEnabled: raw.historyEnabled !== false,
    updatedAt: nonNegNum(raw.updatedAt) ?? 0,
    legacyImported: raw.legacyImported === true,
    historyClearedAt: nonNegNum(raw.historyClearedAt),
    historyPreferenceSet: raw.historyPreferenceSet === true,
  };
}

function emptyData(): Data {
  return {userFolders: [], entries: new Map(), history: new Map(), historyEnabled: true};
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export class CollectionStore {
  /** Raw opaque scope. Kept in memory only; never serialized. */
  readonly scope: string;
  /** Hashed scope used as the IndexedDB record key. */
  readonly scopeKey: string;

  private readonly account?: CollectionStore;
  private historyClearedAt = 0;
  private historyPreferenceSet = false;
  private unmigrated?: Persisted;
  private legacyImported = false;
  private legacyLoader?: () => Promise<Row[]>;
  private batchDepth = 0;
  private batchChanged = false;
  private favoriteRevision = 0;
  private families = new Map<string, string[]>();
  private data: Data = emptyData();
  private aliases = new Map<string, string>();
  private phase: 'idle' | 'loading' | 'ready' = 'idle';
  private loadPromise: Promise<void> | null = null;
  private pendingOps: (() => void)[] = [];

  private backend: 'indexeddb' | 'memory' = 'memory';
  private ioError = '';
  private version = 0;
  private listeners = new Set<() => void>();

  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveDue = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lifecycleBound = false;
  private folderSeq = 0;

  constructor(scope: string, scopeKey: string = scopeKeyOf(scope)) {
    this.scope = scope;
    this.scopeKey = scopeKey;
    const accountScope = historyScope(scope);
    if (accountScope) this.account = collectionStoreFor(accountScope);
  }

  /* ---------------------------- React glue --------------------------- */

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    const unsubscribe = this.account?.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      unsubscribe?.();
    };
  };

  getSnapshot = (): number => this.version + (this.account?.version ?? 0);

  get favoriteVersion(): number { return this.favoriteRevision; }
  get localImportFailed(): boolean { return this.ready && !!this.legacyLoader && !this.legacyImported; }

  getServerSnapshot = (): number => 0;

  /* ------------------------------ Status ----------------------------- */

  get ready(): boolean {
    return this.phase === 'ready';
  }

  /** True once loaded and backed by IndexedDB. */
  get persistent(): boolean {
    return this.phase === 'ready' && this.backend === 'indexeddb' && (!this.account || this.account.persistent);
  }

  get storageError(): string {
    return this.ioError || this.account?.ioError || '';
  }

  get counts(): {favorites: number; history: number; folders: number} {
    const records = (this.account ?? this).data.history;
    let history = records.size;
    for (const record of records.values()) {
      if (this.account && record.origin !== this.scopeKey && record.ids[0]?.startsWith('local:')) history--;
    }
    return {favorites: this.data.entries.size, history, folders: this.data.userFolders.length};
  }

  /* ------------------------------ Loading ---------------------------- */

  // Register before load so user edits queued during import win over legacy bits.
  loadWithLocalFavorites(loader: () => Promise<Row[]>): Promise<void> {
    this.legacyLoader = loader;
    return this.load();
  }

  load(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.phase = 'loading';
    this.loadPromise = (async () => {
      await this.account?.load();
      let loaded: Persisted | null = null;
      let error = '';
      if (typeof indexedDB !== 'undefined') {
        try {
          loaded = await readScope(this.scopeKey);
          this.backend = 'indexeddb';
        } catch (err) {
          error = describeError(err);
        }
      } else {
        error = '当前环境不支持 IndexedDB';
      }
      if (this.backend !== 'indexeddb') {
        this.backend = 'memory';
        this.ioError = error ? `${error}；本次会话内仍可使用，但关闭应用后不会保留` : '本次会话内仍可使用，但关闭应用后不会保留';
        loaded = memoryRecords.get(this.scopeKey) ?? null;
      }
      if (loaded && loaded.key !== this.scopeKey) loaded = null;
      this.install(loaded);
      if (this.account && loaded && (loaded.history.length || !loaded.historyEnabled)) {
        // Acknowledge the migration only after the account record is durable.
        this.account.importHistory(loaded, this.scopeKey);
        await this.account.flush();
        if (this.account.persistent || this.backend === 'memory') this.dirty = true;
        else this.unmigrated = loaded; // Do not drop legacy history if a later folder write succeeds.
      }
      if (!this.legacyImported && this.legacyLoader) {
        try {
          const rows = await this.legacyLoader();
          this.pendingOps.unshift(() => this.setFavorites(rows.filter(row => !this.favorite(row)), true));
          this.legacyImported = true;
          this.dirty = true;
        } catch { /* Retry on the next launch; never acknowledge a partial import. */ }
      }
      this.phase = 'ready';
      if (this.dirty) this.scheduleSave(SAVE_SOON_MS);
      const queued = this.pendingOps.splice(0);
      for (const op of queued) op();
      this.bindLifecycle();
      this.version += 1;
      for (const listener of Array.from(this.listeners)) {
        try {
          listener();
        } catch {
          /* listeners are independent */
        }
      }
    })();
    return this.loadPromise;
  }

  /** Emit pending state and write pending changes now. */
  flush(): Promise<void> {
    if (this.emitTimer != null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
      this.notify();
    }
    if (this.phase === 'loading') return this.load().then(() => this.flush());
    if (this.phase !== 'ready') return this.writeChain;
    return Promise.all([this.flushSave(), this.account?.flush()]).then(() => {});
  }

  private importHistory(legacy: Persisted, origin: string): void {
    if (!legacy.historyEnabled && !this.historyPreferenceSet) this.data.historyEnabled = false;
    for (const old of legacy.history) {
      if (old.at <= this.historyClearedAt) continue;
      const info = accountInfo({ids: old.ids, row: old.row, live: storedToRow(old.row)}, origin);
      const key = this.locate(info) ?? keyForIds(info.ids, info.row);
      const previous = this.data.history.get(key);
      const ids = mergeIds(previous?.ids ?? [], info.ids);
      const record = previous && previous.at >= old.at ? {...previous, ids} : {...old, key, ids, origin};
      this.data.history.set(key, record);
      this.indexRecord(record);
    }
    this.trimHistory();
    this.changed(true);
  }

  private install(persisted: Persisted | null): void {
    const data = emptyData();
    if (persisted) {
      this.legacyImported = !!persisted.legacyImported;
      this.historyClearedAt = persisted.historyClearedAt ?? 0;
      this.historyPreferenceSet = !!persisted.historyPreferenceSet;
      data.historyEnabled = this.account ? true : persisted.historyEnabled;
      data.userFolders = persisted.folders.map(folder => ({...folder}));
      for (const entry of persisted.entries) {
        data.entries.set(entry.key, {...entry, ids: entry.ids.slice(), row: {...entry.row}, folders: entry.folders.slice()});
      }
      for (const entry of this.account ? [] : persisted.history) {
        data.history.set(entry.key, {...entry, ids: entry.ids.slice(), row: {...entry.row}});
      }
    }
    this.data = data;
    this.aliases.clear();
    for (const record of data.history.values()) this.indexRecord(record);
    for (const record of data.entries.values()) this.indexRecord(record);
  }

  private bindLifecycle(): void {
    if (this.lifecycleBound) return;
    this.lifecycleBound = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
    }
  }

  private onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.hidden) void this.flush();
  };

  private onPageHide = (): void => {
    void this.flush();
  };

  /* ----------------------------- Aliasing ---------------------------- */

  private indexRecord(record: {key: string; ids: string[]; row: StoredRow}): void {
    for (const candidate of candidateKeys(record.ids, record.row)) this.aliases.set(candidate, record.key);
    if (record.ids.length > 1) {
      for (const id of record.ids) this.families.set(baseKey(record.row) + 'm:' + id, record.ids);
    }
    this.aliases.set(record.key, record.key);
  }

  private registerAliases(ids: readonly string[], row: StoredRow, key: string): void {
    for (const candidate of candidateKeys(ids, row)) this.aliases.set(candidate, key);
    this.aliases.set(key, key);
  }

  private dropAliasesFor(key: string): void {
    for (const [alias, target] of Array.from(this.aliases)) {
      if (target === key) this.aliases.delete(alias);
    }
  }

  // Learn explicit version links from group rows only. Never infer a family
  // from a common message id: edits can replace media without changing it.
  private info(row: Row): RowInfo {
    const info = rowInfo(row);
    if (!info.ids.length) return info;
    const prefix = baseKey(info.row) + 'm:';
    for (const id of info.ids) {
      const family = this.families.get(prefix + id) ?? this.account?.families.get(prefix + id);
      if (family) info.ids = mergeIds(info.ids, family);
    }
    if (info.ids.length > 1 && info.ids.some(id => this.families.get(prefix + id)?.length !== info.ids.length)) {
      for (const id of info.ids) this.families.set(prefix + id, info.ids);
      // A getter may run during React render. Defer notification and persist
      // newly learned ids only for existing records (not the whole feed).
      queueMicrotask(() => this.run(() => {
        this.joinFamily(info, this.data.entries);
        const owner = this.account ?? this;
        owner.joinFamily(info, owner.data.history);
      }));
    }
    return info;
  }

  private joinFamily(info: RowInfo, records: Map<string, EntryRecord> | Map<string, HistoryRecord>): void {
    const keys = new Set(rowInfoCandidates(info).map(k => this.aliases.get(k)).filter(k => k && records.has(k)));
    let first: EntryRecord | HistoryRecord | undefined;
    for (const key of keys) {
      const record = key && records.get(key);
      if (!record) continue;
      if (!first) { first = record; continue; }
      if ('folders' in first && 'folders' in record) first.folders = [...new Set([...first.folders, ...record.folders])];
      if ('at' in first && 'at' in record && record.at > first.at) {
        Object.assign(first, record, {key: first.key, ids: first.ids, live: record.live, missing: record.missing, missingReason: record.missingReason});
      }
      first.ids = mergeIds(first.ids, record.ids);
      records.delete(record.key);
    }
    if (!first || (keys.size === 1 && info.ids.every(id => first!.ids.includes(id)))) return;
    first.ids = mergeIds(first.ids, info.ids);
    this.indexRecord(first);
    if ('folders' in first) this.favoriteRevision++;
    this.changed(true);
  }

  private historyRecord(row: Row): HistoryRecord | undefined {
    const owner = this.account ?? this;
    const info = this.info(row);
    const key = owner.locate(this.account ? accountInfo(info, this.scopeKey) : info);
    return key ? owner.data.history.get(key) : undefined;
  }

  get favoriteKeys(): [string, number, string][] {
    const keys: [string, number, string][] = [];
    for (const {folders, row, ids} of this.data.entries.values()) {
      if (!folders.includes(DEFAULT_FOLDER) || !row.peer || !/^-?\d+$/.test(row.peer) || !row.message_id) continue;
      for (const id of ids) keys.push([row.peer, row.message_id, id]);
    }
    return keys;
  }

  setFavorites(rows: Row[], value: boolean): void {
    this.run(() => {
      this.batchDepth++;
      try {
        for (const row of rows) {
          const info = this.info(row);
          if (value) this.applyAddTo(DEFAULT_FOLDER, info);
          else this.applyRemoveFrom(DEFAULT_FOLDER, info);
        }
      } finally {
        this.batchDepth--;
        if (!this.batchDepth && this.batchChanged) { this.batchChanged = false; this.changed(true); }
      }
    });
  }

  private locate(info: RowInfo): string | null {
    for (const candidate of rowInfoCandidates(info)) {
      const target = this.aliases.get(candidate);
      if (!target) continue;
      if (this.data.entries.has(target) || this.data.history.has(target)) return target;
      this.dropAliasesFor(target);
    }
    return null;
  }

  /* ------------------------------ Emit/save -------------------------- */

  private notify(): void {
    this.version += 1;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        /* one bad subscriber must not break persistence or other views */
      }
    }
  }

  private changed(immediate: boolean): void {
    if (this.batchDepth) { this.batchChanged = true; return; }
    if (immediate) {
      if (this.emitTimer != null) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.notify();
      this.scheduleSave(SAVE_SOON_MS);
      return;
    }
    if (this.emitTimer == null) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null;
        this.notify();
      }, RECORD_EMIT_MS);
    }
    this.scheduleSave(RECORD_SAVE_MS);
  }

  private scheduleSave(delay: number): void {
    this.dirty = true;
    if (this.phase !== 'ready') return;
    const due = Date.now() + delay;
    if (this.saveTimer != null) {
      if (this.saveDue <= due) return;
      clearTimeout(this.saveTimer);
    }
    this.saveDue = due;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveDue = 0;
      void this.flushSave();
    }, delay);
  }

  private serialize(): Persisted {
    const entries: PersistedEntry[] = [];
    for (const record of this.data.entries.values()) {
      const copy: PersistedEntry = {
        key: record.key,
        ids: record.ids.slice(),
        row: sanitizeStoredRow(record.row),
        folders: record.folders.slice(),
        savedAt: record.savedAt,
        updatedAt: record.updatedAt,
      };
      if (record.missing !== undefined) copy.missing = record.missing;
      if (record.missingReason) copy.missingReason = record.missingReason;
      entries.push(copy);
    }
    const history: PersistedHistory[] = [];
    for (const record of this.data.history.values()) {
      const copy: PersistedHistory = {
        key: record.key,
        ids: record.ids.slice(),
        row: sanitizeStoredRow(record.row),
        at: record.at,
        position: record.position,
        duration: record.duration,
        completed: record.completed,
        origin: record.origin,
      };
      if (record.missing !== undefined) copy.missing = record.missing;
      if (record.missingReason) copy.missingReason = record.missingReason;
      history.push(copy);
    }
    return {
      version: 1,
      key: this.scopeKey,
      folders: this.data.userFolders.map(folder => ({id: folder.id, name: folder.name, createdAt: folder.createdAt})),
      entries,
      history: this.unmigrated?.history ?? history,
      historyEnabled: this.unmigrated?.historyEnabled ?? this.data.historyEnabled,
      historyPreferenceSet: this.historyPreferenceSet,
      updatedAt: Date.now(),
      legacyImported: this.legacyImported,
      historyClearedAt: this.historyClearedAt,
    };
  }

  private flushSave(): Promise<void> {
    if (this.saveTimer != null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saveDue = 0;
    }
    if (this.phase !== 'ready' || !this.dirty) return this.writeChain;
    this.dirty = false;
    const payload = this.serialize();
    if (this.backend !== 'indexeddb') {
      memoryRecords.set(this.scopeKey, payload);
      return this.writeChain;
    }
    this.writeChain = this.writeChain.then(async () => {
      try {
        await writeScope(payload);
      } catch (err) {
        this.backend = 'memory';
        this.ioError = describeError(err) + '；本次会话内仍可使用，但关闭应用后不会保留';
        memoryRecords.set(this.scopeKey, payload);
        this.notify();
      }
    });
    return this.writeChain;
  }

  /* --------------------------- Read helpers -------------------------- */

  private sandbox(live: Row | undefined, row: StoredRow): Row {
    return live ?? storedToRow(row);
  }

  private refreshEntry(record: EntryRecord, info: RowInfo, now: number): void {
    record.ids = mergeIds(record.ids, info.ids);
    record.row = mergeRows(record.row, info.row);
    record.live = info.live;
    record.updatedAt = now;
    delete record.missing;
    delete record.missingReason;
    this.registerAliases(record.ids, record.row, record.key);
    this.registerAliases(info.ids, info.row, record.key);
  }

  private trimHistory(): void {
    if (this.data.history.size <= HISTORY_LIMIT) return;
    const oldest = Array.from(this.data.history.values()).sort((a, b) => a.at - b.at);
    const excess = this.data.history.size - HISTORY_LIMIT;
    for (let i = 0; i < excess; i++) {
      const key = oldest[i].key;
      this.data.history.delete(key);
      if (!this.data.entries.has(key)) this.dropAliasesFor(key);
    }
  }

  /* ----------------------- Required hook surface --------------------- */

  /** Toggle default-favorites membership for a resource. */
  toggle = (row: Row): void => {
    this.run(() => this.applyToggleIn(DEFAULT_FOLDER, this.info(row)));
  };

  /** Whether the resource is in the default favorites folder. */
  favorite = (row: Row): boolean => {
    return this.inFolder(DEFAULT_FOLDER, row);
  };

  /** Watch progress 0..1; 1 means completed (>=95%) or unknown? 0 when absent. */
  progress = (row: Row): number => {
    const record = this.historyRecord(row);
    return record ? historyProgress(record) : 0;
  };

  /** Resume position in seconds; 0 when absent or already completed. */
  position = (row: Row): number => {
    const record = this.historyRecord(row);
    return record && !record.completed ? record.position : 0;
  };

  /**
   * Record playback. Ignored while history is disabled, and for sessions
   * shorter than 10 seconds, even at the end of a short clip.
   */
  record = (row: Row, seconds: number, duration: number): void => {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return;
    const watched = Math.max(0, seconds);
    const total = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0;
    const info = this.info(row);
    this.run(() => {
      if (!this.account) return this.applyRecord(info, watched, total);
      this.account.applyRecord(accountInfo(info, this.scopeKey), watched, total, this.scopeKey);
    });
  };

  /* ------------------------------ Folders ---------------------------- */

  get folders(): Folder[] {
    return [BUILTIN_DEFAULT, BUILTIN_WATCH, ...this.data.userFolders.map(folder => ({id: folder.id, name: folder.name, createdAt: folder.createdAt}))];
  }

  private hasFolder(id: string): boolean {
    return id === DEFAULT_FOLDER || id === WATCH_LATER_FOLDER || this.data.userFolders.some(folder => folder.id === id);
  }

  inFolder(folderId: string, row: Row): boolean {
    const key = this.locate(this.info(row));
    if (!key) return false;
    const record = this.data.entries.get(key);
    return !!record && record.folders.includes(folderId);
  }

  /** Membership in any collection folder. */
  collected(row: Row): boolean {
    const key = this.locate(this.info(row));
    return !!key && this.data.entries.has(key);
  }

  foldersOf(row: Row): string[] {
    const key = this.locate(this.info(row));
    const record = key ? this.data.entries.get(key) : undefined;
    return record ? record.folders.slice() : [];
  }

  addTo = (folderId: string, row: Row): void => {
    const info = this.info(row);
    this.run(() => this.applyAddTo(folderId, info));
  };

  removeFrom = (folderId: string, row: Row): void => {
    const info = this.info(row);
    this.run(() => this.applyRemoveFrom(folderId, info));
  };

  toggleIn = (folderId: string, row: Row): void => {
    const info = this.info(row);
    this.run(() => this.applyToggleIn(folderId, info));
  };

  /** Remove the resource from every collection folder (watch history stays). */
  removeFromAll = (row: Row): void => {
    const info = this.info(row);
    this.run(() => this.applyRemoveFromAll(info));
  };

  watchLater = (row: Row): boolean => this.inFolder(WATCH_LATER_FOLDER, row);

  toggleWatchLater = (row: Row): void => this.toggleIn(WATCH_LATER_FOLDER, row);

  createFolder = (name: string): Folder | null => {
    if (this.phase !== 'ready') {
      if (this.phase === 'idle') void this.load();
      return null;
    }
    const clean = cleanFolderName(name);
    if (!clean) return null;
    const lower = clean.toLocaleLowerCase();
    if (RESERVED_FOLDER_NAMES.has(lower) || this.data.userFolders.some(folder => folder.name.toLocaleLowerCase() === lower)) return null;
    const now = Date.now();
    let id = '';
    do {
      this.folderSeq += 1;
      id = `f${now.toString(36)}-${this.folderSeq.toString(36)}`;
    } while (this.hasFolder(id));
    const folder: PersistedFolder = {id, name: clean, createdAt: now};
    this.data.userFolders.push(folder);
    this.changed(true);
    return {...folder};
  };

  renameFolder = (id: string, name: string): boolean => {
    if (this.phase !== 'ready') return false;
    if (id === DEFAULT_FOLDER || id === WATCH_LATER_FOLDER) return false;
    const folder = this.data.userFolders.find(item => item.id === id);
    if (!folder) return false;
    const clean = cleanFolderName(name);
    if (!clean) return false;
    const lower = clean.toLocaleLowerCase();
    if (RESERVED_FOLDER_NAMES.has(lower)) return false;
    if (this.data.userFolders.some(item => item.id !== id && item.name.toLocaleLowerCase() === lower)) return false;
    if (folder.name === clean) return true;
    folder.name = clean;
    this.changed(true);
    return true;
  };

  deleteFolder = (id: string): boolean => {
    if (this.phase !== 'ready') return false;
    if (id === DEFAULT_FOLDER || id === WATCH_LATER_FOLDER) return false;
    const index = this.data.userFolders.findIndex(folder => folder.id === id);
    if (index < 0) return false;
    this.data.userFolders.splice(index, 1);
    for (const record of Array.from(this.data.entries.values())) {
      if (!record.folders.includes(id)) continue;
      const next = record.folders.filter(folder => folder !== id);
      if (next.length) {
        record.folders = next;
      } else {
        this.data.entries.delete(record.key);
        if (!this.data.history.has(record.key)) this.dropAliasesFor(record.key);
      }
    }
    this.changed(true);
    return true;
  };

  /* ------------------------------ History ---------------------------- */

  get historyEnabled(): boolean {
    return (this.account ?? this).data.historyEnabled;
  }

  setHistoryEnabled = (enabled: boolean): void => {
    const next = enabled === true;
    this.run(() => {
      if (this.account) return this.account.setHistoryEnabled(next);
      if (this.data.historyEnabled === next && this.historyPreferenceSet) return;
      this.historyPreferenceSet = true;
      this.data.historyEnabled = next;
      this.changed(true);
    });
  };

  get history(): HistoryItem[] {
    const out: HistoryItem[] = [];
    for (const record of (this.account ?? this).data.history.values()) {
      const foreign = !!this.account && record.origin !== this.scopeKey;
      if (foreign && record.ids[0]?.startsWith('local:')) continue;
      const row = {...this.sandbox(record.live, record.row)};
      if (foreign) delete row.localId;
      out.push({
        key: record.key,
        row,
        at: record.at,
        position: record.completed ? 0 : record.position,
        duration: record.duration,
        completed: record.completed,
        progress: historyProgress(record),
        missing: !foreign && record.missing !== undefined,
        missingReason: foreign ? undefined : record.missingReason,
      });
    }
    out.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  get entries(): CollectionItem[] {
    const out: CollectionItem[] = [];
    for (const record of this.data.entries.values()) {
      out.push({
        key: record.key,
        row: this.sandbox(record.live, record.row),
        folders: record.folders.slice(),
        savedAt: record.savedAt,
        updatedAt: record.updatedAt,
        missing: record.missing !== undefined,
        missingReason: record.missingReason,
      });
    }
    out.sort((a, b) => b.savedAt - a.savedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  completed = (row: Row): boolean => {
    return this.historyRecord(row)?.completed === true;
  };

  removeHistory = (row: Row): void => {
    this.run(() => {
      const owner = this.account ?? this;
      const key = this.historyRecord(row)?.key;
      if (!key || !owner.data.history.delete(key)) return;
      if (!owner.data.entries.has(key)) owner.dropAliasesFor(key);
      owner.changed(true);
    });
  };

  clearHistory = (): void => {
    this.run(() => {
      if (this.account) return this.account.clearHistory();
      this.historyClearedAt = Date.now();
      const keys = Array.from(this.data.history.keys());
      this.data.history.clear();
      for (const key of keys) if (!this.data.entries.has(key)) this.dropAliasesFor(key);
      this.changed(true);
    });
  };

  /* ------------------------ Validity / local link -------------------- */

  missing = (row: Row): boolean => {
    const key = this.locate(this.info(row));
    const entry = key ? this.data.entries.get(key) : undefined;
    if (entry) return entry.missing !== undefined;
    const history = this.historyRecord(row);
    return history?.missing !== undefined && (!this.account || history.origin === this.scopeKey);
  };

  /** Mark a stored resource as no longer available (deleted, denied, changed). */
  markMissing = (row: Row, reason?: string): void => {
    const info = this.info(row);
    const note = textOf(reason, 120);
    this.run(() => {
      const key = this.locate(info);
      const history = this.historyRecord(row);
      const now = Date.now();
      const entry = key ? this.data.entries.get(key) : undefined;
      if (!entry && !history) return;
      if (entry) {
        entry.missing = now;
        entry.updatedAt = now;
        if (note) entry.missingReason = note;
      }
      if (history && (!this.account || history.origin === this.scopeKey)) {
        this.account?.scheduleSave(SAVE_SOON_MS);
        history.missing = now;
        if (note) history.missingReason = note;
      }
      this.changed(true);
    });
  };

  /** Refresh stored metadata from a live row and clear its missing flag. */
  refresh = (row: Row): void => {
    const info = this.info(row);
    this.run(() => {
      const key = this.locate(info);
      const entry = key ? this.data.entries.get(key) : undefined;
      const history = this.historyRecord(row);
      if (!entry && !history) return;
      const now = Date.now();
      if (entry) this.refreshEntry(entry, info, now);
      if (history) {
        history.ids = mergeIds(history.ids, info.ids);
        if (this.account && history.origin !== this.scopeKey) delete history.row.localId;
        history.origin = this.scopeKey;
        history.row = mergeRows(history.row, info.row);
        history.live = this.account ? storedToRow(history.row) : info.live;
        delete history.missing;
        delete history.missingReason;
        (this.account ?? this).indexRecord(history);
        this.account?.scheduleSave(SAVE_SOON_MS);
      }
      this.changed(true);
    });
  };

  markAvailable = (row: Row): void => this.refresh(row);

  /* --------------------------- Private writes ------------------------ */

  private run(op: () => void): void {
    if (this.phase === 'ready') {
      op();
      return;
    }
    this.pendingOps.push(op);
    if (this.phase === 'idle') void this.load();
  }

  private applyRecord(info: RowInfo, seconds: number, duration: number, origin?: string): void {
    if (!this.data.historyEnabled) return;
    if (seconds < HISTORY_MIN_SECONDS) return;
    const completed = duration > 0 && seconds >= duration * HISTORY_DONE_RATIO;
    const now = Date.now();
    const existingKey = this.locate(info);
    const key = existingKey ?? keyForIds(info.ids, info.row);
    const before = this.data.history.get(key);
    const wasCompleted = before?.completed ?? false;
    const existed = !!before;
    const favorite = this.data.entries.get(key);
    const seed = before ?? favorite;
    const ids = seed ? mergeIds(seed.ids, info.ids) : info.ids.slice();
    const row = seed ? mergeRows(seed.row, info.row) : {...info.row};
    if (origin && before?.origin !== origin && !info.row.localId) delete row.localId;
    const position = completed ? 0 : seconds;
    if (before) {
      before.ids = ids;
      before.origin = origin;
      before.row = row;
      before.live = info.live;
      before.at = now;
      before.position = position;
      before.duration = duration;
      before.completed = completed;
      delete before.missing;
      delete before.missingReason;
    } else {
      this.data.history.set(key, {key, ids, row, live: info.live, at: now, position, duration, completed, origin});
    }
    this.registerAliases(ids, row, key);
    this.registerAliases(info.ids, info.row, key);
    if (favorite) this.refreshEntry(favorite, info, now);
    this.trimHistory();
    this.changed(!existed || wasCompleted !== completed);
  }

  private seedFor(key: string, info: RowInfo): {ids: string[]; row: StoredRow} {
    const history = this.data.history.get(key);
    return history ? {ids: mergeIds(history.ids, info.ids), row: mergeRows(history.row, info.row)} : {ids: info.ids.slice(), row: {...info.row}};
  }

  private applyToggleIn(folderId: string, info: RowInfo): void {
    if (!this.hasFolder(folderId)) return;
    const now = Date.now();
    const existingKey = this.locate(info);
    const key = existingKey ?? keyForIds(info.ids, info.row);
    const record = this.data.entries.get(key);
    if (!record) {
      const seed = this.seedFor(key, info);
      const created: EntryRecord = {key, ids: seed.ids, row: seed.row, live: info.live, folders: [folderId], savedAt: now, updatedAt: now};
      this.data.entries.set(key, created);
      this.registerAliases(created.ids, created.row, key);
      this.registerAliases(info.ids, info.row, key);
    } else if (record.folders.includes(folderId)) {
      const next = record.folders.filter(folder => folder !== folderId);
      if (next.length) {
        record.folders = next;
        this.refreshEntry(record, info, now);
      } else {
        this.data.entries.delete(key);
        if (!this.data.history.has(key)) this.dropAliasesFor(key);
      }
    } else {
      record.folders = [...record.folders, folderId];
      this.refreshEntry(record, info, now);
    }
    if (folderId === DEFAULT_FOLDER) this.favoriteRevision++;
    this.changed(true);
  }

  private applyAddTo(folderId: string, info: RowInfo): void {
    if (!this.hasFolder(folderId)) return;
    const now = Date.now();
    const existingKey = this.locate(info);
    const key = existingKey ?? keyForIds(info.ids, info.row);
    const record = this.data.entries.get(key);
    if (!record) {
      const seed = this.seedFor(key, info);
      const created: EntryRecord = {key, ids: seed.ids, row: seed.row, live: info.live, folders: [folderId], savedAt: now, updatedAt: now};
      this.data.entries.set(key, created);
      this.registerAliases(created.ids, created.row, key);
      this.registerAliases(info.ids, info.row, key);
    } else {
      if (!record.folders.includes(folderId)) record.folders = [...record.folders, folderId];
      this.refreshEntry(record, info, now);
    }
    if (folderId === DEFAULT_FOLDER) this.favoriteRevision++;
    this.changed(true);
  }

  private applyRemoveFrom(folderId: string, info: RowInfo): void {
    const key = this.locate(info);
    if (!key) return;
    const record = this.data.entries.get(key);
    if (!record || !record.folders.includes(folderId)) return;
    const next = record.folders.filter(folder => folder !== folderId);
    if (next.length) {
      record.folders = next;
    } else {
      this.data.entries.delete(key);
      if (!this.data.history.has(key)) this.dropAliasesFor(key);
    }
    if (folderId === DEFAULT_FOLDER) this.favoriteRevision++;
    this.changed(true);
  }

  private applyRemoveFromAll(info: RowInfo): void {
    const key = this.locate(info);
    if (!key) return;
    if (!this.data.entries.delete(key)) return;
    if (!this.data.history.has(key)) this.dropAliasesFor(key);
    this.favoriteRevision++;
    this.changed(true);
  }
}

const stores = new Map<string, CollectionStore>();

/** One store per hashed scope for the lifetime of the window. */
export function collectionStoreFor(scope: string): CollectionStore {
  const raw = typeof scope === 'string' ? scope : String(scope ?? '');
  const key = scopeKeyOf(raw);
  let store = stores.get(key);
  if (!store) {
    store = new CollectionStore(raw, key);
    stores.set(key, store);
  }
  return store;
}
