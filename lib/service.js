/**
 * 门禁 · 业务层：配置、判定、报告、写动作。
 *
 * 判定内核 `resolveTarget` 是纯函数；所有写动作都走「读状态 → 纯变更 → 原子写 + 审计」。
 */

import { appendAudit, clearAudit, DEFAULT_LOG_PATH, DEFAULT_MAX_ENTRIES, readAudit } from './audit.js';
import { DEFAULT_DELETE_LOG_PATH } from './delete-log.js';
import { allowedOps, denyReason, LEVEL_LABEL, levelAllows, levelTable, normalizeLevel, OP_LABEL, OPS } from './levels.js';
import { longestPrefixMatch, normalizePathKey, topSegmentOf } from './paths.js';
import {
  countsOf,
  deepestConfiguredAncestor,
  DEFAULT_STATE_PATH,
  ensureStateFile,
  findWorkspaceKey,
  readState,
  withEnabled,
  withEntry,
  withWorkspace,
  withoutEntry,
  withoutWorkspace,
  writeState,
} from './store.js';
import { collectTargets } from './toolgate.js';

/** 配置收敛：每个字段都有默认值 + 类型收敛。 */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  const str = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback);
  const int = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  return {
    statePath: str(input.statePath, DEFAULT_STATE_PATH),
    auditPath: str(input.auditPath, DEFAULT_LOG_PATH),
    deleteLogPath: str(input.deleteLogPath, DEFAULT_DELETE_LOG_PATH),
    auditMaxEntries: int(input.auditMaxEntries, DEFAULT_MAX_ENTRIES),
    toolGate: input.toolGate !== false,
    autoCreateStateFile: input.autoCreateStateFile !== false,
    pickerStartDir: str(input.pickerStartDir, undefined),
  };
}

/** 读状态并保证首次使用有文件；坏文件不覆盖。 */
export function readStateForWrite(cfg, now = new Date()) {
  if (cfg.autoCreateStateFile) {
    try {
      ensureStateFile(cfg.statePath, now);
    } catch (error) {
      return { ok: false, error: `状态文件初始化失败：${error?.message ?? String(error)}` };
    }
  }
  const loaded = readState(cfg.statePath);
  if (!loaded.ok) {
    return {
      ok: false,
      error: `${loaded.error} —— 拒绝在状态文件不可解析时覆盖它（请先修好或删除该文件）`,
    };
  }
  return { ok: true, state: loaded.state, exists: loaded.exists, invalid: loaded.invalid, fromVersion: loaded.fromVersion };
}

/** 写状态 + 可选审计。 */
export function commitState(cfg, next, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  let written;
  try {
    written = writeState(cfg.statePath, next, now, options.by ?? 'gui');
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (options.audit) appendAudit(cfg.auditPath, options.audit, { now, maxEntries: cfg.auditMaxEntries });
  return { ok: true, path: written.path, bytes: written.bytes };
}

// ── 视图 ───────────────────────────────────────────────────────────────────

function entryView(key, entry) {
  const level = normalizeLevel(entry?.level) ?? 'deny';
  return {
    key,
    raw: key,
    level,
    levelLabel: LEVEL_LABEL[level] ?? level,
    allowedOps: allowedOps(level),
    allowedLabels: allowedOps(level).map((op) => OP_LABEL[op]),
    updatedAt: entry?.updatedAt ?? null,
  };
}

/** 条目表 → 视图（按路径排序）。 */
export function entriesView(entries) {
  return Object.entries(entries ?? {})
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, entry]) => entryView(key, entry));
}

/** 工作区表 → 视图。 */
export function workspacesView(workspaces) {
  return Object.entries(workspaces ?? {})
    .map(([key, record]) => ({
      key,
      root: record?.root ?? key,
      label: record?.label ?? key,
      entries: entriesView(record?.entries),
      counts: countsOf(record?.entries),
      updatedAt: record?.updatedAt ?? null,
    }))
    .sort((a, b) => a.root.localeCompare(b.root));
}

