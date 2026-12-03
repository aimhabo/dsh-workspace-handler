/**
 * 门禁 · 工具执行门的判定层：把一次工具调用拆成若干 `{op, path}` 目标。
 *
 * 与模板（dsh-isolation-gate/lib/toolgate.js）的差异（设计 D8）：
 *   · 非文件工具（消息 / 任务板 / 日程 / 子代理 / 网页 …）显式跳过，绝不因参数里的
 *     `target:"lead"` 之类标识符误判成路径（模板的真实缺陷）；
 *   · 未知工具只从「严格路径键」里收集**看起来像路径**的值，并整体按写处理；
 *   · 相对路径按「当前会话 cwd」（没有则进程 cwd）解析，而不是宿主进程 cwd。
 *
 * 诚实边界：只覆盖宿主工具调用；shell 是文本启发式，变量间接/编码等可绕过。
 * 纯函数、无 I/O —— 自测可直接调。
 */

import { win32 } from 'node:path';
import { isAbsolutePathToken, looksLikePathValue, normalizePathKey } from './paths.js';

/** 已知文件类工具：参数里可能装路径的键（含 target/source 等文件工具专用键）。 */
export const FILE_PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'file_path', 'filePath', 'filepath', 'filename',
  'dir', 'dirs', 'directory', 'directories', 'cwd',
  'workspace', 'root', 'target', 'targets',
  'output', 'output_path', 'outputPath',
  'destination', 'dest', 'source', 'src',
  'old_path', 'new_path', 'from', 'to',
]);

/** 未知工具只认这些键，且值必须看起来像路径。 */
export const STRICT_PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'file_path', 'filePath', 'filepath', 'filename',
  'dir', 'dirs', 'directory', 'directories', 'cwd',
  'output_path', 'outputPath',
]);

/** 工具名 → 操作（认不出的工具返回 null）。 */
export const TOOL_OP = {
  read: 'read', read_image: 'read', read_file: 'read', view: 'read', open: 'read',
  stat: 'read', head: 'read', tail: 'read', cat: 'read',
  grep: 'read', glob: 'read', find: 'read', search: 'read',
  list: 'traverse', ls: 'traverse',
  anydoc: 'read', present: 'read',
  write: 'write', write_file: 'write', edit: 'write', apply_patch: 'write',
  create: 'write', create_file: 'write', mkdir: 'write',
  move: 'write', copy: 'write', rename: 'write',
  delete: 'delete', remove: 'delete', rmdir: 'delete', unlink: 'delete',
};

/** shell 类工具：命令文本要词法分解。 */
export const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'terminal', 'run_command', 'exec', 'execute', 'powershell', 'cmd']);

/** 明确的非文件工具：直接跳过（避免误伤协作通道）。 */
export const NON_FILE_TOOLS = new Set([
  'send_message', 'spawn_teammate', 'list_agents', 'wait_agent', 'interrupt_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'job_list', 'job_output', 'job_kill',
  'subagent', 'subagent_fork', 'studio_delegate', 'studio_list_subagents', 'workflow',
  'ask_user_question', 'todo_write', 'create_goal', 'get_goal', 'update_goal',
  'web_search', 'web_fetch', 'skill', 'epub_inspect', 'epub_status', 'epub_split',
  'epub_build', 'present', 'list_subagent_models',
  'gate_status', 'gate_check', 'gate_log', 'gate_requests', 'gate_add', 'gate_set_level', 'gate_request',
  'v2rayn_proxy', 'v2rayn_status', 'v2rayn_test', 'plugin_manager', 'load_workspace_dependencies',
  'aim_desktop_app', 'session_query',
]);

/** 自己的模型工具：由插件内部处理，工具门不扫描。 */
export function isOwnTool(toolName) {
  return typeof toolName === 'string' && toolName.startsWith('wsgate_');
}

/** 命令词 → 操作。 */
const CMD_OP = {
  cat: 'read', type: 'read', more: 'read', less: 'read', head: 'read', tail: 'read',
  dir: 'read', ls: 'read', 'get-childitem': 'read', 'get-content': 'read', gc: 'read',
  findstr: 'read', 'select-string': 'read', where: 'read', 'get-item': 'read',
  stat: 'read', file: 'read', du: 'read', tree: 'read',
  cd: 'traverse', pushd: 'traverse', popd: 'traverse', pwd: 'traverse',
  echo: 'read', 'write-output': 'read',
  cp: 'write', copy: 'write', 'copy-item': 'write', mv: 'write', move: 'write',
  'move-item': 'write', ren: 'write', rename: 'write', 'rename-item': 'write',
  mkdir: 'write', md: 'write', 'new-item': 'write', ni: 'write', touch: 'write',
  'set-content': 'write', sc: 'write', 'out-file': 'write', tee: 'write', 'tee-object': 'write',
  'add-content': 'write', ac: 'write', robocopy: 'write', xcopy: 'write',
  tar: 'write', unzip: 'write', 'expand-archive': 'write', sed: 'write', perl: 'write',
  rm: 'delete', del: 'delete', erase: 'delete', rmdir: 'delete', rd: 'delete',
  'remove-item': 'delete', ri: 'delete', unlink: 'delete',
  'clear-content': 'delete', clc: 'delete', shred: 'delete', format: 'delete',
};

