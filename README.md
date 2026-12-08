# Deskmate「工作区」插件（只读版）

为 Deskmate 提供只读项目文件浏览器与 Git 视图（插件接口 `^1.7`）。

## 功能

- **文件页面（`files.html`）**
  - 左预览、右文件树（宽屏 180–360px 可拖拽调宽；窄于 560px 自动收成右侧滑出抽屉）。
  - 固定 26px 行高虚拟文件树，5 万文件同屏 DOM 严格 ≤ 60 行；目录点开才拉取。
  - 按 `git.status` 用主题语义色标出改动，折叠目录内有改动时显示语义小点。
  - 代码预览带行号、虚拟滚动与零依赖扩展名高亮；位图图片经 `contentUrl` 直接展示；二进制、超大、截断均有明确提示；面包屑每段可点击展开同级列表。
  - 订阅 `ctx.workspace.watch`，按失效目录/文件最小化重取；当前文件变动原地刷新并保持滚动位置；页面不可见（`ctx.ui.onVisibility`）时取消监听省电，恢复可见后重订并整片重取。
- **Git 页面（`git.html`）**
  - 只读展示当前分支、上游与 `↓N ↑M`，不提供任何写操作按钮。
  - 改动按冲突 / 暂存 / 未暂存 / 未跟踪分组，附 `+N −M` 行数统计；点击查看自绘行内 Diff（带行内词/字符级高亮与虚拟滚动）。
  - 分页提交历史（`git.log({ limit, skip })`）与提交详情。
  - 本地分支、远程分支、工作树（worktree）与 Stash 只读列表。

## 权限说明

- `permissions.workspace: { files: "read", git: "read" }`：按项目经主人点头后只读项目文件与 Git 状态；不申请网络（`hosts`）、媒体、宠物、系统监控或工具权限。

## 依赖说明

- **运行时依赖：0 个**。代码高亮与行内 Diff 均为纯 TypeScript 实现，全部配色派生自 Deskmate 宿主注入的主题变量，避免外部高亮主题写死色值并把首包控制在 35 KB gzip 以内。
- **开发期工具**：仅需 Node.js（原生运行 `node --test` 与 `scripts/build.ts`）。

## 开发命令

```bash
npm test          # 运行纯逻辑单元测试
npm run build     # 编译 src/ -> dist/ 并拷贝 ui/ -> dist/ui/，打印首包 gzip 体积
npm run fixtures -- <某个 git 仓库的路径>  # 导出本地预览夹具到 dev/fixtures/（不进 git，里面有那个仓库的提交历史）
```

本地预览：启动静态服务访问 `dev/preview.html` 即可在深浅主题下预览文件页、Git 页、未授权态与 5 万文件压测态。
