# Git 管理 · Ohmydesk 插件

在 Ohmydesk 桌面卡片里直接查看本地 Git 仓库与 GitHub 云端仓库的分支、上游领先/落后、工作区改动、最近提交与 Release。插件代码、sidecar 都在本仓库维护，不内置到 Ohmydesk 主仓库。

- 插件 ID：`git-manager`
- 插件仓库：<https://github.com/ohmydesk/ohmydesk_git>
- 发布账号：`ohmydesk`
- 版本：`v0.5.1`

## 功能

- **可切换视图**：卡片左上角点击「树形 / 列表 / Release」即可切换，选择会通过宿主 `storage` 权限持久化；默认为树形视图。
- **卡片视觉**：每个仓库以独立圆角面板展示，带仓库标识徽标、仓库路径 / GitHub 地址副标题、高亮当前分支条、胶囊状态标签与时间线；云端仓库额外显示 Stars 数量，Footer 汇总本地与 GitHub 仓库数量。工具栏使用分段胶囊切换与独立刷新按钮，适配深色 / 浅色主题。
- **本地 + 云端仓库目录**：设置里分别维护「本地仓库目录」和「云端仓库（GitHub）」两个列表，每行都可以填写可选显示名；两边可以同时配置，卡片按本地在前、云端在后的顺序合并展示。
- **树形视图**：按「仓库 → 分支 → 提交」展示层级；当前分支/默认分支展开最近提交时间线，其他分支折叠显示最新提交；云端仓库带 `GitHub 云端`（私有仓库为 `GitHub · 私有`）徽标，并显示默认分支与其他分支。
- **列表视图**：紧凑显示仓库状态、当前分支/默认分支、上游状态与最近提交列表。
- **Release 视图**：本地仓库读取本地 Git 标签（`refs/tags`），云端仓库读取 GitHub Releases（自动过滤 `draft`）；按时间倒序展示，显示最新标记、预发布标记（如 `-rc` / `-beta` 或 GitHub `prerelease`）、发布日期、目标提交、发布者以及发布说明。GitHub Release 的 `target_commitish` 不是提交 SHA 时不显示问号占位。
- **分支与上游**：本地仓库读取全部 `refs/heads` 分支；显示当前分支、上游 `领先 / 落后 / 已同步`，detached HEAD 显示为 `游离 <短 hash>`；还没有提交的空仓库也能正常显示。只比较本地已有的远程引用，**不会自动 fetch / pull / push**。
- **工作区状态**：本地仓库统计暂存、修改、未跟踪、冲突数量；工作区干净时显示绿色「干净」，有改动时显示改动总数与分类标签。
- **最近提交**：显示短 hash、提交说明、相对时间、作者，以及 HEAD / 分支 / 标签装饰（悬停可查看完整提交说明、作者与时间）。
- **多仓库**：本地设置每行一个仓库或工作区目录；如果填写的是一个工作区目录（本身不是仓库），可以自动扫描它的下一级 Git 仓库（最多 8 个，`main` 优先）。云端设置每行一个 `owner/repo` 或 GitHub 链接。
- **云端缓存与刷新**：GitHub 数据默认缓存 5 分钟，切换视图不会重复请求；点击卡片工具栏「刷新」会绕过缓存强制重新读取。
- **卡片内刷新**：点击卡片工具栏「刷新」立即重读；也可以在插件设置里设置自动刷新间隔。

## 安装

发布完成后可在 Ohmydesk「插件」页搜索 **Git 管理** 安装；也可以直接从仓库 `v0.5.1` tag 安装。

> 本插件带有 Python sidecar（声明 `risk: high`），安装时 Ohmydesk 会要求确认外部脚本权限。sidecar 以当前用户权限运行，请只从可信任来源安装。

安装后点击卡片右上角编辑 → 组件设置，在「本地仓库目录」中添加行，例如：

| 本地路径 | 显示名（可选） |
| --- | --- |
| `C:\Ohmydesk\main` | Ohmydesk |
| `C:\Ohmydesk\Ohmydesk-git-plugin` | Git 插件 |

也可以只填一个工作区目录，例如 `C:\Ohmydesk`，并保持「扫描下一级本地仓库」开启，插件会自动发现下一级仓库。

在「云端仓库（GitHub）」中添加行，例如：

| 云端仓库 | 显示名（可选） |
| --- | --- |
| `ohmydesk/ohmydesk_git` | Ohmydesk Git 插件 |
| `https://github.com/ohmydesk/ohmydesk_git` | Git 插件 |

公开仓库不填 Token 也能读取；私有仓库或遇到 GitHub API 限流时，在「GitHub Token（可选）」里填写只读 Token（建议 Fine-grained token，仅授予目标仓库 `Contents`、`Metadata` 只读权限，或 classic token 的 `repo:status` / `public_repo` 最小权限）。