/** 管道解释器：把它当执行，内部命令递归分类。 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'pwsh', 'powershell', 'cmd', 'node', 'python', 'python3', 'pwsh7']);

function stripQuotes(value) {
  return String(value).replace(/^['"`]|['"`]$/g, '');
}

/** 把 `--path=D:\x` / `-Path:D:\x` 拆成 `D:\x`。 */
function pathFromToken(token) {
  const cleaned = stripQuotes(token);
  const eq = cleaned.indexOf('=');
  if (eq > 0) {
    const right = cleaned.slice(eq + 1);
    if (isAbsolutePathToken(right)) return right;
  }
  const colon = cleaned.indexOf(':');
  if (colon > 1 && isAbsolutePathToken(cleaned.slice(colon + 1))) return cleaned.slice(colon + 1);
  return isAbsolutePathToken(cleaned) ? cleaned : null;
}

/** 简单分词：按空白切，尊重单 / 双引号。 */
export function tokenize(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== '') {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return tokens;
}

/** 按控制符拆段（每段独立判定）。 */
export function splitSegments(command) {
  return String(command)
    .split(/\r?\n|&&|\|\||;|\|/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function resolveMaybeRelative(token, cwd) {
  const cleaned = stripQuotes(token);
  if (isAbsolutePathToken(cleaned)) return normalizePathKey(cleaned) ?? cleaned;
  if (cwd && /^[^<>|&]+$/.test(cleaned) && !/^-/.test(cleaned) && /[\\/]/.test(cleaned)) {
    return normalizePathKey(win32.resolve(cwd, cleaned));
  }
  return null;
}

/**
 * 从一条 shell 命令里认出 `{op, path}` 目标。
 * @param {string} command
 * @param {string|null} initialCwd 已知的当前目录（通常是会话 cwd）
 * @returns {Array<{op:string,path:string,via:string}>}
 */
export function classifyShell(command, initialCwd = null) {
  if (typeof command !== 'string' || command.trim() === '') return [];
  const targets = [];
  let cwd = normalizePathKey(initialCwd) ?? null;
  for (const segment of splitSegments(command)) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;

    // 重定向目标 = 写
    for (let i = 0; i < tokens.length; i += 1) {
      if (/^\d?>>?$/.test(tokens[i])) {
        const next = tokens[i + 1];
        const path = next ? (pathFromToken(next) ?? resolveMaybeRelative(next, cwd)) : null;
        if (path) targets.push({ op: 'write', path, via: 'redirect' });
      }
    }

    let index = 0;
    while (index < tokens.length && /^[&]$|^sudo$/i.test(tokens[index])) index += 1;
    const rawCmd = tokens[index] ?? '';
    const cmd = stripQuotes(rawCmd).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/, '');
    if (cmd === '') continue;

    // `bash -c "..."` / `pwsh -Command "..."`：递归看里面的命令
    if (SHELLS.has(cmd)) {
      const cIndex = tokens.findIndex((token) => /^-(c|command)$/i.test(token));
      if (cIndex >= 0 && tokens[cIndex + 1]) {
        targets.push(...classifyShell(tokens.slice(cIndex + 1).join(' '), cwd));
        continue;
      }
    }

    let op = CMD_OP[cmd] ?? null;
    const pathTokens = tokens.slice(index + 1).map(pathFromToken).filter(Boolean);
    const relativePaths = tokens
      .slice(index + 1)
      .map((token) => resolveMaybeRelative(token, cwd))
      .filter(Boolean);

    if (cmd === 'cd' || cmd === 'pushd') {
      // cd 的目标允许是纯目录名（没有分隔符），按当前 cwd 解析
      const rawNext = tokens[index + 1] ?? null;
      let next = pathTokens[0] ?? relativePaths[0] ?? null;
      if (next === null && rawNext !== null) {
        const cleaned = stripQuotes(rawNext);
        if (cleaned !== '' && !/^-/.test(cleaned) && !/^[<>|&]/.test(cleaned)) {
          next = normalizePathKey(win32.resolve(cwd ?? '.', cleaned));
        }
      }
      if (next) {
        cwd = normalizePathKey(next) ?? next;
        targets.push({ op: 'traverse', path: cwd, via: 'cd' });
      }
      continue;
    }

    if (cmd === 'echo' && targets.some((t) => t.via === 'redirect')) continue;

    if (op === null) op = 'write'; // 未知命令 + 路径 ⇒ 按写处理（偏严）

    for (const path of [...pathTokens, ...relativePaths]) {
      targets.push({ op, path, via: `cmd:${cmd}` });
    }
  }
  return targets;
}

