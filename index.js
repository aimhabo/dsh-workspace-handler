/**
 * dsh-workspace-handler · 宿主半入口
 *
 * 三件事：
 *   ① 工具执行门：`ctx.tools.guard()` —— 模型调用 read/write/edit/pwsh… 时按
 *      「全局 + 当前工作区」的最长前缀授权判定，未命中一律拒绝（fail-closed）；
 *   ② 本机 HTTP 路由 /__dsh-workspace-handler/*，供 GUI 整页读写；
 *   ③ 原生「选择文件夹」桥 + 3 个只读模型工具（wsgate_*）。
 *
 * 服务访问照房规：`tools` 走 `inject` 硬声明；`webServer` / `directoryPicker` /
 * `workspaceRegistry` 用 `ctx.get()`（拿不到就等 / 降级），不探测未声明的服务。
 * 本包不声明任何 `@deepseek-ai/dsh*` peer 依赖。
 */

import { spawn } from 'node:child_process';
import { appendAudit, clearAudit, DEFAULT_BACKUP_DIR, readAudit } from './lib/audit.js';
import { appendDeleteLog, readDeleteLog, DEFAULT_PAGE_SIZE } from './lib/delete-log.js';
import { denyReason } from './lib/levels.js';
import { normalizeConfig, buildReport, check, checkTool, editWorkspace, levelInfo, removeEntry, resolveTarget, setEnabled, setEntry, workspaceKeyForCwd } from './lib/service.js';
import { sessionLabelOf } from './lib/session-label.js';
import { readState } from './lib/store.js';
import { collectTargets } from './lib/toolgate.js';
import { listRegisteredWorkspaces } from './lib/workspaces.js';
import { registerWsGateTools } from './lib/wsgate-tools.js';

export const name = 'dsh-workspace-handler';
/** `tools` 是硬依赖：工具执行门没有它就不成立。 */
export const inject = ['tools'];

const VERSION = '0.2.0';
const BASE = '/__dsh-workspace-handler';
const MAX_BODY = 256 * 1024;