/** 全量报告（GUI 每次刷新都重新读盘，不缓存）。 */
export function buildReport(cfg, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const loaded = readState(cfg.statePath);
  const state = loaded.state;
  const auditLimit = Number.isInteger(options.auditLimit) && options.auditLimit > 0 ? Math.min(options.auditLimit, 200) : 10;
  const audit = readAudit(cfg.auditPath, auditLimit);

  const registeredMap = new Map();
  for (const item of Array.isArray(options.registered) ? options.registered : []) {
    const root = normalizePathKey(item?.root);
    if (root === null) continue;
    registeredMap.set(root.toLowerCase(), {
      id: item?.id ?? null,
      root,
      label: typeof item?.label === 'string' && item.label !== '' ? item.label : root,
      configured: false,
    });
  }
  for (const [key, record] of Object.entries(state.workspaces ?? {})) {
    const lower = key.toLowerCase();
    const existing = registeredMap.get(lower);
    if (existing) {
      existing.configured = true;
      if (record?.label) existing.label = record.label;
    } else {
      registeredMap.set(lower, { id: null, root: key, label: record?.label ?? key, configured: true });
    }
  }
  const workspacesRegistered = [...registeredMap.values()].sort((a, b) => {
    const left = a.label || a.root;
    const right = b.label || b.root;
    return left.localeCompare(right);
  });

  return {
    ok: true,
    name: options.name ?? 'dsh-workspace-handler',
    version: options.version ?? '',
    now: now.toISOString(),
    enabled: state.enabled === true,
    defaultLevel: normalizeLevel(state.defaultLevel) ?? 'deny',
    defaultLevelLabel: LEVEL_LABEL[normalizeLevel(state.defaultLevel) ?? 'deny'],
    levels: levelTable(),
    global: {
      entries: entriesView(state.global?.entries),
      counts: countsOf(state.global?.entries),
    },
    workspaces: workspacesView(state.workspaces),
    workspacesRegistered,
    features: {
      picker: options.picker === true,
      pickerKind: options.pickerKind ?? null,
      toolGate: cfg.toolGate !== false,
    },
    paths: { state: cfg.statePath, audit: cfg.auditPath, deleteLog: cfg.deleteLogPath ?? null },
    files: {
      stateExists: loaded.exists === true,
      stateError: loaded.ok ? null : loaded.error,
      invalid: loaded.invalid ?? [],
      fromVersion: loaded.fromVersion ?? null,
    },
    audit: { ok: audit.ok, total: audit.total ?? 0, entries: audit.entries, error: audit.error ?? null },
  };
}

export function levelInfo() {
  return {
    levels: levelTable(),
    defaultLevel: 'deny',
    defaultLevelLabel: LEVEL_LABEL.deny,
    opLabels: OP_LABEL,
  };
}

// ── 判定内核（纯函数） ─────────────────────────────────────────────────────

/**
 * 解析目标路径的生效级别。
 * 作用域优先：工作区命中即覆盖全局；同作用域内最长前缀优先；都不命中 → defaultLevel。
 * @param {object} state normalizeState 后的状态
 * @param {{workspaceKey?:string|null, path:string, op:string}} input
 */
