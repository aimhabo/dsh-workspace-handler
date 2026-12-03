/**
 * 门禁 · 状态存储（唯一真身文件）
 *
 * 单文件保存「全局 + 各工作区」的目录授权：
 *
 * {
 *   "version": 1,
 *   "enabled": false,
 *   "defaultLevel": "deny",
 *   "global":    { "entries": { "E:\\x": { "level": "read" } } },
 *   "workspaces":{ "E:\\proj": { "root": "...", "label": "...", "entries": {...} } }
 * }
 *
 * 纪律：
 *   · 读坏 JSON 不覆盖原文件（返回 ok:false，由调用方 fail-closed）；
 *   · 写盘走临时文件 + rename 原子替换，无 BOM；
 *   · 缺失 / 空文件 = 有效空状态（全禁），首次使用自动建；
 *   · 所有条目键必须是绝对路径（normalizePathKey），非法键读时丢弃并记入 invalid。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { normalizeLevel } from './levels.js';
import { isSegmentPrefix, normalizePathKey, pathSegments } from './paths.js';

export const STATE_VERSION = 1;

/** 插件数据目录。 */
export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', 'dsh-workspace-gate');

/** 状态文件默认落点。 */
export const DEFAULT_STATE_PATH = join(DEFAULT_DATA_DIR, 'state.json');

function iso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyWorkspace(root) {
  const normalized = normalizePathKey(root) ?? root;
  const base = win32.basename(normalized) || normalized;
  return { root: normalized, label: base, entries: {}, updatedAt: null };
}

/** 空状态（默认全禁、门禁关闭）。 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    enabled: false,
    defaultLevel: 'deny',
    updatedAt: null,
    updatedBy: null,
    global: { entries: {} },
    workspaces: {},
  };
}

function normalizeEntryValue(value) {
  const level = normalizeLevel(typeof value === 'string' ? value : value?.level);
  if (!level) return null;
  return {
    level,
    updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : null,
  };
}

function normalizeEntries(raw, where, invalid) {
  const entries = {};
  if (raw === null || raw === undefined) return entries;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    invalid.push({ where, key: '(entries)', reason: 'entries 不是对象' });
    return entries;
  }
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = normalizePathKey(rawKey);
    if (key === null) {
      invalid.push({ where, key: String(rawKey), reason: '不是绝对路径' });
      continue;
    }
    const entry = normalizeEntryValue(value);
    if (entry === null) {
      invalid.push({ where, key, reason: `非法级别：${JSON.stringify(value?.level ?? value)}` });
      continue;
    }
    entries[key] = entry;
  }
  return entries;
}

function normalizeWorkspaces(raw, invalid) {
  const workspaces = {};
  if (raw === null || raw === undefined) return workspaces;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    invalid.push({ where: 'workspaces', key: '(workspaces)', reason: 'workspaces 不是对象' });
    return workspaces;
  }
  for (const [rawKey, record] of Object.entries(raw)) {
    const key = normalizePathKey(rawKey);
    if (key === null) {
      invalid.push({ where: 'workspaces', key: String(rawKey), reason: '工作区根不是绝对路径' });
      continue;
    }
    const root = normalizePathKey(record?.root) ?? key;
    const label = typeof record?.label === 'string' && record.label.trim() !== '' ? record.label : win32.basename(root) || root;
    workspaces[key] = {
      root,
      label,
      entries: normalizeEntries(record?.entries, `workspace:${key}`, invalid),
      updatedAt: typeof record?.updatedAt === 'string' ? record.updatedAt : null,
    };
  }
  return workspaces;
}

/**
 * 把磁盘 JSON 收敛成当前 schema。未知版本按「读时兼容」处理，写盘时升级为 v1。
 * @returns {{state:object, invalid:Array<{where:string,key:string,reason:string}>, fromVersion:number|null}}
 */
export function normalizeState(raw) {
  const invalid = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== null && raw !== undefined) invalid.push({ where: 'state', key: '(root)', reason: '状态不是对象' });
    return { state: emptyState(), invalid, fromVersion: null };
  }
  const fromVersion = Number.isInteger(raw.version) ? raw.version : null;
  const state = emptyState();
  state.enabled = raw.enabled === true;
  state.defaultLevel = normalizeLevel(raw.defaultLevel) ?? 'deny';
  state.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  state.updatedBy = typeof raw.updatedBy === 'string' ? raw.updatedBy : null;
  state.global = { entries: normalizeEntries(raw.global?.entries, 'global', invalid) };
  state.workspaces = normalizeWorkspaces(raw.workspaces, invalid);
  return { state, invalid, fromVersion };
}

