import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedOps, denyReason, levelAllows, levelTable, normalizeLevel } from '../lib/levels.js';
import { isSegmentPrefix, longestPrefixMatch, normalizePathKey, relativize, samePath, topSegmentOf } from '../lib/paths.js';
import { normalizeState, deepestConfiguredAncestor } from '../lib/store.js';
import { resolveTarget } from '../lib/service.js';

// ── paths ──────────────────────────────────────────────────────────────────

test('normalizePathKey：盘符大写 / 分隔符 / 尾分隔符 / 盘根 / 相对路径', () => {
  assert.equal(normalizePathKey('e:/proj/a/'), 'E:\\proj\\a');
  assert.equal(normalizePathKey('E:\\proj\\.\\a'), 'E:\\proj\\a');
  assert.equal(normalizePathKey('E:\\proj\\a\\..\\b'), 'E:\\proj\\b');
  assert.equal(normalizePathKey('e:\\'), 'E:\\');
  assert.equal(normalizePathKey('E:'), null);
  assert.equal(normalizePathKey('relative\\x'), null);
  assert.equal(normalizePathKey(''), null);
  assert.equal(normalizePathKey('\\\\server\\share\\dir'), '\\\\server\\share\\dir');
});

test('isSegmentPrefix：按整段比较，不误命中同级前缀', () => {
  assert.equal(isSegmentPrefix('E:\\a\\b', 'E:\\a\\b\\c'), true);
  assert.equal(isSegmentPrefix('E:\\a\\b', 'E:\\a\\b'), true);
  assert.equal(isSegmentPrefix('e:\\a\\b', 'E:\\A\\B\\c'), true);
  assert.equal(isSegmentPrefix('E:\\a\\b', 'E:\\a\\bc'), false);
  assert.equal(isSegmentPrefix('E:\\a\\bc', 'E:\\a\\b'), false);
  assert.equal(isSegmentPrefix('E:\\', 'E:\\a'), true);
});

test('longestPrefixMatch：最深前缀优先，盘根/大小写/尾分隔符都命中', () => {
  const entries = {
    'E:\\proj': { level: 'read' },
    'E:\\proj\\secret': { level: 'full' },
    'E:\\other': { level: 'write' },
  };
  assert.equal(longestPrefixMatch(entries, 'E:\\proj\\a\\x').key, 'E:\\proj');
  assert.equal(longestPrefixMatch(entries, 'E:\\proj\\SECRET\\x').key, 'E:\\proj\\secret');
  assert.equal(longestPrefixMatch(entries, 'E:\\proj\\secrets').key, 'E:\\proj');
  assert.equal(longestPrefixMatch(entries, 'E:\\other\\y').level, 'write');
  assert.equal(longestPrefixMatch(entries, 'E:\\none'), null);
  assert.equal(longestPrefixMatch({ 'E:\\': { level: 'read' } }, 'E:\\anything').key, 'E:\\');
  assert.equal(longestPrefixMatch(entries, 'relative'), null);
});

test('topSegmentOf：真身路径 + 盘根一级段；不存在路径仍可判定', () => {
  const hit = topSegmentOf('E:\\proj\\definitely-not-exists\\a.txt');
  assert.equal(hit.ok, true);
  assert.equal(hit.top, 'proj');
  assert.equal(hit.realPath.startsWith('E:\\'), true);

  const root = topSegmentOf('E:\\');
  assert.equal(root.ok, true);
  assert.equal(root.top, null);

  assert.equal(topSegmentOf('').ok, false);
  assert.equal(topSegmentOf('E:').ok, false);
});

test('samePath / relativize', () => {
  assert.equal(samePath('e:\\a\\b\\', 'E:\\A\\B'), true);
  assert.equal(samePath('E:\\a', 'E:\\a2'), false);
  assert.equal(relativize('E:\\proj', 'E:\\proj\\data\\a.txt'), '.\\data\\a.txt');
  assert.equal(relativize('E:\\proj', 'E:\\other\\a.txt'), 'E:\\other\\a.txt');
});

// ── levels ─────────────────────────────────────────────────────────────────

test('levelAllows：三档 × 四操作矩阵', () => {
  const matrix = {
    read: { traverse: true, read: true, write: false, delete: false },
    write: { traverse: true, read: true, write: true, delete: false },
    full: { traverse: true, read: true, write: true, delete: true },
    deny: { traverse: false, read: false, write: false, delete: false },
  };
  for (const [level, ops] of Object.entries(matrix)) {
    for (const [op, expected] of Object.entries(ops)) {
      assert.equal(levelAllows(level, op), expected, `${level} × ${op}`);
    }
  }
  assert.equal(levelAllows('bogus', 'read'), false);
  assert.equal(levelAllows('read', 'bogus'), false);
});