export function resolveTarget(state, input) {
  const op = typeof input?.op === 'string' ? input.op : 'read';
  if (!OPS.includes(op)) {
    return { ok: false, allowed: false, error: `非法操作：${String(input?.op)}`, op, target: String(input?.path ?? '') };
  }
  const top = topSegmentOf(input?.path);
  if (!top.ok) {
    return {
      ok: false,
      allowed: false,
      error: top.error ?? '路径无法解析',
      op,
      opLabel: OP_LABEL[op],
      target: String(input?.path ?? ''),
      level: 'deny',
      levelLabel: LEVEL_LABEL.deny,
      allowedOps: [],
      allowedLabels: [],
      scope: 'default',
      matchedKey: null,
      workspaceKey: null,
      inScope: false,
    };
  }

  const workspaceKey = normalizePathKey(input?.workspaceKey) ?? null;
  const existingWs = workspaceKey !== null ? findWorkspaceKey(state?.workspaces, workspaceKey) : null;
  const wsEntries = existingWs !== null ? state.workspaces[existingWs]?.entries : null;
  const wsHit = wsEntries ? longestPrefixMatch(wsEntries, top.realPath) : null;
  const gHit = longestPrefixMatch(state?.global?.entries ?? {}, top.realPath);
  const hit = wsHit ?? gHit;
  const scope = wsHit ? 'workspace' : gHit ? 'global' : 'default';
  const level = hit ? normalizeLevel(hit.level) ?? 'deny' : normalizeLevel(state?.defaultLevel) ?? 'deny';
  const allowed = levelAllows(level, op);
  return {
    ok: true,
    allowed,
    op,
    opLabel: OP_LABEL[op],
    target: top.realPath,
    level,
    levelLabel: LEVEL_LABEL[level] ?? level,
    allowedOps: allowedOps(level),
    allowedLabels: allowedOps(level).map((item) => OP_LABEL[item]),
    scope,
    matchedKey: hit?.key ?? null,
    workspaceKey: existingWs ?? workspaceKey,
    inScope: hit !== null,
  };
}

/** 会话 cwd → 生效工作区键（精确 / 最深已配置祖先）。 */
export function workspaceKeyForCwd(state, cwd) {
  const key = normalizePathKey(cwd);
  if (key === null) return null;
  return deepestConfiguredAncestor(state?.workspaces ?? {}, key);
}

/**
 * 通道层判定（HTTP / 模型只读工具）。每次读盘 + 写审计。
 */
export function check(cfg, input) {
  const channel = typeof input?.channel === 'string' && input.channel !== '' ? input.channel : 'gui';
  const now = new Date();
  const loaded = readState(cfg.statePath);
  if (!loaded.ok) {
    appendAudit(
      cfg.auditPath,
      {
        channel,
        tool: input?.tool ?? 'check',
        op: input?.op ?? 'read',
        target: typeof input?.path === 'string' ? input.path : null,
        scope: 'state',
        allowed: false,
        reason: loaded.error,
      },
      { now, maxEntries: cfg.auditMaxEntries },
    );
    return { ok: false, allowed: false, error: loaded.error, op: input?.op ?? 'read', target: String(input?.path ?? '') };
  }
  const state = loaded.state;
  const workspaceArg = typeof input?.workspace === 'string' && input.workspace.trim() !== '' ? input.workspace : null;
  const workspaceKey = workspaceArg !== null ? workspaceKeyForCwd(state, workspaceArg) ?? normalizePathKey(workspaceArg) : null;
  const decision = resolveTarget(state, { workspaceKey, path: input?.path, op: input?.op ?? 'read' });
  appendAudit(
    cfg.auditPath,
    {
      channel,
      tool: input?.tool ?? 'check',
      op: decision.op ?? input?.op,
      target: decision.target ?? (typeof input?.path === 'string' ? input.path : null),
      scope: decision.scope,
      matchedKey: decision.matchedKey,
      level: decision.level,
      allowed: decision.allowed === true,
      reason: decision.allowed === true ? '命中授权' : '未命中或级别不足',
    },
    { now, maxEntries: cfg.auditMaxEntries },
  );
  return {
    ...decision,
    enabled: state.enabled === true,
    stateReadOk: true,
    stateExists: loaded.exists,
  };
}

/**
 * 工具门判定：收集目标 → 逐个解析 → 第一个拒绝即返回。
 * @param {object} cfg
 * @param {{tool:string, args:*, cwd?:string|null, workspaceKey?:string|null, channel?:string}} input
 */
