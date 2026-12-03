/**
 * 级别与操作：读 / 读写 / 读写删（引擎内部另有 deny 作为默认值）。
 *
 * 操作排位：traverse(1) < read(2) < write(3) < delete(4)
 * 级别排位：deny(0)   < read(2) < write(3) < full(4)
 * `levelAllows(level, op)` = 级别排位 >= 操作排位。
 */

export const LEVELS = ['deny', 'read', 'write', 'full'];

/** UI 实际暴露的三档（deny 只作默认值 / 内部值）。 */
export const GRANT_LEVELS = ['read', 'write', 'full'];

export const LEVEL_LABEL = {
  deny: '禁',
  read: '读',
  write: '读写',
  full: '读写删',
};

export const LEVEL_HINT = {
  deny: '不允许任何操作（默认值）',
  read: '只允许浏览与读取，不允许写入或删除',
  write: '允许浏览、读取与写入，不允许删除',
  full: '允许浏览、读取、写入与删除',
};

export const OPS = ['traverse', 'read', 'write', 'delete'];

export const OP_LABEL = {
  traverse: '浏览',
  read: '读取',
  write: '写入',
  delete: '删除',
};

const OP_RANK = { traverse: 1, read: 2, write: 3, delete: 4 };
const LEVEL_RANK = { deny: 0, read: 2, write: 3, full: 4 };

/** 收敛级别值；非法返回 null。 */
export function normalizeLevel(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  return LEVELS.includes(lower) ? lower : null;
}

/** 级别是否允许某操作。 */
export function levelAllows(level, op) {
  const opRank = OP_RANK[op];
  const levelRank = LEVEL_RANK[normalizeLevel(level)];
  if (opRank === undefined || levelRank === undefined) return false;
  return levelRank >= opRank;
}

/** 某级别允许的全部操作。 */
export function allowedOps(level) {
  const normalized = normalizeLevel(level);
  return OPS.filter((op) => levelAllows(normalized, op));
}

/** 给 UI 的级别表（只含三档正权限）。 */
export function levelTable() {
  return GRANT_LEVELS.map((id) => ({
    id,
    label: LEVEL_LABEL[id],
    hint: LEVEL_HINT[id],
    allowedOps: allowedOps(id),
    allowedLabels: allowedOps(id).map((op) => OP_LABEL[op]),
  }));
}

export function levelInfo() {
  return {
    levels: levelTable(),
    defaultLevel: 'deny',
    defaultLevelLabel: LEVEL_LABEL.deny,
    opLabels: OP_LABEL,
  };
}

const SCOPE_LABEL = { workspace: '工作区设置', global: '全局设置', default: '默认（未配置）' };

/**
 * 生成拒绝文案（模型会读，必须说清楚）。
 * @param {{tool?:string, target?:string, op?:string, level?:string, scope?:string, matchedKey?:string, error?:string}} input
 */
export function denyReason(input) {
  const tool = input?.tool ? `工具「${input.tool}」` : '工具';
  if (input?.error) return `门禁：无法判定 ${tool} 的路径（${input.error}），按拒绝处理。`;
  const target = input?.target ?? '(未知路径)';
  const op = input?.op ?? 'read';
  const opLabel = OP_LABEL[op] ?? op;
  const level = normalizeLevel(input?.level) ?? 'deny';
  const levelLabel = LEVEL_LABEL[level];
  const scopeLabel = SCOPE_LABEL[input?.scope] ?? '设置';
  const allowed = allowedOps(level).map((item) => OP_LABEL[item]).join(' / ') || '无';
  if (input?.matchedKey) {
    return (
      `门禁：拒绝${tool}对「${target}」的「${opLabel}」。` +
      `命中「${input.matchedKey}」（${scopeLabel}），当前级别为「${levelLabel}」，该级别只允许：${allowed}。` +
      `未命中任何设置的路径一律拒绝（默认禁）。`
    );
  }
  return (
    `门禁：拒绝${tool}对「${target}」的「${opLabel}」。` +
    `该路径未命中任何授权条目（全局与当前工作区都没有设置），默认禁 —— 请在 GUI 侧边栏「门禁」里授权。`
  );
}
