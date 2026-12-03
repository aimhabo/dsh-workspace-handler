import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendDeleteLog, readDeleteLog } from '../lib/delete-log.js';
import { sessionLabelOf } from '../lib/session-label.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'wsgate-dl-'));
}

test('appendDeleteLog / readDeleteLog：追加 + 最新在前 + 分页', () => {
  const dir = tempDir();
  const logPath = join(dir, 'delete-log.jsonl');
  try {
    for (let i = 1; i <= 3; i += 1) {
      appendDeleteLog(logPath, {
        scope: 'workspace',
        scopeLabel: `工作区 · proj`,
        workspaceKey: 'E:\\proj',
        sessionTitle: `会话 ${i}`,
        sessionId: `session-${i}`,
        target: `E:\\proj\\file-${i}.txt`,
        tool: 'delete',
      });
    }
    const page1 = readDeleteLog(logPath, { page: 1, pageSize: 2 });
    assert.equal(page1.ok, true);
    assert.equal(page1.total, 3);
    assert.equal(page1.pages, 2);
    assert.equal(page1.entries.length, 2);
    assert.deepEqual(page1.entries.map((entry) => entry.seq), [3, 2]);
    assert.equal(page1.entries[0].target, 'E:\\proj\\file-3.txt');
    assert.equal(page1.entries[0].sessionTitle, '会话 3');
    assert.equal(page1.entries[0].scopeLabel, '工作区 · proj');

    const page2 = readDeleteLog(logPath, { page: 2, pageSize: 2 });
    assert.deepEqual(page2.entries.map((entry) => entry.seq), [1]);

    // 页码越界收敛到最后一页
    const clamped = readDeleteLog(logPath, { page: 99, pageSize: 2 });
    assert.equal(clamped.page, 2);
    assert.deepEqual(clamped.entries.map((entry) => entry.seq), [1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readDeleteLog：缺失文件 / 坏行容错', () => {
  const dir = tempDir();
  const logPath = join(dir, 'delete-log.jsonl');
  try {
    const missing = readDeleteLog(logPath, {});
    assert.equal(missing.ok, true);
    assert.equal(missing.exists, false);
    assert.equal(missing.total, 0);

    appendDeleteLog(logPath, { scope: 'global', target: 'E:\\a.txt', tool: 'delete' });
    appendFileSync(logPath, '{ not json\n', 'utf8');
    const result = readDeleteLog(logPath, { page: 1, pageSize: 20 });
    assert.equal(result.total, 2);
    assert.equal(result.entries[0].parseError, true);
    assert.equal(result.entries[1].scope, 'global');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendDeleteLog：不设总条数上限（超过 500 条仍全部保留）', () => {
  const dir = tempDir();
  const logPath = join(dir, 'delete-log.jsonl');
  try {
    for (let i = 0; i < 620; i += 1) appendDeleteLog(logPath, { scope: 'global', target: `E:\\f-${i}.txt`, tool: 'delete' });
    const result = readDeleteLog(logPath, { page: 1, pageSize: 20 });
    assert.equal(result.total, 620);
    assert.equal(existsSync(logPath), true);
    assert.equal(result.pages, 31);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessionLabelOf：从 session/title 事件折叠标题，缺失回退会话 id', () => {
  const withTitle = {
    id: 'session-abc',
    snapshotEvents: () => [
      { type: 'user/message', data: {} },
      { type: 'session/title', data: { title: '旧标题' } },
      { type: 'session/title', data: { title: '新标题' } },
    ],
  };
  const label = sessionLabelOf(withTitle);
  assert.equal(label.title, '新标题');
  assert.equal(label.id, 'session-abc');
  assert.equal(label.label, '新标题');

  const withoutTitle = { id: '0123456789abcdef', snapshotEvents: () => [] };
  const fallback = sessionLabelOf(withoutTitle);
  assert.equal(fallback.title, null);
  assert.equal(fallback.label, '会话 01234567');

  const empty = sessionLabelOf(undefined);
  assert.equal(empty.title, null);
  assert.equal(empty.id, null);
  assert.equal(empty.label, '(未知会话)');
});
