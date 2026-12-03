# dsh-workspace-handler · 门禁 · 工作区权限

给 DeepSeek Harness（DSH）的**目录访问门禁**：按目录授予「读 / 读写 / 读写删」三级访问权，
授权分**全局**与**按工作区**两层；未配置的路径一律**拒绝**（白名单）。

> 模板：`dsh-isolation-gate` v1.13.7（同一套「工具执行门 + 管理面板 + 审计」思路），
> 本插件把「全局一张名单」改成「全局 + 每个工作区一层设置」，并把条目收敛为三级正权限。

## 它做什么

```
模型发起工具调用
   │
   ├─ ctx.tools.guard()  ← 本插件：同步、fail-closed 的最终否决层
   │      工具名 + 参数 / shell 命令文本 → collectTargets → resolveTarget → 拒绝文案
   │
   └─ 工具真正执行（read / write / edit / pwsh / …）
```

判定规则（三层，从上到下）：

1. **当前工作区**（会话 cwd 所属的工作区设置）有命中的目录 → 用它的**最长路径前缀**级别；
2. 否则用**全局设置**里命中的目录的最长路径前缀级别；
3. 都没命中 → **拒绝**（`defaultLevel = deny`）。

同一作用域内，目录存在包含关系（含多层）时按最长前缀生效：

| 设置 | 目标 | 结果 |
|---|---|---|
| `E:\proj` = 读；`E:\proj\secret` = 读写删 | `E:\proj\a\x` | 读 |
| 同上 | `E:\proj\secret\x` | 读写删 |
| 同上 | `E:\proj\secret2\x` | 读（按整段比较，不会误命中） |
| 全局 `E:\ws` = 读；工作区 W 有 `E:\ws\a` = 读写删 | `E:\ws\a\x`（W 的会话） | 读写删 |
| 全局 `E:\ws\a\b` = 读写删；工作区 W 有 `E:\ws` = 读 | `E:\ws\a\b\x`（W 的会话） | 读（作用域优先） |

### 三级与操作

| 级别 | UI 标签 | 允许 |
|---|---|---|
| `read` | 读 | 浏览目录、读文件 |
| `write` | 读写 | + 新建 / 修改 / 移动 / 复制 |
| `full` | 读写删 | + 删除 / rmdir |
| （内部 `deny`） | 不暴露 | 仅作默认值与未命中结论 |

## 面板

侧栏「门禁」（`sidebar.panellist`，order 6）→ 主区整页：

- **门禁总开关**（默认关闭；停用时工具完全不被本插件拦截）；
- 左栏作用域：`全局` + 每个工作区（DSH 已注册工作区 ∪ 已配置工作区）；
- 右栏条目表：路径、三级分段控件、删除；
- **添加目录**：直接粘贴绝对路径，或点「选择文件夹」调宿主目录选择器（Windows 上退化为系统文件夹对话框）；
- 最近审计（时间 / 工具 / 操作 / 路径 / 结果，最多 20 条）；
- **删除日志**（在「最近审计」下方）：只记录**门禁放行的删除操作**，列为
  【序号】【时间】【作用域】【会话名称】【目标】；**每页 20 条**，服务端分页，**不限制总记录上限**；
- 所有改动即时落盘，下一次工具调用立即生效。

## 与 npm 上的 `dsh-workspace-gate` 包无关

npm 上的 `dsh-workspace-gate`（作者 M1r0er）是另一个插件：按工作区隐藏插件的工具 schema 与系统提示词段。本插件是**目录访问门禁**：按目录授予读 / 读写 / 读写删，全局设置被所有工作区继承并可按工作区覆盖，启用后未配置路径一律拒绝，并带管理面板、审计与删除日志。两者没有关系，本插件不是它的分支或分叉。

数据目录沿用历史名 `~/.dsh/dsh-workspace-gate/` 只是为了从旧安装升级时不丢状态。

## 安装

命令行安装（npm 发布后）：`dsh plugin add dsh-workspace-handler`。已在 DSH 0.2.2-rc.1（desktop profile）验证。

在 profile 里安装本 bundle（桌面版「插件」页添加本地目录，或 `plugin_manager install_bundle`），
或手动：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
"dependencies": { "dsh-workspace-handler": "link:E:/path/to/dsh-workspace-handler" }
```

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml
- insert:
    - id: workspace-handler
      name: 'dsh-workspace-handler'
```

