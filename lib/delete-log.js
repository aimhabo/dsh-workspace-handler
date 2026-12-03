/**
 * 门禁 · 删除日志
 *
 * 与「最近审计」分开的一本账：只记**放行的删除操作**（门禁启用时，工具门判定通过、
 * 即将真正执行的 delete/rmdir/unlink）。字段：时间、作用域、会话名称、目标、工具。
 *
 * 设计要点：
 *   · 独立文件 `<data>/delete-log.jsonl`，**不设总条数上限**（按需求；文件只会追加）；
 *   · 按页读取（GUI 每页 20 条，最新在前）；坏行跳过并标记 parseError，不影响整体；
 *   · 序号 = 日志内的时序编号（第 1 条 = 1），GUI 可据此显示。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_DATA_DIR } from './store.js';

export const DEFAULT_DELETE_LOG_PATH = join(DEFAULT_DATA_DIR, 'delete-log.jsonl');

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 200;

function pad(n) {
  return String(n).padStart(2, '0');
}

function stamp(now) {
  const d = now instanceof Date ? now : new Date();
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function safeString(value, max = 512) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/**
 * 追加一条删除记录。失败只报错、不抛（日志不该拦住工具执行）。
 * @param {string} logPath
 * @param {{scope?:string, scopeLabel?:string, workspaceKey?:string|null,
 *          sessionTitle?:string|null, sessionId?:string|null, target?:string, tool?:string}} entry
 */
export function appendDeleteLog(logPath = DEFAULT_DELETE_LOG_PATH, entry = {}, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const record = {
    at: now.toISOString(),
    atLocal: stamp(now),
    scope: safeString(entry.scope, 32) ?? 'unknown',
    scopeLabel: safeString(entry.scopeLabel, 160) ?? null,
    workspaceKey: safeString(entry.workspaceKey, 512) ?? null,
    sessionTitle: safeString(entry.sessionTitle, 200) ?? null,
    sessionId: safeString(entry.sessionId, 200) ?? null,
    target: safeString(entry.target, 1024) ?? null,
    tool: safeString(entry.tool, 64) ?? null,
  };
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    return { ok: false, error: `删除日志写入失败：${error?.message ?? String(error)}` };
  }
  return { ok: true, record };
}

/**
 * 按页读取删除日志（最新在前）。
 * @param {string} logPath
 * @param {{page?:number, pageSize?:number}} options
 * @returns {{ok:boolean, exists:boolean, total:number, page:number, pageSize:number,
 *            pages:number, entries:Array<object>, error:string|null}}
 */
export function readDeleteLog(logPath = DEFAULT_DELETE_LOG_PATH, options = {}) {
  const pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0 ? Math.min(options.pageSize, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  if (!existsSync(logPath)) {
    return { ok: true, exists: false, total: 0, page: 1, pageSize, pages: 0, entries: [], error: null };
  }
  let text;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      exists: true,
      total: 0,
      page: 1,
      pageSize,
      pages: 0,
      entries: [],
      error: `删除日志读取失败：${error?.message ?? String(error)}`,
    };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  const total = lines.length;
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const requested = Number.isInteger(options.page) && options.page > 0 ? options.page : 1;
  const page = pages === 0 ? 1 : Math.min(requested, pages);
  const start = (page - 1) * pageSize;
  const entries = [];
  for (let offset = 0; offset < pageSize; offset += 1) {
    const index = total - 1 - (start + offset); // 最新在前
    if (index < 0) break;
    const line = lines[index];
    try {
      entries.push({ seq: index + 1, ...JSON.parse(line) });
    } catch {
      entries.push({ seq: index + 1, raw: line, parseError: true });
    }
  }
  return { ok: true, exists: true, total, page, pageSize, pages, entries, error: null };
}
