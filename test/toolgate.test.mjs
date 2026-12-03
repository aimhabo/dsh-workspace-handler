import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyShell, collectTargets, isOwnTool, NON_FILE_TOOLS, SHELL_TOOLS } from '../lib/toolgate.js';

test('isOwnTool / NON_FILE_TOOLS：协作类工具不被路径扫描', () => {
  assert.equal(isOwnTool('wsgate_status'), true);
  assert.equal(isOwnTool('read'), false);
  assert.equal(NON_FILE_TOOLS.has('send_message'), true);
  assert.equal(NON_FILE_TOOLS.has('team_task_update'), true);
  assert.equal(NON_FILE_TOOLS.has('schedule_create'), true);
});

test('collectTargets：非文件工具的 target:"lead" 不得被当路径（模板真实缺陷）', () => {
  const result = collectTargets('send_message', { target: 'lead', message: 'please read C:\\secret\\a.txt' });
  assert.equal(result.skipped, true);
  assert.deepEqual(result.targets, []);
});

test('collectTargets：已知文件工具按操作收集绝对路径', () => {
  const read = collectTargets('read', { path: 'E:\\ws\\a.txt' }, { cwd: 'E:\\ws' });
  assert.equal(read.unknownTool, false);
  assert.deepEqual(read.targets.map((item) => [item.op, item.path]), [['read', 'E:\\ws\\a.txt']]);

  const write = collectTargets('write', { path: 'E:\\ws\\b.txt', content: 'x' }, { cwd: 'E:\\ws' });
  assert.deepEqual(write.targets.map((item) => item.op), ['write']);

  const deleteTool = collectTargets('delete', { path: 'E:\\ws\\c.txt' }, { cwd: 'E:\\ws' });
  assert.deepEqual(deleteTool.targets.map((item) => item.op), ['delete']);
});

test('collectTargets：相对路径按会话 cwd 解析（不是宿主进程 cwd）', () => {
  const result = collectTargets('read', { path: '.\\data\\a.txt' }, { cwd: 'E:\\proj' });
  assert.deepEqual(result.targets.map((item) => item.path), ['E:\\proj\\data\\a.txt']);
});

test('collectTargets：未知工具只收「严格路径键 + 像路径」的值，并按写判', () => {
  const identifier = collectTargets('mystery', { target: 'lead', labels: ['main'] });
  assert.deepEqual(identifier.targets, []);
  assert.equal(identifier.unknownTool, true);

  const absolute = collectTargets('mystery', { file_path: 'E:\\x\\a.txt' });
  assert.deepEqual(absolute.targets.map((item) => [item.op, item.path]), [['write', 'E:\\x\\a.txt']]);

  // 非严格键里的绝对路径不收集（避免 message 正文误伤）
  const messageLike = collectTargets('mystery', { message: 'C:\\secret\\a.txt' });
  assert.deepEqual(messageLike.targets, []);
});

test('collectTargets：working_directory 按浏览判定', () => {
  const result = collectTargets('working_directory', { cd: 'E:\\proj\\sub' }, { cwd: 'E:\\proj' });
  assert.deepEqual(result.targets.map((item) => [item.op, item.path]), [['traverse', 'E:\\proj\\sub']]);
});

test('collectTargets：shell 工具识别 cd / 重定向 / 绝对路径 / 递归 -Command', () => {
  const cd = collectTargets('pwsh', { command: 'cd E:\\other' }, { cwd: 'E:\\ws' });
  assert.equal(cd.shell, true);
  assert.deepEqual(cd.targets.map((item) => [item.op, item.path]), [['traverse', 'E:\\other']]);

  const redirect = collectTargets('pwsh', { command: 'echo hi > E:\\ws\\out.txt' }, { cwd: 'E:\\ws' });
  assert.equal(redirect.targets.some((item) => item.op === 'write' && item.path === 'E:\\ws\\out.txt'), true);

  const nested = collectTargets('pwsh', { command: 'pwsh -NoProfile -Command "Get-Content E:\\x\\a.txt"' }, { cwd: 'E:\\ws' });
  assert.equal(nested.targets.some((item) => item.op === 'read' && item.path === 'E:\\x\\a.txt'), true);

  const unknown = collectTargets('pwsh', { command: 'some-unknown-tool E:\\x\\a.txt' }, { cwd: 'E:\\ws' });
  assert.equal(unknown.targets.some((item) => item.op === 'write' && item.path === 'E:\\x\\a.txt'), true);
});

test('classifyShell：空命令 / 管道 / 相对路径 cd 解析', () => {
  assert.deepEqual(classifyShell('', null), []);
  const piped = classifyShell('dir | findstr E:\\x\\a.txt', 'E:\\ws');
  assert.equal(piped.length > 0, true);
  const relativeCd = classifyShell('cd data && dir', 'E:\\proj');
  assert.equal(relativeCd[0].op, 'traverse');
  assert.equal(relativeCd[0].path, 'E:\\proj\\data');
});

test('SHELL_TOOLS 覆盖 pwsh / bash', () => {
  assert.equal(SHELL_TOOLS.has('pwsh'), true);
  assert.equal(SHELL_TOOLS.has('bash'), true);
});