/** 序列化为写盘 payload（字段顺序固定）。 */
export function serializeState(state) {
  const payload = {
    version: STATE_VERSION,
    enabled: state.enabled === true,
    defaultLevel: normalizeLevel(state.defaultLevel) ?? 'deny',
    updatedAt: state.updatedAt ?? null,
    updatedBy: state.updatedBy ?? null,
    global: { entries: {} },
    workspaces: {},
  };
  for (const [key, entry] of Object.entries(state.global?.entries ?? {})) {
    payload.global.entries[key] = { level: entry.level, updatedAt: entry.updatedAt ?? null };
  }
  for (const [key, record] of Object.entries(state.workspaces ?? {})) {
    const entries = {};
    for (const [entryKey, entry] of Object.entries(record?.entries ?? {})) {
      entries[entryKey] = { level: entry.level, updatedAt: entry.updatedAt ?? null };
    }
    payload.workspaces[key] = {
      root: record?.root ?? key,
      label: record?.label ?? '',
      entries,
      updatedAt: record?.updatedAt ?? null,
    };
  }
  return payload;
}

/**
 * 读状态。永不抛异常。
 * @returns {{ok:boolean, exists:boolean, state:object, invalid:Array, fromVersion:number|null, error:string|null}}
 */
export function readState(statePath = DEFAULT_STATE_PATH) {
  if (typeof statePath !== 'string' || statePath.trim() === '') {
    return { ok: false, exists: false, state: emptyState(), invalid: [], fromVersion: null, error: '状态文件路径为空' };
  }
  if (!existsSync(statePath)) {
    return { ok: true, exists: false, state: emptyState(), invalid: [], fromVersion: null, error: null };
  }
  let text;
  try {
    text = readFileSync(statePath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      exists: true,
      state: emptyState(),
      invalid: [],
      fromVersion: null,
      error: `状态文件读取失败：${error?.message ?? String(error)}`,
    };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.trim() === '') {
    return { ok: true, exists: true, state: emptyState(), invalid: [], fromVersion: null, error: null };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      exists: true,
      state: emptyState(),
      invalid: [],
      fromVersion: null,
      error: `状态文件不是合法 JSON（${error?.message ?? String(error)}）—— 修好前拒绝覆盖它，并拒绝放行任何受管路径`,
    };
  }
  const normalized = normalizeState(raw);
  return { ok: true, exists: true, ...normalized, error: null };
}

/**
 * 原子写状态。失败抛异常（由 service 转成 {ok:false,error}）。
 * @returns {{path:string, bytes:number}}
 */
export function writeState(statePath, state, now = new Date(), by = 'gui') {
  if (typeof statePath !== 'string' || statePath.trim() === '') throw new Error('状态文件路径为空');
  const next = { ...state, updatedAt: iso(now), updatedBy: by };
  const payload = serializeState(next);
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, statePath);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 清理失败忽略 */
    }
    throw new Error(`状态写入失败：${error?.message ?? String(error)}`);
  }
  next.updatedAt = payload.updatedAt;
  next.updatedBy = payload.updatedBy;
  return { path: statePath, bytes: Buffer.byteLength(text, 'utf8'), state: next };
}

/** 首次使用时确保状态文件存在（缺失则写空状态）。 */
export function ensureStateFile(statePath = DEFAULT_STATE_PATH, now = new Date()) {
  if (existsSync(statePath)) return { ok: true, created: false, path: statePath };
  const written = writeState(statePath, emptyState(), now, 'init');
  return { ok: true, created: true, path: written.path };
}

// ── 查询辅助 ───────────────────────────────────────────────────────────────

/** 在条目表里找大小写不敏感的已有键。 */
export function findEntryKey(entries, normalizedKey) {
  if (typeof normalizedKey !== 'string') return null;
  const lower = normalizedKey.toLowerCase();
  for (const key of Object.keys(entries ?? {})) {
    if (String(key).toLowerCase() === lower) return key;
  }
  return null;
}

/** 在工作区表里找大小写不敏感的已有根键。 */
export function findWorkspaceKey(workspaces, normalizedRoot) {
  if (typeof normalizedRoot !== 'string') return null;
  const lower = normalizedRoot.toLowerCase();
  for (const key of Object.keys(workspaces ?? {})) {
    if (normalizePathKey(key)?.toLowerCase() === lower) return key;
  }
  return null;
}

/** 条目统计。 */
export function countsOf(entries) {
  const counts = { total: 0, deny: 0, read: 0, write: 0, full: 0 };
  for (const entry of Object.values(entries ?? {})) {
    counts.total += 1;
    const level = normalizeLevel(entry?.level);
    if (level) counts[level] += 1;
  }
  return counts;
}

/**
 * 会话 cwd → 当前生效的工作区键：精确命中优先，否则取「是 cwd 祖先」的最深已配置工作区根。
 */
