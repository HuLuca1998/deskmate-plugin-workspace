# Deskmate「工作区」插件（只读版）

为 Deskmate 提供只读项目文件浏览器、Markdown 渲染预览、Git 视图与对话联动能力（插件接口 `^1.8`）。

## 功能

- **文件页面（`files.html`）**
  - **对话联动（`ctx.onOpen`）**：在对话里点击文件链接或 agent 调用 `open_file` 时，自动切到目标项目、展开祖先目录并打开文件；带 `line` 时切源码视图滚到居中偏上并柔闪一次；项目未授权时允许后自动续开；文件不存在时提示「没有这个文件：<路径>」并停在最近的祖先目录；加载期连到的多个目标合批只执行最后一个。
  - **跟随（`follow`）**：顶栏提供跟随图标按钮（默认开启，状态存 `ctx.data`）；开启时自动切到 agent 碰到的文件并在文件树柔闪提示，不抢焦点、不展开抽屉；用户滚屏、点击或按键后自动暂停，再点按钮恢复；`user` / `agent` 打开不受暂停影响也不解除暂停。
  - **零依赖 Markdown 渲染预览**：`.md` / `.mdx` 默认显示渲染视图，顶栏提供「渲染 / 源码」两段切换；支持标题、粗斜体、行内代码、代码块高亮、列表与任务列表、嵌套引用、表格、分割线、相对链接页内打开、相对图片预览与外链悬停显示地址；超 2 MiB 或 5 万行退回虚拟纯文本。
  - **340–500px 主场自适应**：单层 32px 顶栏；`< 640px` 时预览占满、文件树收成右侧滑出抽屉；`≥ 640px` 并排展开（180–360px 可拖拽调宽）。
  - **虚拟滚动与省电监听**：固定 26px 行高虚拟文件树（5 万文件同屏 DOM ≤ 60 行）；代码预览带行号、虚拟滚动与零依赖扩展名高亮；订阅 `ctx.workspace.watch` 最小化重取，页面不可见时停监听并上报空视图。
- **Git 页面（`git.html`）**
  - 只读展示当前分支、上游与 `↓N ↑M`，按冲突 / 暂存 / 未暂存 / 未跟踪分组查看自绘行内 Diff，分页提交历史与分支 / Worktree / Stash 列表（工作树只显示目录名，不带本机绝对路径）。
  - **对话联动（`ctx.onOpen`）**：支持 `gitDiff`（未暂存优先，没有取暂存区；无改动时明确提示）与 `commit`（自动向历史分页查找并展示提交详情）。
- **给 agent 的工具（MCP）与视图上报**
  - 后台登记 `open_file`、`show_changes`、`show_commit` 与只读 `current_view`。
  - 文件页与 Git 页通过 `ctx.broadcast("view", ...)` 上报当前项目、路径、可见行区间（150ms 滚动防抖）与选区；隐藏或关闭时上报 `null`。

## 权限说明

- `permissions.workspace: { files: "read", git: "read" }`：按项目经主人点头后只读项目文件与 Git 状态。
- `permissions.tools: true`：向 Deskmate MCP 网关登记上述工作台联动工具。不申请网络（`hosts`）、媒体、宠物或系统监控权限。

## 依赖说明

- **运行时依赖：0 个**。Markdown 解析与渲染、代码高亮、行内 Diff 均为纯 TypeScript 实现，全部配色派生自宿主注入的主题变量，首包体积控制在 55 KB gzip 以内。
- **开发期工具**：仅需 Node.js 与 TypeScript（运行 `npm test`、`npm run typecheck`、`npm run build`）。

## 怎么扩展

| 加什么 | 改哪里 | 要守的 |
| --- | --- | --- |
| 一种文件的看法（预览器） | `src/ui/` 加一个文件实现 `Previewer`（`match` 认文件、`load` 取数据、`mount` 画出来并回 `dispose`），登记进 `src/ui/files-preview.ts` 的 `PREVIEWERS`，排在兜底的 `codePreviewer` 前面 | 大文件、二进制回 `info`，不硬读；体积大的画法按需 `import()`，不进首包 |
| 给 agent 的一个工具 | `src/core/agent-tools.ts` 的 `agentTools` 数组加一项 | 如实标 `effect`；只经 `ToolHost` 碰外面，纯逻辑带测试；给 agent 看的 `description` 写清什么时候该用 |
| 一种「打开」的目标 | 宿主先在 `OpenTarget` 里加 `kind`，这里在 `deskmate-plugin.json` 的 `contributes.opens` 声明由哪个菜单页接，页面的 `ctx.onOpen` 里处理 | 没授权的项目先请求、允许后续开；找不到要有明确提示 |
| 语法高亮的一种语言 | `src/core/highlight-lang.ts` | 零依赖，按扩展名 |

宿主那一侧能接的位置见 Deskmate 仓库的 `docs/rules/17-extend.md`。

## 开发命令

```bash
npm test                                    # 运行纯逻辑单元测试
npm run typecheck                           # TypeScript 类型检查
npm run build                               # 编译 src/ -> dist/ 并拷贝 ui/ -> dist/ui/，打印首包 gzip 体积
npm run fixtures -- <某个 git 仓库的路径>     # 导出本地预览夹具到 dev/fixtures/（不进 git）
node scripts/take-shots.ts                  # 启动本地预览并截取深浅双主题 × 360/480/900 截图到 tmp/shots/
```

本地预览：启动静态服务访问 `dev/preview.html`，可在深浅主题下预览文件页、Git 页、未授权态、5 万文件压测态，并手动触发各类 `onOpen`（Markdown、源码定位行、跟随、缺失文件、Git diff、提交）与查看实时 `view` 广播状态。
