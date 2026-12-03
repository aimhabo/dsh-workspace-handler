/**
 * DSH 已注册工作区枚举（用于面板的「工作区」列表）。
 *
 * 宿主 web profile 挂载了 `@deepseek-ai/dsh-workspace`，其 `ctx.workspaceRegistry`
 * 提供 `list()`，实体的 `path` / `title` 是显示用目录与标题。
 * 服务不可用时返回 ok:false，面板仍允许手动粘贴路径。
 */

import { normalizePathKey } from './paths.js';

function safeGet(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {object} ctx 宿主插件上下文
 * @returns {Promise<{ok:boolean, items:Array<{id:string|null,root:string,label:string}>, error:string|null}>}
 */
export async function listRegisteredWorkspaces(ctx) {
  const registry = safeGet(ctx, 'workspaceRegistry');
  if (!registry || typeof registry.list !== 'function') {
    return {
      ok: false,
      items: [],
      error: '宿主没有提供 workspaceRegistry（无法列出 DSH 工作区；仍可直接粘贴绝对路径或使用目录选择器）',
    };
  }
  try {
    const raw = registry.list();
    const list = raw && typeof raw.then === 'function' ? await raw : raw;
    const items = [];
    for (const workspace of Array.isArray(list) ? list : []) {
      const root = normalizePathKey(workspace?.path ?? workspace?.root ?? workspace?.directory);
      if (root === null) continue;
      const title = typeof workspace?.title === 'string' && workspace.title.trim() !== '' ? workspace.title.trim() : null;
      items.push({
        id: workspace?.id !== undefined && workspace?.id !== null ? String(workspace.id) : null,
        root,
        label: title ?? root,
      });
    }
    return { ok: true, items, error: null };
  } catch (error) {
    return { ok: false, items: [], error: `列出工作区失败：${error?.message ?? String(error)}` };
  }
}