⚠️ **本插件与 `dsh-isolation-gate` 互斥启用**：两者都注册 `ctx.tools.guard`（单调拒绝链），
且旧插件注册同名工具；请先停用旧插件再启用本插件（面板配置好规则、确认后再打开总开关）。

## 数据与审计

| 文件 | 说明 |
|---|---|
| `~/.dsh/dsh-workspace-gate/state.json` | 唯一真身：`enabled` / `defaultLevel` / `global.entries` / `workspaces[<根>].entries` |
| `~/.dsh/dsh-workspace-gate/access-log.jsonl` | 审计：只记路径名与判定结果，**不记文件内容**；保留最近 500 条 |
| `~/.dsh/dsh-workspace-gate/delete-log.jsonl` | 删除日志：门禁放行的删除操作（时间 / 作用域 / 会话名称 / 目标 / 工具）；**不设总条数上限**，只追加 |

> 数据目录沿用历史名 `~/.dsh/dsh-workspace-gate/`（与 npm 包名不同）：这样从旧安装升级时，状态与日志不会丢。

状态文件缺失 / 空 = 有效空状态（全禁）；**坏 JSON 不覆盖**（拒绝放行并提示人工修复）。
写盘走临时文件 + rename，无 BOM。

## HTTP API（本机同源）

前缀 `/__dsh-workspace-handler`：

```
GET  /ping           GET  /state?auditLimit=   GET  /workspaces
POST /entry          POST /entry/remove        POST /workspace   { action:add|remove|rename }
POST /enabled        POST /pick                POST /check       POST /toolcheck
GET  /log?limit=     GET  /deletelog?page=&pageSize=20     POST /audit/clear
```

## 模型工具（只读）

| 工具 | 作用 |
|---|---|
| `wsgate_status` | 看总开关、默认级别、全局/各工作区条目与统计 |
| `wsgate_check` | 干跑判定某路径某操作会被放行还是拒绝（不读文件内容） |
| `wsgate_log` | 读最近审计 |

模型**不能**自己加授权、改级别或开关门禁 —— 这些只在本机 HTTP 路由（面板）里存在。

## 路径收集与工具门

- 已知文件工具（`read/write/edit/grep/glob/read_image/mkdir/move/copy/delete/rmdir`…）按参数键收集路径；
- shell（`pwsh` / `bash` …）做词法分解：`cd` + 相对路径、重定向、管道、`bash -c` / `pwsh -Command` 递归；
  未知命令只要命令文本里出现路径，就按**写**处理（宁可误拒，不可漏放）；
- **非文件工具显式跳过**（`send_message` / `team_task_*` / `schedule_*` / 子代理 / 网页 …）——
  修复了模板把 `target:"lead"` 当路径拦截的缺陷；未知工具只从严格路径键里收集「像路径」的值；
- 判定自身抛错 → 拒绝（fail-closed）；审计只在**拒绝**或**命中设置**时记录，避免刷屏。

## 已知限制

- 条目只有三档正权限，**不能单独禁止**已授权父目录下的子目录；需要隔离时，把子目录设成更低档位
  （例如父目录「读写删」、子目录「读」），完全阻断建议配合 DSH 自身沙箱。
- 工作区按**会话工作目录**归属：同一目录里开的不同会话共享同一份工作区设置。
- shell 是文本启发式：变量间接、编码、脚本内部 `chdir` 等仍可绕过（与同类实现同层级的已知限制）。
- 只覆盖宿主工具调用；其他进程直接读写文件不受本插件管辖。
- 「删除日志」按需求不设总条数上限，文件会一直追加；需要清理时手动删除 `delete-log.jsonl` 即可。

## 更新日志

- **v0.2.0**
  - 修复主按钮配色：主按钮改为显式蓝底白字（`#4d6bfe` / `#ffffff`），修复深色主题下「添加」「添加工作区…」文字与底色混在一起的问题；
  - 修复三级分段控件选中态配色：「读」用深色字 + 高亮底色，「读写」「读写删」用白字，选中时不再与底色混在一起；
  - 新增「删除日志」：在「最近审计」下方，记录门禁放行的删除操作（序号 / 时间 / 作用域 / 会话名称 / 目标），每页 20 条、服务端分页、不限总条数；新增 `GET /deletelog` 与独立日志文件。

## 开发

```bash
node --check index.js lib/*.js client.js
node --test --experimental-test-isolation=none test/core.test.mjs test/service.test.mjs test/toolgate.test.mjs test/delete-log.test.mjs test/integration.test.mjs
```

