/**
 * 门禁 · 模型只读工具（wsgate_*）
 *
 * 刻意只做三件只读的事：看状态 / 干跑判定 / 看审计。
 * 模型不能自己加授权、改级别、开关门禁 —— 那些只在本机 HTTP 路由（面板）里存在。
 * 注册方式沿用模板的裸定义对象（零 peer 依赖），不用 defineTool。
 */

import { buildReport, check, readAudit } from './service.js';

function jsonResult() {
  return {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

/** 工具返回值必须是 lossless JSON：undefined / NaN / BigInt 会被宿主直接拒收。 */
function plain(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function text(description) {
  return { type: 'string', description };
}

/**
 * @param {object} ctx 宿主插件上下文（须已 inject 'tools'）
 * @param {object} cfg normalizeConfig 后的配置
 * @param {{version?:string}} [meta]
 */
export function registerWsGateTools(ctx, cfg, meta = {}) {
  const register = (definition) => {
    const run = definition.execute;
    const safe = { ...definition, execute: async (args, exec) => plain(await run(args, exec)) };
    return ctx.effect(() => ctx.tools.register(safe), `dsh-workspace-handler: ${definition.name}`);
  };

  // 1. 看状态（不含审计正文，避免刷屏）
  register({
    name: 'wsgate_status',
    description:
      '查看工作区门禁状态：总开关、默认级别（未配置=拒绝）、全局授权条目、各工作区授权条目与统计、状态/审计文件位置。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: jsonResult(),
    execute: async () => {
      const report = buildReport(cfg, { auditLimit: 0 });
      return {
        name: report.name,
        version: report.version,
        enabled: report.enabled,
        defaultLevel: report.defaultLevel,
        defaultLevelLabel: report.defaultLevelLabel,
        global: { counts: report.global.counts, entries: report.global.entries },
        workspaces: report.workspaces.map((workspace) => ({
          root: workspace.root,
          label: workspace.label,
          counts: workspace.counts,
          entries: workspace.entries,
        })),
        registeredCount: report.workspacesRegistered.length,
        paths: report.paths,
        files: { stateExists: report.files.stateExists, stateError: report.files.stateError },
      };
    },
  });

  // 2. 干跑判定（不读文件内容）
  register({
    name: 'wsgate_check',
    description:
      '预判某路径在给定操作下会被放行还是拒绝（不读取文件内容、不改配置）。op 取 traverse/read/write/delete；workspace 可给工作区根目录来模拟该工作区会话。',
    parameters: {
      type: 'object',
      properties: {
        path: text('要判定的绝对路径，例如 E:\\proj\\data\\a.txt'),
        op: text('操作：traverse / read / write / delete，缺省 read'),
        workspace: text('可选：工作区根目录（绝对路径），用于指定按哪个工作区的设置判定'),
      },
      additionalProperties: false,
    },
    output: jsonResult(),
    execute: async (args) => {
      const decision = check(cfg, {
        path: args?.path,
        op: args?.op ?? 'read',
        workspace: args?.workspace,
        tool: 'wsgate_check',
        channel: 'tool:wsgate_check',
      });
      return {
        ok: decision.ok,
        allowed: decision.allowed,
        error: decision.error ?? null,
        enabled: decision.enabled ?? null,
        op: decision.op,
        target: decision.target,
        level: decision.level,
        levelLabel: decision.levelLabel ?? null,
        scope: decision.scope ?? null,
        matchedKey: decision.matchedKey ?? null,
        allowedOps: decision.allowedOps ?? [],
        reason: decision.allowed
          ? '放行'
          : decision.ok === false
            ? decision.error
            : `拒绝：命中 ${decision.matchedKey ?? '默认'}，级别「${decision.levelLabel ?? decision.level}」不允许「${decision.opLabel ?? decision.op}」`,
      };
    },
  });

  // 3. 看审计
  register({
    name: 'wsgate_log',
    description: '读取最近的门禁审计记录（只含时间/工具/操作/路径/判定结果，不含文件内容）。只读。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数，缺省 20，最多 200' },
      },
      additionalProperties: false,
    },
    output: jsonResult(),
    execute: async (args) => {
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20;
      const audit = readAudit(cfg.auditPath, limit);
      return { ok: audit.ok, total: audit.total ?? 0, entries: audit.entries, error: audit.error ?? null };
    },
  });
}
