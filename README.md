# Git 管理 · Ohmydesk 插件

在 Ohmydesk 桌面卡片里直接查看本机 Git 仓库的分支、上游领先/落后、工作区改动和最近提交。插件代码、sidecar 都在本仓库维护，不内置到 Ohmydesk 主仓库。

- 插件 ID：`git-manager`
- 插件仓库：<https://github.com/ohmydesk/ohmydesk_git>
- 发布账号：`ohmydesk`
- 版本：`v0.3.0`

## 功能

- **可切换视图**：卡片左上角点击「树形 / 列表 / Release」即可切换，选择会通过宿主 `storage` 权限持久化；默认为树形视图。
- **树形视图**：按「仓库 → 分支 → 提交」展示层级；当前分支展开最近提交时间线（带分支/标签装饰），其他本地分支折叠显示最新提交，并标出当前分支与分支数量。
- **列表视图**：紧凑显示仓库状态、当前分支、上游状态与最近提交列表。
- **Release 视图**：读取本地 Git 标签（`refs/tags`）按时间倒序展示发布版本，显示最新标记、预发布标记（如 `-rc` / `-beta`）、发布日期、目标提交、发布者以及附注标签的发布说明；轻量标签自动回退到目标提交说明。只读本地标签，不联网。
- **分支与上游**：读取本地全部 `refs/heads` 分支；显示当前分支、上游 `领先 / 落后 / 已同步`，detached HEAD 显示为 `游离 <短 hash>`；还没有提交的空仓库也能正常显示。只比较本地已有的远程引用，**不会自动 fetch / pull / push**。
- **工作区状态**：统计暂存、修改、未跟踪、冲突数量；工作区干净时显示绿色「干净」，有改动时显示改动总数与分类标签。
- **最近提交**：显示短 hash、提交说明、相对时间、作者，以及 HEAD / 分支 / 标签装饰（悬停可查看完整提交说明、作者与时间）。
- **多仓库**：插件设置里每行填写一个仓库路径；如果填写的是一个工作区目录（本身不是仓库），可以自动扫描它的下一级 Git 仓库（最多 8 个，`main` 优先）。
- **卡片内刷新**：点击卡片工具栏「刷新」立即重读；也可以在插件设置里设置自动刷新间隔。

## 安装

发布完成后可在 Ohmydesk「插件」页搜索 **Git 管理** 安装；也可以直接从仓库 `v0.3.0` tag 安装。

> 本插件带有 Python sidecar（声明 `risk: high`），安装时 Ohmydesk 会要求确认外部脚本权限。sidecar 以当前用户权限运行，请只从可信任来源安装。

安装后点击卡片右上角编辑 → 组件设置，填入本机仓库路径，例如：

```text
C:\Ohmydesk\main
C:\Ohmydesk\Ohmydesk-git-plugin
```

也可以只填一个工作区目录，例如 `C:\Ohmydesk`，并保持「扫描下一级仓库」开启，插件会自动发现下一级仓库。

## 设置项

| 设置 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `repos` | 多行文本 | 空 | 每行一个本机路径；以 `#` 开头的行忽略 |
| `scanChildren` | 开关 | 开启 | 路径不是 Git 仓库时扫描下一级子文件夹（最多 8 个） |
| `limit` | 数字 | `5` | 每个仓库显示的最近提交条数，范围 1–12 |
| `refresh` | 数字 | `60` | 自动刷新间隔，单位秒，范围 5–3600 |

## 安全与权限说明

- 插件前端 `plugin.js` 运行在 Web Worker 中，没有 DOM、文件系统、子进程或网络权限；只通过 `ctx.sidecar.call('git.inspect', ...)` 请求只读 Git 信息。
- manifest 仅声明 `storage` API，用于保存当前的树形/列表视图偏好，不读写其他数据。
- `sidecar/main.py` 只使用 Python 标准库，启动本机 `git` 时**使用参数数组且关闭 shell**，只执行以下只读查询：
  - `git rev-parse --show-toplevel`
  - `git status --porcelain=v2 --branch --untracked-files=normal`
  - `git for-each-ref --sort=-committerdate ... refs/heads`
  - `git for-each-ref --sort=-creatordate ... refs/tags`
  - `git log -n<limit> --encoding=UTF-8 --date=iso-strict ...`
- 调用 git 时固定设置 `GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、`core.fsmonitor=false`，不会交互式询问凭据，不会执行 Git hook，也不会修改仓库或索引。
- sidecar 不联网、不读取仓库路径之外的文件、不执行用户输入的命令；每条 git 命令超时 4.5 秒，单个仓库异常不会影响其他仓库显示。
- 限制：不读取裸仓库；不自动 fetch；最多同时展示 8 个仓库；首次调用需要本机已安装 Git（Windows 优先从 `PATH` 与 `Program Files\Git` 查找）。

## 开发与测试

```bash
npm run check            # 插件结构检查
npm run security:scan    # 敏感 API / 后门扫描
npm test                 # 运行时契约测试 + sidecar 端到端测试（需要本机 git 与 Python）
npm run registry:entry   # 生成主仓库注册表条目（repo 模式）
```

`scripts/test-sidecar.mjs` 会在临时目录创建真实 Git 仓库，覆盖分支、分支列表、提交装饰引用、上游领先/落后、暂存/修改/未跟踪、Release 标签解析、空仓库、中文提交与特殊字符转义、工作区子仓库扫描、无效路径、树形/列表/Release 视图切换与视图偏好持久化。本机存在 Ohmydesk 内置 embeddable Python 时会优先用它以 `-I` 隔离模式验证，与宿主启动方式一致。

## 发布

本仓库使用 Ohmydesk 标准第三方插件流程发布：

1. 推送到 `main` 并通过 CI（结构检查、安全扫描、契约测试、CodeQL）。
2. 在 `ohmydesk` 账号下打稳定 tag（当前 `v0.3.0`）。
3. GitHub Actions `Ohmydesk Plugin Trust` 通过 OIDC 请求签发，产物为 `plugin-attestation.json`。
4. 信任 Worker 审核通过后进入插件目录，主仓库只同步一条外部仓库注册信息，不包含本插件源码。

## License

MIT