test('normalizeLevel / levelTable / allowedOps / denyReason', () => {
  assert.equal(normalizeLevel(' FULL '), 'full');
  assert.equal(normalizeLevel('deny'), 'deny');
  assert.equal(normalizeLevel('allow'), null);
  assert.deepEqual(levelTable().map((item) => item.id), ['read', 'write', 'full']);
  assert.deepEqual(allowedOps('write'), ['traverse', 'read', 'write']);

  const denied = denyReason({ tool: 'write', target: 'E:\\x', op: 'delete', level: 'read', scope: 'global', matchedKey: 'E:\\x' });
  assert.match(denied, /拒绝工具「write」/);
  assert.match(denied, /「读」/);
  assert.match(denied, /只允许/);

  const unmatched = denyReason({ tool: 'read', target: 'E:\\nope', op: 'read' });
  assert.match(unmatched, /未命中任何授权条目/);
});

// ── resolveTarget ──────────────────────────────────────────────────────────

function makeState() {
  const raw = {
    version: 1,
    enabled: true,
    defaultLevel: 'deny',
    global: { entries: { 'E:\\ws': { level: 'read' }, 'E:\\ws\\a\\b': { level: 'full' } } },
    workspaces: {
      'E:\\proj': {
        root: 'E:\\proj',
        label: 'proj',
        entries: { 'E:\\proj\\data': { level: 'write' }, 'E:\\shared': { level: 'full' } },
      },
    },
  };
  return normalizeState(raw).state;
}

test('resolveTarget：同作用域最长前缀（子目录用自己的设置，兄弟用父目录）', () => {
  const state = makeState();
  assert.equal(resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\ws\\a\\c\\x', op: 'read' }).level, 'read');
  assert.equal(resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\ws\\a\\c\\x', op: 'write' }).allowed, false);
  assert.equal(resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\ws\\a\\b\\x', op: 'write' }).level, 'full');
  // 不误命中兄弟前缀
  assert.equal(resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\ws\\a\\bc\\x', op: 'read' }).level, 'read');
});

test('resolveTarget：工作区覆盖全局（重叠部分工作区优先，即使全局更深）', () => {
  const state = makeState();
  // 全局 E:\ws\a\b = full；工作区 E:\proj 只覆盖 E:\shared，不覆盖 E:\ws → 仍走全局 full
  assert.equal(resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\ws\\a\\b\\x', op: 'write' }).scope, 'global');
  // 全局 E:\ws = read；工作区 E:\shared = full（共享目录给 full）
  const shared = resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\shared\\lib\\x', op: 'delete' });
  assert.equal(shared.level, 'full');
  assert.equal(shared.scope, 'workspace');
});

test('resolveTarget：工作区命中即胜，即使全局有更深命中', () => {
  const state = normalizeState({
    version: 1,
    enabled: true,
    global: { entries: { 'E:\\a\\b\\c': { level: 'full' } } },
    workspaces: { 'E:\\proj': { entries: { 'E:\\a': { level: 'read' } } } },
  }).state;
  const decision = resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\a\\b\\c\\x', op: 'write' });
  assert.equal(decision.level, 'read');
  assert.equal(decision.scope, 'workspace');
  assert.equal(decision.allowed, false);
});

test('resolveTarget：未命中 = 拒绝；没有工作区时只走全局', () => {
  const state = makeState();
  const none = resolveTarget(state, { workspaceKey: 'E:\\proj', path: 'E:\\nope\\x', op: 'read' });
  assert.equal(none.allowed, false);
  assert.equal(none.level, 'deny');
  assert.equal(none.scope, 'default');

  const globalOnly = resolveTarget(state, { workspaceKey: null, path: 'E:\\ws\\x', op: 'read' });
  assert.equal(globalOnly.allowed, true);
  assert.equal(globalOnly.scope, 'global');
});

test('resolveTarget：非法操作 / 无法解析的路径 fail-closed', () => {
  const state = makeState();
  assert.equal(resolveTarget(state, { workspaceKey: null, path: 'E:\\ws', op: 'bogus' }).allowed, false);
  assert.equal(resolveTarget(state, { workspaceKey: null, path: 'relative\\x', op: 'read' }).allowed, false);
});

test('deepestConfiguredAncestor：精确 / 最深祖先 / 无', () => {
  const state = normalizeState({
    version: 1,
    workspaces: {
      'E:\\a': { entries: {} },
      'E:\\a\\b': { entries: {} },
      'E:\\other': { entries: {} },
    },
  }).state;
  assert.equal(deepestConfiguredAncestor(state.workspaces, 'E:\\a\\b'), 'E:\\a\\b');
  assert.equal(deepestConfiguredAncestor(state.workspaces, 'E:\\a\\b\\sub'), 'E:\\a\\b');
  assert.equal(deepestConfiguredAncestor(state.workspaces, 'E:\\a\\x'), 'E:\\a');
  assert.equal(deepestConfiguredAncestor(state.workspaces, 'E:\\none'), null);
});