/** 轻量同源栅栏：本 API 只给本机 DSH 窗口用（无 Origin 的本机脚本放行）。 */
function isLocalRequest(req) {
  const origin = req?.headers?.origin;
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return true;
  try {
    const url = new URL(origin);
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error?.message ?? String(error)}`));
      }
    });
    req.on('error', reject);
  });
}

/** 当前调用所属会话的工作目录（不可变；缺失时回退进程 cwd）。 */
function sessionCwd(exec) {
  const cwd = exec?.agent?.session?.header?.cwd;
  if (typeof cwd === 'string' && cwd.trim() !== '') return cwd;
  return process.cwd();
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  console.log(`[dsh-workspace-handler] host half loaded (v${VERSION})`);
  console.log(`[dsh-workspace-handler] 状态文件：${cfg.statePath}`);
  console.log(`[dsh-workspace-handler] 审计日志：${cfg.auditPath}`);

  // ---- 工具执行门 -------------------------------------------------------
  // 每次工具调用都重新读盘（与 GUI 一样，不缓存）⇒ 面板一改，下一次工具调用即生效。
  const toolGuard = (exec) => {
    try {
      const cwd = sessionCwd(exec);
      const collected = collectTargets(exec?.name, exec?.arguments, { cwd });
      if (collected.skipped === true || collected.targets.length === 0) return undefined;

      const loaded = readState(cfg.statePath);
      if (!loaded.ok) return `门禁：状态文件不可用，按拒绝处理 —— ${loaded.error}`;
      const state = loaded.state;
      if (state.enabled !== true) return undefined;

      const workspaceKey = workspaceKeyForCwd(state, cwd);
      const decisions = collected.targets.map((target) => ({
        ...target,
        decision: resolveTarget(state, { workspaceKey, path: target.path, op: target.op }),
      }));
      const firstDeny =
        decisions.find((item) => item.decision.ok === false) ?? decisions.find((item) => item.decision.allowed === false) ?? null;

      // 删除日志：把「放行的删除操作」单独记一本账（不设总条数上限）。
      for (const item of decisions) {
        if (item.decision.ok !== true || item.decision.allowed !== true) continue;
        if ((item.decision.op ?? item.op) !== 'delete') continue;
        const label = sessionLabelOf(exec?.agent?.session);
        const wsKey = item.decision.workspaceKey ?? workspaceKey ?? null;
        const wsRecord = wsKey !== null ? state.workspaces?.[wsKey] : null;
        appendDeleteLog(cfg.deleteLogPath, {
          scope: item.decision.scope,
          scopeLabel:
            item.decision.scope === 'workspace'
              ? `工作区 · ${wsRecord?.label ?? wsKey ?? ''}`
              : item.decision.scope === 'global'
                ? '全局'
                : '默认',
          workspaceKey: wsKey,
          sessionTitle: label.title,
          sessionId: label.id,
          target: item.decision.target ?? item.path,
          tool: collected.tool,
        });
      }

      if (firstDeny === null) return undefined;

      for (const item of decisions.slice(0, 5)) {
        if (item.decision.ok !== false && item.decision.allowed !== false) continue;
        appendAudit(
          cfg.auditPath,
          {
            channel: 'tools/pre-execute',
            tool: collected.tool,
            op: item.decision.op ?? item.op,
            target: item.decision.target ?? item.path,
            scope: item.decision.scope,
            matchedKey: item.decision.matchedKey ?? null,
            level: item.decision.level ?? null,
            allowed: false,
            reason: item.decision.ok === false ? item.decision.error : '未命中或级别不足',
          },
          { maxEntries: cfg.auditMaxEntries },
        );
      }
      return denyReason({
        tool: collected.tool,
        target: firstDeny.decision.target ?? firstDeny.path,
        op: firstDeny.decision.op ?? firstDeny.op,
        level: firstDeny.decision.level,
        scope: firstDeny.decision.scope,
        matchedKey: firstDeny.decision.matchedKey,
        error: firstDeny.decision.ok === false ? firstDeny.decision.error : undefined,
      });
    } catch (error) {
      // 判定自身出错 ⇒ fail-closed（宁可拒绝，不可放行）。
      return `门禁：工具门判定异常，按拒绝处理 —— ${error?.message ?? String(error)}`;
    }
  };

  if (cfg.toolGate !== false) {
    ctx.effect(() => ctx.tools.guard(toolGuard));
    console.log('[dsh-workspace-handler] 工具执行门已挂载（ctx.tools.guard · fail-closed）');
  } else {
    console.log('[dsh-workspace-handler] 工具执行门已关闭（config.toolGate=false）');
  }

  // ---- 模型只读工具 ------------------------------------------------------
  try {
    registerWsGateTools(ctx, cfg, { version: VERSION });
    console.log('[dsh-workspace-handler] 已注册 3 个只读模型工具（wsgate_status / wsgate_check / wsgate_log）');
  } catch (error) {
    // 工具注册失败不能拖垮门禁本体（拦截仍然有效）。
    console.log(`[dsh-workspace-handler] 模型工具注册失败：${error?.message ?? String(error)}`);
  }

  // ---- 目录选择器（可选能力：优先宿主抽象服务，Windows 上自带原生兜底）----
  const pickerCapability = (() => {
    try {
      const service = ctx.get('directoryPicker');
      return service ? service.capability() : undefined;
    } catch {
      return undefined;
    }
  })();
  const hostNativePicker =
    pickerCapability && pickerCapability.kind === 'native' && typeof pickerCapability.pick === 'function'
      ? pickerCapability
      : null;
  const osNativePicker = process.platform === 'win32';
  const pickerReady = Boolean(hostNativePicker) || osNativePicker;
  const pickerKind = hostNativePicker ? 'native' : osNativePicker ? 'native-os' : null;
  if (!pickerReady) console.log('[dsh-workspace-handler] 目录选择器不可用 ⇒ 面板使用文本框粘贴路径');

  function pickWithWindowsDialog() {
    return new Promise((resolve, reject) => {
      const startDir = cfg.pickerStartDir ?? process.env.USERPROFILE ?? process.cwd();
      const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        "$d.Description = '选择要加入门禁的目录';",
        '$d.ShowNewFolderButton = $true;',
        `$d.SelectedPath = '${String(startDir).replace(/'/g, "''")}';`,
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
      ].join(' ');
      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', script], {
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', () => resolve(out.trim() || null));
    });
  }

  const send = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  };

  const report = async (auditLimit = 10) => {
    const registered = await listRegisteredWorkspaces(ctx);
    return buildReport(cfg, {
      auditLimit,
      registered: registered.items,
      picker: pickerReady,
      pickerKind,
      name,
      version: VERSION,
    });
  };

  const routes = [
    {
      method: 'GET',
      path: `${BASE}/ping`,
      handler: async () => ({
        ok: true,
        name,
        version: VERSION,
        routes: [
          `GET ${BASE}/ping`,
          `GET ${BASE}/state`,
          `GET ${BASE}/workspaces`,
          `POST ${BASE}/entry`,
          `POST ${BASE}/entry/remove`,
          `POST ${BASE}/workspace`,
          `POST ${BASE}/enabled`,
          `POST ${BASE}/pick`,
          `POST ${BASE}/check`,
          `POST ${BASE}/toolcheck`,
          `GET ${BASE}/log`,
          `GET ${BASE}/deletelog`,
          `POST ${BASE}/audit/clear`,
        ],
        features: { toolGate: cfg.toolGate !== false, picker: pickerReady, pickerKind },
        paths: { state: cfg.statePath, audit: cfg.auditPath },
        guard: 'ctx.tools.guard',
        ...levelInfo(),
      }),
    },
    {
      method: 'GET',
      path: `${BASE}/state`,
      handler: async (_req, _res, url) => {
        const limit = Number.parseInt(url?.searchParams?.get('auditLimit') ?? '10', 10);
        return report(Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 10);
      },
    },
    {
      method: 'GET',
      path: `${BASE}/workspaces`,
      handler: async () => {
        const registered = await listRegisteredWorkspaces(ctx);
        const full = await report(0);
        return {
          ok: true,
          registryOk: registered.ok,
          registryError: registered.error,
          items: full.workspacesRegistered,
          configured: full.workspaces,
        };
      },
    },
    {
      method: 'POST',
      path: `${BASE}/entry`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        const result = setEntry(cfg, { ...body, by: 'gui' });
        if (!result.ok) return result;
        console.log(
          `[dsh-workspace-handler] ${result.scope === 'workspace' ? `工作区 ${result.workspace} ` : '全局 '}` +
            `${result.key} → ${result.level}（${result.levelLabel}）`,
        );
        return { ...result, report: await report() };
      },
    },
    {
      method: 'POST',
      path: `${BASE}/entry/remove`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        const result = removeEntry(cfg, { ...body, by: 'gui' });
        if (!result.ok) return result;
        console.log(`[dsh-workspace-handler] 移除 ${result.key}（${result.scope}）`);
        return { ...result, report: await report() };
      },
    },
    {
      method: 'POST',
      path: `${BASE}/workspace`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        const result = editWorkspace(cfg, { ...body, by: 'gui' });
        if (!result.ok) return result;
        console.log(`[dsh-workspace-handler] 工作区 ${result.action}：${result.root}`);
        return { ...result, report: await report() };
      },
    },
    {
      method: 'POST',
      path: `${BASE}/enabled`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        const result = setEnabled(cfg, { enabled: body?.enabled === true, by: 'gui' });
        if (!result.ok) return result;
        console.log(`[dsh-workspace-handler] 门禁${result.enabled ? '已启用' : '已停用'}（工具执行门${result.enabled ? '生效' : '不拦截'}）`);
        return { ...result, report: await report() };
      },
    },
    {
      method: 'POST',
      path: `${BASE}/pick`,
      handler: async () => {
        if (!pickerReady) {
          return { ok: false, error: '当前宿主没有可用的目录选择器（请直接粘贴绝对路径）' };
        }
        try {
          const picked = hostNativePicker ? await hostNativePicker.pick(new AbortController().signal) : await pickWithWindowsDialog();
          if (typeof picked !== 'string' || picked.trim() === '') {
            return { ok: false, canceled: true, error: '已取消选择' };
          }
          return { ok: true, path: picked };
        } catch (error) {
          return { ok: false, error: `目录选择器调用失败：${error?.message ?? String(error)}` };
        }
      },
    },
    {
      method: 'POST',
      path: `${BASE}/check`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        return check(cfg, {
          path: body?.path,
          op: body?.op ?? 'read',
          workspace: body?.workspace,
          tool: body?.tool ?? 'http-check',
          channel: 'http',
        });
      },
    },
    {
      method: 'POST',
      path: `${BASE}/toolcheck`,
      handler: async (req) => {
        const body = await readJsonBody(req);
        const workspace = typeof body?.workspace === 'string' && body.workspace.trim() !== '' ? body.workspace : null;
        const result = checkTool(cfg, {
          tool: body?.tool,
          args: body?.args ?? {},
          cwd: workspace ?? process.cwd(),
          channel: 'http-toolcheck',
        });
        return {
          ok: true,
          tool: body?.tool,
          enabled: result.enabled ?? null,
          wouldDeny: result.allowed === false,
          reason: result.reason ?? null,
          targets: (result.decisions ?? []).map((item) => ({
            op: item.op,
            path: item.path,
            via: item.via,
            allowed: item.decision.allowed,
            scope: item.decision.scope ?? null,
            matchedKey: item.decision.matchedKey ?? null,
            level: item.decision.level ?? null,
            error: item.decision.error ?? null,
          })),
        };
      },
    },
    {
      method: 'GET',
      path: `${BASE}/log`,
      handler: async (_req, _res, url) => {
        const limit = Number.parseInt(url?.searchParams?.get('limit') ?? '20', 10);
        const result = readAudit(cfg.auditPath, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 20);
        return { ok: result.ok, total: result.total ?? 0, entries: result.entries, error: result.error ?? null };
      },
    },
    {
      method: 'GET',
      path: `${BASE}/deletelog`,
      handler: async (_req, _res, url) => {
        const page = Number.parseInt(url?.searchParams?.get('page') ?? '1', 10);
        const pageSize = Number.parseInt(url?.searchParams?.get('pageSize') ?? String(DEFAULT_PAGE_SIZE), 10);
        return readDeleteLog(cfg.deleteLogPath, {
          page: Number.isInteger(page) && page > 0 ? page : 1,
          pageSize: Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE,
        });
      },
    },
    {
      method: 'POST',
      path: `${BASE}/audit/clear`,
      handler: async () => {
        const result = clearAudit(cfg.auditPath, { backupDir: DEFAULT_BACKUP_DIR });
        if (!result.ok) return result;
        console.log(`[dsh-workspace-handler] 清空审计 ${result.removed} 条（备份：${result.backup ?? '无'}）`);
        return result;
      },
    },
  ];

  const register = (host, targetCtx) => {
    for (const route of routes) {
      targetCtx.effect(() =>
        host.register({
          kind: 'exact',
          path: route.path,
          handler: async (req, res) => {
            let url;
            try {
              url = new URL(req.url ?? route.path, 'http://127.0.0.1');
            } catch {
              send(res, 400, { ok: false, error: '无法解析请求 URL' });
              return;
            }
            if (!isLocalRequest(req)) {
              send(res, 403, { ok: false, error: '只接受本机窗口的请求' });
              return;
            }
            if ((req.method ?? 'GET').toUpperCase() !== route.method) {
              send(res, 405, { ok: false, error: `method not allowed (use ${route.method})` });
              return;
            }
            try {
              const payload = await route.handler(req, res, url);
              const failed = payload !== null && typeof payload === 'object' && payload.ok === false;
              send(res, failed ? 400 : 200, payload);
            } catch (error) {
              send(res, 400, { ok: false, error: error?.message ?? String(error) });
            }
          },
        }),
      );
    }
  };

  const webServer = ctx.get('webServer');
  if (webServer !== undefined) {
    register(webServer, ctx);
    console.log(`[dsh-workspace-handler] HTTP 路由已挂载：${BASE}/*`);
  } else {
    // 没有 web 面的 profile：等它，而不是挂死。
    ctx.inject(['webServer'], (sub) => {
      register(sub.webServer, sub);
      console.log(`[dsh-workspace-handler] HTTP 路由已挂载（延迟）：${BASE}/*`);
    });
  }
}