export function checkTool(cfg, input) {
  const now = new Date();
  const collected = collectTargets(input?.tool, input?.args, { cwd: input?.cwd ?? null });
  if (collected.skipped === true || collected.targets.length === 0) {
    return { ok: true, allowed: true, decisions: [], skipped: collected.skipped === true, stateReadOk: true };
  }
  const loaded = readState(cfg.statePath);
  if (!loaded.ok) {
    const denied = collected.targets.map((target) => ({
      ...target,
      decision: { ok: false, allowed: false, error: loaded.error, op: target.op, target: target.path, scope: 'state' },
    }));
    return { ok: false, allowed: false, error: loaded.error, decisions: denied, stateReadOk: false };
  }
  const state = loaded.state;
  const workspaceKey =
    input?.workspaceKey !== undefined && input.workspaceKey !== null
      ? input.workspaceKey
      : workspaceKeyForCwd(state, input?.cwd);
  const decisions = collected.targets.map((target) => ({
    ...target,
    decision: resolveTarget(state, { workspaceKey, path: target.path, op: target.op }),
  }));
  const firstDeny =
    decisions.find((item) => item.decision.ok === false) ??
    decisions.find((item) => item.decision.allowed === false) ??
    null;
  // 审计：只记被拒绝的、以及命中了设置的（避免"未配置路径"刷屏）
  for (const item of decisions) {
    if (item.decision.ok !== false && item.decision.allowed !== false && item.decision.inScope !== true) continue;
    appendAudit(
      cfg.auditPath,
      {
        channel: typeof input?.channel === 'string' ? input.channel : 'tools/pre-execute',
        tool: collected.tool,
        op: item.decision.op ?? item.op,
        target: item.decision.target ?? item.path,
        scope: item.decision.scope,
        matchedKey: item.decision.matchedKey ?? null,
        level: item.decision.level ?? null,
        allowed: item.decision.allowed === true,
        reason: item.decision.ok === false ? item.decision.error : item.decision.allowed ? '命中授权' : '未命中或级别不足',
      },
      { now, maxEntries: cfg.auditMaxEntries },
    );
  }
  if (firstDeny === null) {
    return {
      ok: true,
      allowed: true,
      decisions,
      stateReadOk: true,
      workspaceKey: workspaceKey ?? null,
      enabled: state.enabled === true,
    };
  }
  const decision = firstDeny.decision;
  return {
    ok: true,
    allowed: false,
    decisions,
    stateReadOk: true,
    workspaceKey: workspaceKey ?? null,
    enabled: state.enabled === true,
    reason: denyReason({
      tool: collected.tool,
      target: decision.target ?? firstDeny.path,
      op: decision.op ?? firstDeny.op,
      level: decision.level,
      scope: decision.scope,
      matchedKey: decision.matchedKey,
      error: decision.ok === false ? decision.error : undefined,
    }),
  };
}

// ── 写动作 ─────────────────────────────────────────────────────────────────

function nowOf(options) {
  return options?.now instanceof Date ? options.now : new Date();
}

function auditEntry(overrides) {
  return { channel: 'gui', allowed: true, ...overrides };
}