export function deepestConfiguredAncestor(workspaces, cwdKey) {
  const normalizedCwd = normalizePathKey(cwdKey);
  if (!normalizedCwd) return null;
  const exact = findWorkspaceKey(workspaces, normalizedCwd);
  if (exact !== null) return exact;
  let best = null;
  let bestSegments = -1;
  for (const key of Object.keys(workspaces ?? {})) {
    const normalized = normalizePathKey(key);
    if (!normalized || !isSegmentPrefix(normalized, normalizedCwd)) continue;
    const segments = pathSegments(normalized).length;
    if (segments > bestSegments) {
      best = key;
      bestSegments = segments;
    }
  }
  return best;
}

// ── 纯变更函数（返回新状态；调用方先校验） ────────────────────────────────

export function withEntry(state, { scope, workspace, key, level, now, by }) {
  const next = clone(state);
  const stamp = iso(now);
  next.updatedAt = stamp;
  next.updatedBy = by ?? 'gui';
  const normalizedKey = normalizePathKey(key);
  if (normalizedKey === null) throw new Error(`不是绝对路径：${String(key)}`);
  const normalizedLevel = normalizeLevel(level);
  if (normalizedLevel === null) throw new Error(`非法级别：${String(level)}`);

  const put = (entries) => {
    const existing = findEntryKey(entries, normalizedKey);
    entries[existing ?? normalizedKey] = { level: normalizedLevel, updatedAt: stamp };
  };

  if (scope === 'global') {
    put(next.global.entries);
    return next;
  }
  if (scope !== 'workspace') throw new Error(`非法作用域：${String(scope)}`);
  const normalizedRoot = normalizePathKey(workspace);
  if (normalizedRoot === null) throw new Error(`工作区不是绝对路径：${String(workspace)}`);
  const existingWs = findWorkspaceKey(next.workspaces, normalizedRoot);
  const wsKey = existingWs ?? normalizedRoot;
  if (!next.workspaces[wsKey]) next.workspaces[wsKey] = emptyWorkspace(normalizedRoot);
  const record = next.workspaces[wsKey];
  record.root = normalizePathKey(record.root) ?? normalizedRoot;
  record.label = typeof record.label === 'string' && record.label !== '' ? record.label : win32.basename(record.root) || record.root;
  put(record.entries);
  record.updatedAt = stamp;
  return next;
}

export function withoutEntry(state, { scope, workspace, key, now, by }) {
  const next = clone(state);
  const stamp = iso(now);
  next.updatedAt = stamp;
  next.updatedBy = by ?? 'gui';
  const normalizedKey = normalizePathKey(key);
  if (normalizedKey === null) throw new Error(`不是绝对路径：${String(key)}`);
  const remove = (entries) => {
    const existing = findEntryKey(entries, normalizedKey);
    if (existing === null) throw new Error('条目不存在');
    delete entries[existing];
  };
  if (scope === 'global') {
    remove(next.global.entries);
    return next;
  }
  if (scope !== 'workspace') throw new Error(`非法作用域：${String(scope)}`);
  const normalizedRoot = normalizePathKey(workspace);
  if (normalizedRoot === null) throw new Error(`工作区不是绝对路径：${String(workspace)}`);
  const existingWs = findWorkspaceKey(next.workspaces, normalizedRoot);
  if (existingWs === null) throw new Error('工作区没有设置');
  const record = next.workspaces[existingWs];
  remove(record.entries);
  record.updatedAt = stamp;
  return next;
}

export function withWorkspace(state, { root, label, now, by }) {
  const next = clone(state);
  const stamp = iso(now);
  const normalizedRoot = normalizePathKey(root);
  if (normalizedRoot === null) throw new Error(`工作区不是绝对路径：${String(root)}`);
  next.updatedAt = stamp;
  next.updatedBy = by ?? 'gui';
  const existing = findWorkspaceKey(next.workspaces, normalizedRoot);
  const wsKey = existing ?? normalizedRoot;
  if (!next.workspaces[wsKey]) next.workspaces[wsKey] = emptyWorkspace(normalizedRoot);
  const record = next.workspaces[wsKey];
  record.root = normalizedRoot;
  if (typeof label === 'string' && label.trim() !== '') record.label = label.trim();
  record.updatedAt = stamp;
  return next;
}

export function withoutWorkspace(state, { workspace, now, by }) {
  const next = clone(state);
  const stamp = iso(now);
  const normalizedRoot = normalizePathKey(workspace);
  if (normalizedRoot === null) throw new Error(`工作区不是绝对路径：${String(workspace)}`);
  const existing = findWorkspaceKey(next.workspaces, normalizedRoot);
  if (existing === null) throw new Error('工作区没有设置');
  delete next.workspaces[existing];
  next.updatedAt = stamp;
  next.updatedBy = by ?? 'gui';
  return next;
}

export function withEnabled(state, { enabled, now, by }) {
  const next = clone(state);
  next.enabled = enabled === true;
  next.updatedAt = iso(now);
  next.updatedBy = by ?? 'gui';
  return next;
}