> 升级说明：v0.3 及更早版本的 `repos` 多行文本设置仍会被插件读取以保持兼容；但如果重新打开设置面板并保存，旧 `repos` 字段会从配置里移除，请在「本地仓库目录」里重新确认路径。

## 设置项

| 设置 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `localRepos` | 列表（本地路径 + 显示名） | 空 | 每行一个本机 Git 仓库或工作区目录；`#` 开头的路径忽略 |
| `cloudRepos` | 列表（GitHub 仓库 + 显示名） | 空 | 每行一个 GitHub `owner/repo` 或 GitHub 链接；最多 10 个 |
| `githubToken` | 密码文本 | 空 | 可选 GitHub Token；只随请求发送到 `api.github.com`，不写入云端缓存 |
| `scanChildren` | 开关 | 开启 | 本地路径不是 Git 仓库时扫描下一级子文件夹（最多 8 个） |
| `limit` | 数字 | `5` | 每个仓库显示的最近提交条数，范围 1–12 |
| `refresh` | 数字 | `60` | 自动刷新间隔，单位秒，范围 5–3600 |

## 安全与权限说明

- 插件前端 `plugin.js` 运行在 Web Worker 中，没有 DOM、文件系统或子进程权限；manifest 声明：
  - `storage` API：保存视图偏好，以及云端仓库数据的 5 分钟本地缓存（缓存不保存 Token）。
  - `http` API + `cors: ["https://api.github.com"]`：仅允许通过宿主 HTTP 桥访问 `https://api.github.com`，用于读取已配置 GitHub 仓库的信息、分支、最近提交与 Releases；宿主会拒绝其他域与重定向。
- 本地数据只通过 `ctx.sidecar.call('git.inspect', ...)` 请求只读 Git 信息。
- `sidecar/main.py` 只使用 Python 标准库，启动本机 `git` 时**使用参数数组且关闭 shell**，只执行以下只读查询：
  - `git rev-parse --show-toplevel`
  - `git status --porcelain=v2 --branch --untracked-files=normal`
  - `git for-each-ref --sort=-committerdate ... refs/heads`
  - `git for-each-ref --sort=-creatordate ... refs/tags`
  - `git log -n<limit> --encoding=UTF-8 --date=iso-strict ...`
- 调用 git 时固定设置 `GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、`core.fsmonitor=false`，不会交互式询问凭据，不会执行 Git hook，也不会修改仓库或索引。
- 云端请求只发送 GET 请求到 `https://api.github.com/repos/{owner}/{repo}`、`/branches`、`/commits`、`/releases` 四类端点；未填写 Token 时不发送 `Authorization` 头；填写 Token 时只发送到 GitHub API，不会发送给本地 sidecar 或缓存。Token 保存在本机插件设置中，请勿在共享电脑上保存高权限 Token。
- sidecar 不联网、不读取仓库路径之外的文件、不执行用户输入的命令；每条 git 命令超时 4.5 秒，单个仓库异常不会影响其他仓库显示。
- 限制：不读取裸仓库；不自动 fetch；本地最多同时展示 8 个仓库（含云端合并计数）；云端仅支持 GitHub，单次最多配置 10 个云端仓库；未认证 GitHub API 有每小时 60 次的 IP 限额，建议填写 Token；首次调用本地仓库需要本机已安装 Git（Windows 优先从 `PATH` 与 `Program Files\Git` 查找）。

## 开发与测试

```bash
npm run check            # 插件结构检查
npm run security:scan    # 敏感 API / 后门扫描
npm test                 # 运行时契约测试 + sidecar 端到端测试（需要本机 git 与 Python）
npm run registry:entry   # 生成主仓库注册条目（repo 模式）
```

`scripts/test-sidecar.mjs` 会在临时目录创建真实 Git 仓库，覆盖分支、分支列表、提交装饰引用、上游领先/落后、暂存/修改/未跟踪、Release 标签解析、空仓库、中文提交与特殊字符转义、工作区子仓库扫描、无效路径、树形/列表/Release 视图切换与视图偏好持久化；并通过模拟 GitHub API 覆盖本地/云端混合配置、云端仓库徽标与默认分支、draft 过滤、prerelease 标记、5 分钟缓存命中、点击刷新绕过缓存、Token 请求头与 404 错误文案。本机存在 Ohmydesk 内置 embeddable Python 时会优先用它以 `-I` 隔离模式验证，与宿主启动方式一致。

## 发布

本仓库使用 Ohmydesk 标准第三方插件流程发布：

1. 推送到 `main` 并通过 CI（结构检查、安全扫描、契约测试、CodeQL）。
2. 在 `ohmydesk` 账号下打稳定 tag（当前 `v0.5.1`）。
3. GitHub Actions `Ohmydesk Plugin Trust` 通过 OIDC 请求签发，产物为 `plugin-attestation.json`。
4. 信任 Worker 审核通过后进入插件目录，主仓库只同步一条外部仓库注册信息，不包含本插件源码。

## License

MIT