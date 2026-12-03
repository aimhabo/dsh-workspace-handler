/**
 * 路径工具：归一化、真身路径、按段最长前缀。
 *
 * 判定安全的核心文件，全部纯函数（除 realpath / existsSync 探测外无副作用）。
 * Windows 语义：统一用 `win32`，不用默认 `path`（跨平台一致）。
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, win32 } from 'node:path';

const DRIVE_ROOT = /^([A-Za-z]):[\\/]*$/;

/**
 * 归一化绝对路径键：`win32.resolve`（展开 `.`/`..`）→ 去尾分隔符 → 盘符大写。
 * 不改路径段大小写（保留户主写法；比较时再忽略大小写）。
 * 非绝对路径 → null。
 */
export function normalizePathKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^['"`]|['"`]$/g, '');
  if (trimmed === '' || !win32.isAbsolute(trimmed)) return null;
  let resolved = win32.resolve(trimmed);
  const rootHit = DRIVE_ROOT.exec(resolved);
  if (rootHit) return `${rootHit[1].toUpperCase()}:\\`;
  resolved = resolved.replace(/[\\/]+$/, '');
  const drive = /^([A-Za-z]):/.exec(resolved);
  if (drive) resolved = `${drive[1].toUpperCase()}${resolved.slice(1)}`;
  return resolved;
}

/** 路径键 → 段数组（小写，忽略空段）。`E:\` → `['e:']`。 */
export function pathSegments(key) {
  return String(key ?? '')
    .toLowerCase()
    .split(/[\\/]+/)
    .filter((segment) => segment !== '');
}

/** prefix 是否按整段命中 target（`E:\a\b` 命中 `E:\a\b\c`，不命中 `E:\a\bc`）。 */
export function isSegmentPrefix(prefixKey, targetKey) {
  const a = pathSegments(prefixKey);
  const b = pathSegments(targetKey);
  if (a.length === 0 || a.length > b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 在条目集合里找目标路径的最长前缀命中。
 * @param {Record<string,{level:string,updatedAt?:string}>|Array<{key:string,level:string}>} entries
 * @param {string} targetPath
 * @returns {{key:string, raw:string, level:string, segments:number}|null}
 */
export function longestPrefixMatch(entries, targetPath) {
  const targetKey = normalizePathKey(targetPath);
  if (targetKey === null) return null;
  const list = Array.isArray(entries)
    ? entries
    : Object.entries(entries && typeof entries === 'object' ? entries : {}).map(([key, value]) => ({ key, ...(value ?? {}) }));
  let best = null;
  let bestSegments = -1;
  let bestLength = -1;
  for (const entry of list) {
    if (!entry || typeof entry.key !== 'string') continue;
    const key = normalizePathKey(entry.key);
    if (key === null || !isSegmentPrefix(key, targetKey)) continue;
    const segments = pathSegments(key).length;
    if (segments > bestSegments || (segments === bestSegments && key.length > bestLength)) {
      best = { key, raw: typeof entry.raw === 'string' ? entry.raw : entry.key, level: entry.level, segments };
      bestSegments = segments;
      bestLength = key.length;
    }
  }
  return best;
}

/** 两个路径是否指向同一处（按归一化键比较，忽略大小写）。 */
export function samePath(a, b) {
  const left = normalizePathKey(a);
  const right = normalizePathKey(b);
  return left !== null && right !== null && left.toLowerCase() === right.toLowerCase();
}

/**
 * 真身路径：目标 realpath；目标不存在时取「最深已存在祖先 realpath + 剩余片段」。
 * 这样 junction / 符号链接绕行也会被识别；realpath 失败退回字面路径（不放大权限）。
 * @returns {{ok:boolean, realPath?:string, top?:string, root?:string, error?:string}}
 */
export function topSegmentOf(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    return { ok: false, error: '路径为空' };
  }
  if (!win32.isAbsolute(targetPath.trim())) {
    return { ok: false, error: `不是绝对路径：${targetPath}` };
  }
  let absolute;
  try {
    absolute = win32.resolve(targetPath);
  } catch (error) {
    return { ok: false, error: `路径无法解析：${error?.message ?? String(error)}` };
  }

  let probe = absolute;
  for (;;) {
    if (existsSync(probe)) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realAncestor = probe;
  try {
    realAncestor = realpathSync(probe);
  } catch {
    /* realpath 失败：退回字面路径，判定不会因此放宽 */
  }
  const remainder = absolute.slice(probe.length);
  const realPath = `${realAncestor}${remainder}`;
  const parsed = win32.parse(realPath);
  const relative = realPath.slice(parsed.root.length);
  const top = relative.split(/[\\/]+/).filter(Boolean)[0] ?? null;
  return { ok: true, realPath: normalizePathKey(realPath) ?? realPath, top, root: parsed.root };
}

/** Windows 绝对路径 token（盘符 / UNC）。 */
export function isAbsolutePathToken(token) {
  if (typeof token !== 'string') return false;
  const value = token.trim().replace(/^['"`]|['"`]$/g, '');
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

/** 值是否「看起来像路径」：绝对路径，或带分隔符的相对路径（纯标识符不算）。 */
export function looksLikePathValue(value) {
  if (typeof value !== 'string') return false;
  const token = value.trim().replace(/^['"`]|['"`]$/g, '');
  if (token === '' || token.length > 2048) return false;
  if (isAbsolutePathToken(token)) return true;
  return /[\\/]/.test(token) && !/[\r\n]/.test(token) && !/^[-=]/.test(token);
}

/** 相对路径按 base 解析成绝对路径；失败返回 null。 */
export function resolveAgainst(base, value) {
  if (isAbsolutePathToken(value)) return normalizePathKey(value);
  if (!base) return null;
  try {
    const resolved = win32.resolve(base, value);
    return normalizePathKey(resolved);
  } catch {
    return null;
  }
}

/** 展示用：把工作区根前缀省略成 `.` 开头的相对路径（非必需，UI 可用完整路径）。 */
export function relativize(base, target) {
  const baseKey = normalizePathKey(base);
  const targetKey = normalizePathKey(target);
  if (!baseKey || !targetKey) return target;
  if (!isSegmentPrefix(baseKey, targetKey)) return target;
  const rest = targetKey.slice(baseKey.length).replace(/^[\\/]+/, '');
  return rest === '' ? '.\\' : `.\\${rest}`;
}
