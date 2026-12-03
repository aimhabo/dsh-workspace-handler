import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../index.js';
import { normalizeConfig } from '../lib/service.js';
import { DEFAULT_STATE_PATH } from '../lib/store.js';

function makeHarness(dir) {
  const effects = [];
  const registeredTools = [];
  const routes = new Map();
  let guardFn = null;
  const registry = {
    list: () => [
      { id: 'w1', path: 'E:\\proj', title: 'proj' },
      { id: 'w2', path: 'E:\\other', title: 'other' },
    ],
  };
  const webServer = {
    register(spec) {
      routes.set(`${spec.kind}:${spec.path}`, spec);
      return () => {};
    },
  };
  const ctx = {
    tools: {
      guard(fn) {
        guardFn = fn;
        return () => {};
      },
      register() {
        registeredTools.push(arguments[0]);
        return () => {};
      },
    },
    get(serviceName) {
      if (serviceName === 'webServer') return webServer;
      if (serviceName === 'workspaceRegistry') return registry;
      return undefined;
    },
    effect(fn) {
      const disposer = fn();
      effects.push(disposer);
      return disposer;
    },
    inject(_names, callback) {
      callback({ webServer });
    },
  };
  return { ctx, routes, getGuard: () => guardFn, registeredTools, effects };
}

function callRoute(routes, base, path, { method = 'GET', body = undefined } = {}) {
  const routePath = path.split('?')[0];
  const spec = routes.get(`exact:${base}${routePath}`);
  assert.ok(spec, `route not registered: ${base}${routePath}`);
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = {};
    req.url = `${base}${path}`;
    if (body !== undefined) {
      setTimeout(() => {
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
        req.emit('end');
      }, 0);
    } else {
      setTimeout(() => req.emit('end'), 0);
    }
    const res = {
      statusCode: 0,
      headers: {},
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = headers;
      },
      end(text) {
        try {
          resolve({ status: this.statusCode, body: JSON.parse(text || '{}') });
        } catch (error) {
          reject(new Error(`bad json: ${text} (${error.message})`));
        }
      },
    };
    spec.handler(req, res).catch(reject);
  });
}

function fakeExec({ tool, args, cwd, title = '测试会话' }) {
  const session = {
    id: 'session-int-1',
    header: { id: 'session-int-1', cwd },
    snapshotEvents: () => (title ? [{ type: 'session/title', data: { title } }] : []),
  };
  return { name: tool, arguments: args, agent: { session } };
}