/** 增/改一条目录授权。 */
export function setEntry(cfg, input) {
  const now = nowOf(input);
  const scope = input?.scope === 'workspace' ? 'workspace' : input?.scope === 'global' ? 'global' : null;
  if (scope === null) return { ok: false, error: `作用域只接受 global / workspace，收到：${String(input?.scope)}` };
  const level = normalizeLevel(input?.level);
  if (level === null) return { ok: false, error: `非法级别：${String(input?.level)}` };
  if (level === 'deny' && input?.allowDeny !== true) {
    return { ok: false, error: '条目只支持 读 / 读写 / 读写删 三档（deny 仅作为默认值）' };
  }
  const loaded = readStateForWrite(cfg, now);
  if (!loaded.ok) return loaded;
  let next;
  try {
    next = withEntry(loaded.state, { scope, workspace: input?.workspace, key: input?.path, level, now, by: input?.by ?? 'gui' });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const written = commitState(cfg, next, {
    now,
    by: input?.by ?? 'gui',
    audit: auditEntry({
      tool: 'set-entry',
      op: 'set-entry',
      target: normalizePathKey(input?.path) ?? String(input?.path ?? ''),
      scope: scope === 'workspace' ? `workspace:${normalizePathKey(input?.workspace) ?? ''}` : 'global',
      matchedKey: normalizePathKey(input?.path) ?? null,
      level,
      reason: '设置目录授权',
    }),
  });
  if (!written.ok) return written;
  return {
    ok: true,
    scope,
    workspace: scope === 'workspace' ? normalizePathKey(input?.workspace) : null,
    key: normalizePathKey(input?.path),
    level,
    levelLabel: LEVEL_LABEL[level],
    path: written.path,
    bytes: written.bytes,
  };
}

/** 删除一条目录授权。 */
export function removeEntry(cfg, input) {
  const now = nowOf(input);
  const scope = input?.scope === 'workspace' ? 'workspace' : input?.scope === 'global' ? 'global' : null;
  if (scope === null) return { ok: false, error: `作用域只接受 global / workspace，收到：${String(input?.scope)}` };
  const loaded = readStateForWrite(cfg, now);
  if (!loaded.ok) return loaded;
  let next;
  try {
    next = withoutEntry(loaded.state, { scope, workspace: input?.workspace, key: input?.path, now, by: input?.by ?? 'gui' });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const written = commitState(cfg, next, {
    now,
    by: input?.by ?? 'gui',
    audit: auditEntry({
      tool: 'remove-entry',
      op: 'remove-entry',
      target: normalizePathKey(input?.path) ?? String(input?.path ?? ''),
      scope: scope === 'workspace' ? `workspace:${normalizePathKey(input?.workspace) ?? ''}` : 'global',
      matchedKey: normalizePathKey(input?.path) ?? null,
      reason: '移除目录授权',
    }),
  });
  if (!written.ok) return written;
  return { ok: true, scope, key: normalizePathKey(input?.path), path: written.path, bytes: written.bytes };
}

/** 登记 / 移除 / 重命名工作区设置。 */
export function editWorkspace(cfg, input) {
  const now = nowOf(input);
  const loaded = readStateForWrite(cfg, now);
  if (!loaded.ok) return loaded;
  const action = input?.action;
  let next;
  try {
    if (action === 'add') {
      next = withWorkspace(loaded.state, { root: input?.root, label: input?.label, now, by: input?.by ?? 'gui' });
    } else if (action === 'remove') {
      next = withoutWorkspace(loaded.state, { workspace: input?.root, now, by: input?.by ?? 'gui' });
    } else if (action === 'rename') {
      next = withWorkspace(loaded.state, { root: input?.root, label: input?.label, now, by: input?.by ?? 'gui' });
    } else {
      return { ok: false, error: `action 只接受 add / remove / rename，收到：${String(action)}` };
    }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const written = commitState(cfg, next, {
    now,
    by: input?.by ?? 'gui',
    audit: auditEntry({
      tool: `workspace-${String(action)}`,
      op: `workspace-${String(action)}`,
      target: normalizePathKey(input?.root) ?? String(input?.root ?? ''),
      scope: 'workspace',
      reason: `${String(action)} 工作区设置`,
    }),
  });
  if (!written.ok) return written;
  return { ok: true, action, root: normalizePathKey(input?.root), label: input?.label, path: written.path, bytes: written.bytes };
}

/** 门禁总开关。 */
export function setEnabled(cfg, input) {
  const now = nowOf(input);
  const enabled = input?.enabled === true;
  const loaded = readStateForWrite(cfg, now);
  if (!loaded.ok) return loaded;
  let next;
  try {
    next = withEnabled(loaded.state, { enabled, now, by: input?.by ?? 'gui' });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const written = commitState(cfg, next, {
    now,
    by: input?.by ?? 'gui',
    audit: auditEntry({
      tool: 'set-enabled',
      op: 'set-enabled',
      target: null,
      scope: 'state',
      level: null,
      allowed: true,
      reason: enabled ? '启用门禁' : '停用门禁',
    }),
  });
  if (!written.ok) return written;
  return { ok: true, enabled, path: written.path, bytes: written.bytes };
}

export { clearAudit, readAudit };
