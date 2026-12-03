/**
 * 会话名称解析：给「删除日志」的【会话名称】列取标题。
 *
 * 标题是会话日志里的 `session/title` 事件（最新一条胜出），不进入模型输入，
 * 因此直接从 `session.snapshotEvents()` 折叠即可（删除操作低频，不做缓存）。
 * 没有标题（例如全新会话还没生成）时回退到会话 id。
 */

/**
 * @param {object|undefined|null} session 宿主 Agent 的 session（exec.agent.session）
 * @returns {{title:string|null, id:string|null, label:string}}
 */
export function sessionLabelOf(session) {
  const id =
    typeof session?.id === 'string'
      ? session.id
      : typeof session?.header?.id === 'string'
        ? session.header.id
        : null;
  let title = null;
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : null;
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (event?.type !== 'session/title') continue;
        const candidate = event?.data?.title;
        if (typeof candidate === 'string' && candidate.trim() !== '') {
          title = candidate.trim();
          break;
        }
      }
    }
  } catch {
    /* 标题只是展示信息，读不到就回退 id */
  }
  const label = title ?? (id !== null ? `会话 ${id.slice(0, 8)}` : '(未知会话)');
  return { title, id, label };
}