/**
 * 递归收集参数里的路径。
 * @param {*} value
 * @param {{keys:Set<string>, cwd:string|null, onlyPathLike:boolean}} options
 */
export function collectArgumentPaths(value, options) {
  const { keys, cwd, onlyPathLike } = options;
  const out = [];
  const walk = (node, depth, key) => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (key === null || !keys.has(key)) return;
      const trimmed = node.trim();
      if (trimmed === '') return;
      if (onlyPathLike && !looksLikePathValue(trimmed)) return;
      if (isAbsolutePathToken(trimmed)) {
        out.push(normalizePathKey(trimmed) ?? trimmed);
      } else if (/[\\/]/.test(trimmed) && cwd) {
        const resolved = normalizePathKey(win32.resolve(cwd, trimmed));
        if (resolved !== null) out.push(resolved);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, key);
      return;
    }
    if (typeof node === 'object') {
      for (const [childKey, child] of Object.entries(node)) walk(child, depth + 1, childKey);
    }
  };
  walk(value, 0, null);
  return out;
}

function dedupe(targets) {
  const seen = new Set();
  const out = [];
  for (const target of targets) {
    const id = `${target.op}|${String(target.path).toLowerCase()}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(target);
  }
  return out;
}

/**
 * 一次工具调用的完整判定输入。
 * @param {string} toolName
 * @param {*} args
 * @param {{cwd:string|null}} [options]
 * @returns {{tool:string, targets:Array<{op:string,path:string,via:string}>, shell:boolean, unknownTool:boolean, skipped:boolean}}
 */
export function collectTargets(toolName, args, options = {}) {
  const tool = typeof toolName === 'string' ? toolName : '';
  const sessionCwd = normalizePathKey(options?.cwd) ?? null;
  const targets = [];
  const base = { tool, shell: false, unknownTool: false, skipped: false };

  // 自己工具 / 明确非文件工具：不扫描（修复模板把 target:"lead" 当路径的缺陷）
  if (isOwnTool(tool) || NON_FILE_TOOLS.has(tool)) {
    return { ...base, targets, skipped: true };
  }

  if (SHELL_TOOLS.has(tool)) {
    const command =
      args && typeof args === 'object'
        ? args.command ?? args.cmd ?? args.script ?? args.command_line ?? args.commandLine ?? ''
        : '';
    const argCwd = args && typeof args === 'object' && typeof args.cwd === 'string' ? args.cwd : null;
    const cwd = normalizePathKey(argCwd) ?? sessionCwd;
    targets.push(...classifyShell(typeof command === 'string' ? command : '', cwd));
    for (const path of collectArgumentPaths(args, { keys: FILE_PATH_KEYS, cwd, onlyPathLike: false })) {
      targets.push({ op: 'traverse', path, via: 'arg' });
    }
    return { ...base, targets: dedupe(targets), shell: true };
  }

  // 切换工作目录的工具：按浏览判定
  if (tool === 'working_directory') {
    const cd = args && typeof args === 'object' ? args.cd ?? args.path ?? args.directory : null;
    const resolved = typeof cd === 'string' ? normalizePathKey(win32.resolve(sessionCwd ?? '.', cd)) : null;
    if (resolved) targets.push({ op: 'traverse', path: resolved, via: 'working_directory' });
    return { ...base, targets };
  }

  let op = TOOL_OP[tool] ?? null;
  if (tool === 'str_replace_editor' && args && typeof args === 'object') {
    const command = String(args.command ?? '').toLowerCase();
    op = command === 'view' ? 'read' : 'write';
  }

  if (op === null) {
    const paths = collectArgumentPaths(args, { keys: STRICT_PATH_KEYS, cwd: sessionCwd, onlyPathLike: true });
    return {
      ...base,
      unknownTool: true,
      targets: dedupe(paths.map((path) => ({ op: 'write', path, via: 'unknown-tool' }))),
    };
  }

  for (const path of collectArgumentPaths(args, { keys: FILE_PATH_KEYS, cwd: sessionCwd, onlyPathLike: false })) {
    targets.push({ op, path, via: 'arg' });
  }
  return { ...base, targets: dedupe(targets) };
}