test('apply：注册 guard / 模型工具 / HTTP 路由 / 工作区枚举', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsgate-int-'));
  const cfg = normalizeConfig({ statePath: join(dir, 'state.json'), auditPath: join(dir, 'audit.jsonl'), deleteLogPath: join(dir, 'delete-log.jsonl') });
  const harness = makeHarness(dir);
  try {
    apply(harness.ctx, { statePath: cfg.statePath, auditPath: cfg.auditPath, deleteLogPath: cfg.deleteLogPath });
    assert.equal(typeof harness.getGuard(), 'function');
    assert.equal(harness.registeredTools.length, 3);
    assert.equal(harness.routes.has('exact:/__dsh-workspace-handler/state'), true);

    // 门禁默认关闭：guard 不拦
    const off = harness.getGuard()(fakeExec({ tool: 'write', args: { path: 'E:\\nope\\a.txt' }, cwd: 'E:\\proj' }));
    assert.equal(off, undefined);

    // 打开门禁 + 授权 E:\proj → 该路径 write 通过，未授权路径拒绝
    const enabled = await callRoute(harness.routes, '/__dsh-workspace-handler', '/enabled', { method: 'POST', body: { enabled: true } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.ok, true);

    const g = harness.getGuard();
    const allowed = g(fakeExec({ tool: 'write', args: { path: 'E:\\nope\\a.txt' }, cwd: 'E:\\proj' }));
    assert.match(allowed, /未命中任何授权条目/);

    await callRoute(harness.routes, '/__dsh-workspace-handler', '/entry', {
      method: 'POST',
      body: { scope: 'global', path: 'E:\\proj', level: 'read' },
    });
    const denied = g(fakeExec({ tool: 'write', args: { path: 'E:\\proj\\a.txt' }, cwd: 'E:\\proj' }));
    assert.match(denied, /拒绝工具「write」/);
    assert.equal(g(fakeExec({ tool: 'read', args: { path: 'E:\\proj\\a.txt' }, cwd: 'E:\\proj' })), undefined);

    // 非文件工具不被误伤
    assert.equal(g(fakeExec({ tool: 'send_message', args: { target: 'lead', message: 'E:\\nope\\a.txt' }, cwd: 'E:\\proj' })), undefined);

    // 工作区覆盖：E:\proj 会话里给 E:\shared 读写
    await callRoute(harness.routes, '/__dsh-workspace-handler', '/entry', {
      method: 'POST',
      body: { scope: 'workspace', workspace: 'E:\\proj', path: 'E:\\shared', level: 'write' },
    });
    assert.equal(g(fakeExec({ tool: 'write', args: { path: 'E:\\shared\\lib\\a.txt' }, cwd: 'E:\\proj' })), undefined);
    assert.match(g(fakeExec({ tool: 'delete', args: { path: 'E:\\shared\\lib\\a.txt' }, cwd: 'E:\\proj' })), /拒绝/);

    // 其它工作区会话拿不到该工作区设置
    assert.match(g(fakeExec({ tool: 'read', args: { path: 'E:\\shared\\lib\\a.txt' }, cwd: 'E:\\other' })), /未命中/);

    // 删除日志：放行的删除操作单独记一条（含会话名称），拒绝的不记
    await callRoute(harness.routes, '/__dsh-workspace-handler', '/entry', {
      method: 'POST',
      body: { scope: 'workspace', workspace: 'E:\\proj', path: 'E:\\proj', level: 'full' },
    });
    assert.equal(g(fakeExec({ tool: 'delete', args: { path: 'E:\\proj\\tmp.txt' }, cwd: 'E:\\proj' })), undefined);
    const deleteLog = await callRoute(harness.routes, '/__dsh-workspace-handler', '/deletelog');
    assert.equal(deleteLog.status, 200);
    assert.equal(deleteLog.body.ok, true);
    assert.equal(deleteLog.body.total >= 1, true);
    assert.equal(deleteLog.body.entries[0].sessionTitle, '测试会话');
    assert.equal(deleteLog.body.entries[0].scope, 'workspace');
    assert.match(deleteLog.body.entries[0].scopeLabel, /工作区/);
    const deleteLogPage2 = await callRoute(harness.routes, '/__dsh-workspace-handler', '/deletelog?page=2&pageSize=20');
    assert.equal(deleteLogPage2.body.page, 1);
    assert.equal(deleteLogPage2.body.pageSize, 20);

    // /state 报告包含注册工作区与配置
    const state = await callRoute(harness.routes, '/__dsh-workspace-handler', '/state');
    assert.equal(state.status, 200);
    assert.equal(state.body.ok, true);
    assert.equal(state.body.enabled, true);
    assert.equal(state.body.global.entries[0].key, 'E:\\proj');
    assert.equal(state.body.workspaces[0].root, 'E:\\proj');
    assert.equal(state.body.workspacesRegistered.length, 2);
    assert.equal(state.body.levels.length, 3);

    // /check 干跑
    const checkRoute = await callRoute(harness.routes, '/__dsh-workspace-handler', '/check', {
      method: 'POST',
      body: { path: 'E:\\shared\\lib\\a.txt', op: 'read', workspace: 'E:\\proj' },
    });
    assert.equal(checkRoute.status, 200);
    assert.equal(checkRoute.body.allowed, true);
    assert.equal(checkRoute.body.scope, 'workspace');

    // /toolcheck 干跑（delete 超出「读写」级别 ⇒ 会被拒）
    const toolcheck = await callRoute(harness.routes, '/__dsh-workspace-handler', '/toolcheck', {
      method: 'POST',
      body: { tool: 'delete', args: { path: 'E:\\shared\\lib\\a.txt' }, workspace: 'E:\\proj' },
    });
    assert.equal(toolcheck.status, 200);
    assert.equal(toolcheck.body.wouldDeny, true);

    // 工作区列表
    const workspaces = await callRoute(harness.routes, '/__dsh-workspace-handler', '/workspaces');
    assert.equal(workspaces.body.registryOk, true);
    assert.equal(workspaces.body.items.some((item) => item.root === 'E:\\proj' && item.configured === true), true);
    assert.equal(workspaces.body.items.some((item) => item.root === 'E:\\other' && item.configured === false), true);

    // 审计有记录，且不含文件内容字段
    const log = await callRoute(harness.routes, '/__dsh-workspace-handler', '/log');
    assert.equal(log.body.ok, true);
    assert.equal(log.body.entries.length > 0, true);
    assert.equal(Object.prototype.hasOwnProperty.call(log.body.entries[0], 'content'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    assert.ok(DEFAULT_STATE_PATH.endsWith('state.json'));
  }
});

test('apply：拒绝外部 Origin 与错误方法', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsgate-int2-'));
  const harness = makeHarness(dir);
  try {
    apply(harness.ctx, { statePath: join(dir, 'state.json'), auditPath: join(dir, 'audit.jsonl'), deleteLogPath: join(dir, 'delete-log.jsonl') });
    const spec = harness.routes.get('exact:/__dsh-workspace-handler/state');
    const external = await new Promise((resolve) => {
      const req = { method: 'GET', url: '/__dsh-workspace-handler/state', headers: { origin: 'https://evil.example' } };
      const res = {
        statusCode: 0,
        writeHead(status) {
          this.statusCode = status;
        },
        end(text) {
          resolve({ status: this.statusCode, body: JSON.parse(text) });
        },
      };
      spec.handler(req, res);
    });
    assert.equal(external.status, 403);

    const wrongMethod = await callRoute(harness.routes, '/__dsh-workspace-handler', '/state', { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
