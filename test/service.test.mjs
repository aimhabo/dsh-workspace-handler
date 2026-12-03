import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeState, readState, writeState } from '../lib/store.js';
import { buildReport, check, checkTool, editWorkspace, normalizeConfig, removeEntry, setEnabled, setEntry } from '../lib/service.js';

function tempCfg() {
  const dir = mkdtempSync(join(tmpdir(), 'wsgate-test-'));
  return {
    dir,
    cfg: normalizeConfig({
      statePath: join(dir, 'state.json'),
      auditPath: join(dir, 'access-log.jsonl'),
      autoCreateStateFile: true,
      auditMaxEntries: 100,
    }),
  };
}

test('readState：缺失 / 空文件 / 坏 JSON 不覆盖', () => {
  const { dir, cfg } = tempCfg();
  try {
    const missing = readState(cfg.statePath);
    assert.equal(missing.ok, true);
    assert.equal(missing.exists, false);
    assert.equal(missing.state.enabled, false);
    assert.equal(missing.state.defaultLevel, 'deny');

    writeFileSync(cfg.statePath, '', 'utf8');
    const empty = readState(cfg.statePath);
    assert.equal(empty.ok, true);
    assert.equal(empty.exists, true);

    writeFileSync(cfg.statePath, '{ this is not json', 'utf8');
    const broken = readState(cfg.statePath);
    assert.equal(broken.ok, false);
    // 坏文件不被覆盖
    assert.equal(readFileSync(cfg.statePath, 'utf8'), '{ this is not json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeState / readState：原子写 + 往返一致 + 无 BOM', () => {
  const { dir, cfg } = tempCfg();
  try {
    const raw = normalizeState({
      version: 1,
      enabled: true,
      defaultLevel: 'deny',
      global: { entries: { 'E:\\ws': { level: 'read' } } },
      workspaces: { 'E:\\proj': { label: 'proj', entries: { 'E:\\proj\\data': { level: 'full' } } } },
    }).state;
    writeState(cfg.statePath, raw, new Date('2026-11-30T00:00:00Z'), 'test');
    const text = readFileSync(cfg.statePath, 'utf8');
    assert.equal(text.charCodeAt(0) === 0xfeff, false);
    const loaded = readState(cfg.statePath);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.state.enabled, true);
    assert.equal(loaded.state.global.entries['E:\\ws'].level, 'read');
    assert.equal(loaded.state.workspaces['E:\\proj'].entries['E:\\proj\\data'].level, 'full');
    assert.equal(loaded.state.updatedBy, 'test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeState：非法键 / 非法级别记入 invalid，不抛', () => {
  const { state, invalid } = normalizeState({
    version: 1,
    global: { entries: { relative: { level: 'read' }, 'E:\\ok': { level: 'nope' }, 'E:\\good': { level: 'write' } } },
    workspaces: { 'not-absolute': { entries: {} } },
  });
  assert.equal(state.global.entries['E:\\good'].level, 'write');
  assert.equal(Object.keys(state.global.entries).length, 1);
  assert.equal(invalid.length, 3);
});

test('setEntry / removeEntry / setEnabled / editWorkspace 往返', () => {
  const { dir, cfg } = tempCfg();
  try {
    const globalSet = setEntry(cfg, { scope: 'global', path: 'e:/ws/', level: 'read' });
    assert.equal(globalSet.ok, true);
    assert.equal(globalSet.key, 'E:\\ws');

    const wsSet = setEntry(cfg, { scope: 'workspace', workspace: 'E:\\proj', path: 'E:\\proj\\data', level: 'full' });
    assert.equal(wsSet.ok, true);

    // 大小写不同的同一路径应覆盖同一个键
    const recase = setEntry(cfg, { scope: 'global', path: 'E:\\WS', level: 'write' });
    assert.equal(recase.ok, true);
    let state = readState(cfg.statePath).state;
    assert.equal(state.global.entries['E:\\ws'].level, 'write');
    assert.equal(Object.keys(state.global.entries).length, 1);

    const added = editWorkspace(cfg, { action: 'add', root: 'E:\\proj2', label: 'p2' });
    assert.equal(added.ok, true);
    state = readState(cfg.statePath).state;
    assert.equal(state.workspaces['E:\\proj2'].label, 'p2');

    const renamed = editWorkspace(cfg, { action: 'rename', root: 'E:\\proj2', label: '项目二' });
    assert.equal(renamed.ok, true);
    state = readState(cfg.statePath).state;
    assert.equal(state.workspaces['E:\\proj2'].label, '项目二');

    const removed = editWorkspace(cfg, { action: 'remove', root: 'E:\\proj2' });
    assert.equal(removed.ok, true);
    state = readState(cfg.statePath).state;
    assert.equal(state.workspaces['E:\\proj2'], undefined);

    const enabled = setEnabled(cfg, { enabled: true });
    assert.equal(enabled.ok, true);
    state = readState(cfg.statePath).state;
    assert.equal(state.enabled, true);

    const removedEntry = removeEntry(cfg, { scope: 'global', path: 'E:\\ws' });
    assert.equal(removedEntry.ok, true);
    state = readState(cfg.statePath).state;
    assert.equal(state.global.entries['E:\\ws'], undefined);
    assert.equal(removeEntry(cfg, { scope: 'global', path: 'E:\\ws' }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setEntry：拒绝相对路径 / 非法级别 / deny 条目', () => {
  const { dir, cfg } = tempCfg();
  try {
    assert.equal(setEntry(cfg, { scope: 'global', path: 'relative\\x', level: 'read' }).ok, false);
    assert.equal(setEntry(cfg, { scope: 'global', path: 'E:\\ws', level: 'bogus' }).ok, false);
    assert.equal(setEntry(cfg, { scope: 'global', path: 'E:\\ws', level: 'deny' }).ok, false);
    assert.equal(setEntry(cfg, { scope: 'bogus', path: 'E:\\ws', level: 'read' }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check / buildReport：报告结构 + 审计写入', () => {
  const { dir, cfg } = tempCfg();
  try {
    setEntry(cfg, { scope: 'global', path: 'E:\\ws', level: 'read' });
    const allowed = check(cfg, { path: 'E:\\ws\\a.txt', op: 'read', channel: 'test' });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.scope, 'global');

    const denied = check(cfg, { path: 'E:\\ws\\a.txt', op: 'write', channel: 'test' });
    assert.equal(denied.allowed, false);

    const report = buildReport(cfg, {
      auditLimit: 20,
      registered: [{ id: 'w1', root: 'E:\\proj', label: '项目' }],
      picker: true,
      pickerKind: 'native',
    });
    assert.equal(report.ok, true);
    assert.equal(report.defaultLevel, 'deny');
    assert.equal(report.levels.length, 3);
    assert.equal(report.global.entries.length, 1);
    assert.equal(report.workspacesRegistered.some((item) => item.root === 'E:\\proj' && item.configured === false), true);
    assert.equal(report.audit.entries.length >= 2, true);
    assert.equal(report.paths.state, cfg.statePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkTool：工具门判定 + 非文件工具不误伤 + 未命中默认拒', () => {
  const { dir, cfg } = tempCfg();
  try {
    setEntry(cfg, { scope: 'global', path: 'E:\\ws', level: 'read' });
    setEnabled(cfg, { enabled: true });

    const read = checkTool(cfg, { tool: 'read', args: { path: 'E:\\ws\\a.txt' }, cwd: 'E:\\ws' });
    assert.equal(read.allowed, true);

    const write = checkTool(cfg, { tool: 'write', args: { path: 'E:\\ws\\a.txt' }, cwd: 'E:\\ws' });
    assert.equal(write.allowed, false);
    assert.match(write.reason, /拒绝工具「write」/);

    // 非文件工具：target:"lead" 不得被当路径
    const message = checkTool(cfg, { tool: 'send_message', args: { target: 'lead', message: 'see C:\\secret\\x.txt' }, cwd: 'E:\\ws' });
    assert.equal(message.allowed, true);
    assert.equal(message.skipped, true);

    // 未登记工具 + 严格路径键的绝对路径 ⇒ 按写判，未命中默认拒
    const unknown = checkTool(cfg, { tool: 'mystery_tool', args: { file_path: 'E:\\unlisted\\x.txt' }, cwd: 'E:\\ws' });
    assert.equal(unknown.allowed, false);

    // shell：cd 到未授权目录 ⇒ 拒
    const shell = checkTool(cfg, { tool: 'pwsh', args: { command: 'cd E:\\other' }, cwd: 'E:\\ws' });
    assert.equal(shell.allowed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkTool：状态文件损坏 ⇒ fail-closed', () => {
  const { dir, cfg } = tempCfg();
  try {
    writeFileSync(cfg.statePath, 'broken json', 'utf8');
    const result = checkTool(cfg, { tool: 'read', args: { path: 'E:\\ws\\a.txt' }, cwd: 'E:\\ws' });
    assert.equal(result.allowed, false);
    assert.equal(result.stateReadOk, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
