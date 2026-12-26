#!/usr/bin/env node
/*
 * Git 管理插件 sidecar 端到端测试。
 *
 * 1. 通过 stdin/stdout 私有协议拉起 sidecar（本机有 Ohmydesk 内置 Python 时优先用它，
 *    与宿主启动方式一致；CI 上回退到系统 Python + 最小 sidecar_rt 协议桩）。
 * 2. 在临时目录构造真实 Git 仓库：分支 / 上游领先落后 / 暂存修改未跟踪 / 中文提交 /
 *    空仓库（无提交）/ 工作区下级仓库扫描 / 无效路径。
 * 3. 直接调用 plugin.run(ctx) 校验 HTML 输出、转义与空状态。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sidecarScript = path.join(projectRoot, 'sidecar', 'main.py');
const checks = [];
const fail = (message) => { throw new Error(message); };
const ok = (condition, message) => {
  if (!condition) fail(message);
  checks.push(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gitExec(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
}
function git(cwd, args) {
  return gitExec(['-C', cwd, ...args]);
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

const SIDECAR_RT_STUB = `
import json, struct, sys
_IN = sys.stdin.buffer
_OUT = sys.stdout.buffer
sys.stdout = sys.stderr
class Context:
    def __init__(self):
        self.plugin_id = ""
        self.data_dir = ""
        self.tmp_dir = ""
        self.trust = "user"
def _read():
    header = _IN.read(4)
    if len(header) < 4:
        return None
    size = struct.unpack("<I", header)[0]
    data = _IN.read(size)
    if len(data) < size:
        return None
    return json.loads(data.decode("utf-8"))
def _write(message):
    payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    _OUT.write(struct.pack("<I", len(payload)))
    _OUT.write(payload)
    _OUT.flush()
def serve(handlers):
    ctx = Context()
    while True:
        message = _read()
        if message is None:
            break
        mid = message.get("id")
        method = str(message.get("method") or "")
        params = message.get("params") or {}
        if method == "init":
            ctx.plugin_id = str(params.get("pluginId") or "")
            ctx.data_dir = str(params.get("dataDir") or "")
            ctx.tmp_dir = str(params.get("tmpDir") or "")
            ctx.trust = str(params.get("trust") or "user")
            _write({"jsonrpc": "2.0", "id": mid, "result": {"ok": True}})
            continue
        if method == "shutdown":
            _write({"jsonrpc": "2.0", "id": mid, "result": {"ok": True}})
            break
        handler = handlers.get(method)
        if handler is None:
            _write({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unknown method"}})
            continue
        try:
            _write({"jsonrpc": "2.0", "id": mid, "result": handler(ctx, params)})
        except Exception as exc:
            _write({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": str(exc)}})
`;

function findRuntime(tempRoot) {
  const forceSystem = process.env.OHMYDESK_TEST_FORCE_SYSTEM_PYTHON === '1';
  if (!forceSystem && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const embedded = path.join(process.env.LOCALAPPDATA, 'OhmydeskDesktop', 'app', 'runtime', 'python', 'python.exe');
    if (fs.existsSync(embedded)) {
      return {
        label: 'Ohmydesk embedded Python (isolated -I)',
        exe: embedded,
        args: ['-I', '-B', sidecarScript],
        cwd: path.dirname(embedded),
        env: process.env,
      };
    }
  }
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  let exe = null;
  for (const name of candidates) {
    try {
      const found = execFileSync(name, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (found) { exe = name; break; }
    } catch (_) { /* try next */ }
  }
  if (!exe) fail('找不到可用于测试的 Python 解释器');
  const stubDir = path.join(tempRoot, 'py-stub');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'sidecar_rt.py'), SIDECAR_RT_STUB, 'utf8');
  const env = { ...process.env, PYTHONPATH: stubDir };
  return {
    label: `${exe} + sidecar_rt test stub`,
    exe,
    args: exe === 'py' ? ['-3', '-B', sidecarScript] : ['-B', sidecarScript],
    cwd: projectRoot,
    env,
  };
}

class SidecarClient {
  constructor(runtime) {
    this.proc = spawn(runtime.exe, runtime.args, {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.buffer = Buffer.alloc(0);
    this.nextId = 0;
    this.pending = new Map();
    this.stderr = '';
    this.proc.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk.toString('utf8'); });
    this.proc.on('exit', (code, signal) => {
      for (const [, pending] of this.pending) {
        pending.reject(new Error(`sidecar 提前退出（code=${code} signal=${signal}）：${this.stderr.slice(-400)}`));
      }
      this.pending.clear();
    });
  }

  drain() {
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE(0);
      if (this.buffer.length < 4 + size) return;
      const payload = this.buffer.subarray(4, 4 + size).toString('utf8');
      this.buffer = this.buffer.subarray(4 + size);
      let message;
      try { message = JSON.parse(payload); } catch (_) { continue; }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'sidecar 返回错误'));
      else pending.resolve(message.result);
    }
  }

  request(method, params = {}, timeoutMs = 20000) {
    const id = ++this.nextId;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    this.proc.stdin.write(Buffer.concat([header, payload]));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`sidecar ${method} 超时；stderr=${this.stderr.slice(-300)}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
  }

  async close() {
    try { await this.request('shutdown', {}, 3000); } catch (_) { /* ignore */ }
    await sleep(60);
    try { this.proc.kill(); } catch (_) { /* ignore */ }
  }
}

function initRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  gitExec(['init', '-b', 'main', repoDir]);
  git(repoDir, ['config', 'user.name', 'Ohmydesk Test']);
  git(repoDir, ['config', 'user.email', 'ohmydesk-test@example.invalid']);
  git(repoDir, ['config', 'commit.gpgsign', 'false']);
}
function commitAll(repoDir, message, extra = []) {
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', message, ...extra]);
}

let client;
let tempDir;
try {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ohmydesk-git-test-'));
  const runtime = findRuntime(tempDir);
  console.log(`sidecar test runtime: ${runtime.label}`);
  client = new SidecarClient(runtime);
  const init = await client.request('init', {
    pluginId: 'git-manager',
    dataDir: path.join(tempDir, 'data'),
    tmpDir: path.join(tempDir, 'tmp'),
    trust: 'test',
  });
  ok(init && init.ok === true, 'sidecar 初始化握手成功');

  // ---- repo alpha：分支 / 上游领先落后 / 工作区改动 / 最近提交 ----
  const alpha = path.join(tempDir, 'alpha');
  initRepo(alpha);
  write(path.join(alpha, 'README.md'), '# alpha\n');
  commitAll(alpha, '初始提交：项目骨架');
  const specialSubject = 'feat: 显示 <Git> & "状态"';
  write(path.join(alpha, 'src.txt'), 'hello\n');
  commitAll(alpha, specialSubject, ['--author', 'Alice <alice@example.com>']);
  git(alpha, ['checkout', '-b', 'feature/demo']);

  const remote = path.join(tempDir, 'remote.git');
  gitExec(['init', '--bare', remote]);
  const remoteUrl = remote.replace(/\\/g, '/');
  git(alpha, ['remote', 'add', 'origin', remoteUrl]);
  git(alpha, ['push', '-u', 'origin', 'feature/demo']);

  const other = path.join(tempDir, 'other');
  gitExec(['clone', remoteUrl, other]);
  git(other, ['config', 'user.name', 'Bob']);
  git(other, ['config', 'user.email', 'bob@example.invalid']);
  git(other, ['config', 'commit.gpgsign', 'false']);
  git(other, ['checkout', 'feature/demo']);
  write(path.join(other, 'remote.txt'), 'remote\n');
  commitAll(other, '远程提交：落后测试');
  git(other, ['push', 'origin', 'feature/demo']);

  write(path.join(alpha, 'local.txt'), 'local\n');
  commitAll(alpha, '本地提交：领先测试');
  git(alpha, ['fetch', 'origin']);
  git(alpha, ['tag', '-a', 'v1.0.0', '-m', '首个稳定版本']);
  git(alpha, ['tag', 'v0.9.0', 'HEAD~2']);
  git(alpha, ['tag', 'v0.8.0-rc.1', 'HEAD~2']);

  fs.appendFileSync(path.join(alpha, 'README.md'), 'changed\n', 'utf8');
  write(path.join(alpha, 'staged.txt'), 'staged\n');
  git(alpha, ['add', 'staged.txt']);
  write(path.join(alpha, 'untracked.txt'), 'untracked\n');

  // ---- repo beta：空仓库（还没有提交）----
  const beta = path.join(tempDir, 'beta');
  initRepo(beta);
  write(path.join(beta, 'draft.txt'), 'draft\n');

  // ---- workspace：非仓库目录，下级包含两个仓库 ----
  const workspace = path.join(tempDir, 'workspace');
  const wsMain = path.join(workspace, 'main');
  const wsSecond = path.join(workspace, 'second');
  initRepo(wsMain);
  write(path.join(wsMain, 'README.md'), '# workspace main\n');
  commitAll(wsMain, '工作区 main 仓库');
  initRepo(wsSecond);
  write(path.join(wsSecond, 'README.md'), '# workspace second\n');
  commitAll(wsSecond, '工作区 second 仓库');
  fs.mkdirSync(path.join(workspace, 'not-a-repo'), { recursive: true });

  const notRepo = path.join(tempDir, 'not-a-repo');
  fs.mkdirSync(notRepo, { recursive: true });
  const missing = path.join(tempDir, 'missing-repo');

  const data = await client.request('git.inspect', {
    paths: [alpha, beta, workspace, notRepo, missing],
    limit: 4,
    scanChildren: true,
  });
  ok(Array.isArray(data.repos), 'git.inspect 返回 repos 数组');
  ok(data.repos.length === 6, `展开工作区后应返回 6 个仓库条目（实际 ${data.repos.length}）`);
  ok(Boolean(data.gitVersion), '返回 git 版本');
  ok(Boolean(data.python), '返回 Python 版本');

  const a = data.repos[0];
  ok(a.name === 'alpha', '读取仓库名 alpha');
  ok(a.branch === 'feature/demo' && a.detached === false, '读取当前分支 feature/demo');
  ok(a.upstream === 'origin/feature/demo', '读取上游分支 origin/feature/demo');
  ok(a.ahead === 1 && a.behind === 1, '正确统计领先 1 / 落后 1');
  ok(a.status.staged === 1 && a.status.unstaged === 1 && a.status.untracked === 1 && a.status.conflicted === 0, '正确统计暂存 / 修改 / 未跟踪');
  ok(a.commits.length === 3, '最近提交数量正确且受 limit 限制');
  ok(a.commits[0].subject === '本地提交：领先测试', '最近提交按时间倒序');
  ok(a.commits[1].subject === specialSubject, '保留中文与特殊字符提交说明');
  ok(a.commits[1].author === 'Alice', '保留提交作者');
  ok(Boolean(a.commits[0].shortHash) && Boolean(a.commits[0].hash), '返回短 hash 与完整 hash');
  ok(Number.isFinite(Date.parse(a.commits[0].date)), '提交日期为可解析的 ISO 时间');
  ok(Array.isArray(a.commits[0].refs) && a.commits[0].refs.some((r) => r.type === 'head' && r.name === 'feature/demo'), '最近提交带有 HEAD 装饰引用');
  ok(Array.isArray(a.branches) && a.branches.length === 2, '读取本地分支列表');
  ok(a.branches.some((br) => br.name === 'feature/demo' && br.current === true), '分支列表标记当前分支');
  ok(a.branches.some((br) => br.name === 'main' && br.current === false && br.headShort), '分支列表包含其他分支与最近提交信息');
  ok(Array.isArray(a.releases) && a.releases.length === 3 && a.releaseCount === 3, '读取本地 Release 标签列表');
  ok(a.releases[0].name === 'v1.0.0' && a.releases[0].type === 'tag' && a.releases[0].subject === '首个稳定版本' && a.releases[0].tagger === 'Ohmydesk Test', '解析附注标签的发布说明与发布者');
  ok(Boolean(a.releases[0].targetShort) && Number.isFinite(Date.parse(a.releases[0].date)), 'Release 包含目标提交与日期');
  ok(a.releases.some((r) => r.name === 'v0.9.0' && r.type === 'commit' && r.subject === '初始提交：项目骨架'), '轻量标签回退到目标提交说明');

  const b = data.repos[1];
  ok(b.name === 'beta' && b.branch === 'main' && b.empty === true && b.commits.length === 0, '空仓库显示分支且不报错');
  ok(b.status.untracked === 1, '空仓库也能统计未跟踪文件');
  ok(Array.isArray(b.releases) && b.releases.length === 0 && b.releaseCount === 0, '空仓库返回空 Release 列表');

  const wsChildren = data.repos.slice(2, 4);
  ok(wsChildren[0].name === 'main' && wsChildren[1].name === 'second', '扫描工作区下一级仓库并把 main 排在前面');
  ok(wsChildren[0].commits[0].subject === '工作区 main 仓库', '工作区子仓库读取最近提交');

  const badDir = data.repos[4];
  const badMissing = data.repos[5];
  ok(Boolean(badDir.error) && Boolean(badDir.input.endsWith('not-a-repo')), '非 Git 目录返回错误条目');
  ok(Boolean(badMissing.error), '不存在的路径返回错误条目');

  const noScan = await client.request('git.inspect', { paths: [workspace], limit: 2, scanChildren: false });
  ok(noScan.repos.length === 1 && Boolean(noScan.repos[0].error), '关闭扫描下一级时工作区目录按普通目录报错');
  const onlyOne = await client.request('git.inspect', { paths: [alpha], limit: 1, scanChildren: false });
  ok(onlyOne.repos[0].commits.length === 1, 'limit 参数限制最近提交条数');

  // ---- plugin.js 与真实 sidecar 联动 ----
  const pluginModule = await import(`${pathToFileURL(path.join(projectRoot, 'plugin.js')).href}?test=${Date.now()}`);
  const plugin = pluginModule.default;
  const makeCtx = (options, sidecar, storage) => ({
    options,
    env: { worker: true, timezone: 'Asia/Shanghai', language: 'zh-CN' },
    sidecar,
    ...(storage ? { storage } : {}),
  });
  const sidecarBridge = { call: (method, params) => client.request(method, params) };
  const prefs = {};
  const storage = {
    get: async (key, fallback) => (key in prefs ? prefs[key] : fallback),
    set: async (key, value) => { prefs[key] = value; },
  };
  const result = await plugin.run(makeCtx({ repos: `${alpha}\n${beta}`, limit: 2, scanChildren: false }, sidecarBridge, storage));
  ok(result.view === 'html', 'plugin.run 返回 html 视图');
  ok(result.html.includes('feature/demo'), 'HTML 显示当前分支');
  ok(result.html.includes('领先 1') && result.html.includes('落后 1'), 'HTML 显示领先 / 落后');
  ok(result.html.includes('暂存') && result.html.includes('修改') && result.html.includes('未跟踪'), 'HTML 显示工作区状态');
  ok(result.html.includes('本地提交：领先测试'), 'HTML 显示最近提交说明');
  ok(result.html.includes('&lt;Git&gt;') && !result.html.includes('显示 <Git>'), 'HTML 转义提交说明中的特殊字符');
  ok(result.html.includes('共 2 个仓库'), '多仓库时显示仓库数量');
  ok(result.html.includes('data-plugin-action="view-tree"') && result.html.includes('data-plugin-action="view-list"') && result.html.includes('data-plugin-action="view-release"'), '提供可点击的树形 / 列表 / Release 切换控件');
  ok(result.html.includes('data-plugin-action="refresh"') && Array.isArray(result.actions) && result.actions.length === 0, '刷新动作内联在卡片工具栏中');
  ok(result.html.includes('当前') && result.html.includes('>main<'), '默认树形视图展示当前分支与本地其他分支');
  ok(result.html.includes('data-plugin-view="tree"'), '默认视图标记为 tree');
  ok(prefs.viewMode === undefined, '首次渲染不写入存储');

  const listResult = await plugin.run(makeCtx({ repos: `${alpha}\n${beta}`, limit: 2, scanChildren: false, __action: 'view-list' }, sidecarBridge, storage));
  ok(prefs.viewMode === 'list', '点击列表切换后持久化视图模式');
  ok(listResult.html !== result.html && listResult.html.includes('data-plugin-view="list"') && listResult.html.includes('分支'), '列表视图使用紧凑列表布局');
  ok(listResult.html.includes('data-plugin-action="view-tree"') && listResult.html.includes('data-plugin-action="view-list"'), '列表视图保持切换控件可用');
  const persistedList = await plugin.run(makeCtx({ repos: `${alpha}\n${beta}`, limit: 2, scanChildren: false }, sidecarBridge, storage));
  ok(persistedList.html.includes('data-plugin-view="list"'), '刷新时读取已保存的列表视图模式');
  const releaseResult = await plugin.run(makeCtx({ repos: alpha, scanChildren: false, __action: 'view-release' }, sidecarBridge, storage));
  ok(prefs.viewMode === 'release', '点击 Release 切换后持久化视图模式');
  ok(releaseResult.html.includes('data-plugin-view="release"') && releaseResult.html.includes('v1.0.0') && releaseResult.html.includes('首个稳定版本') && releaseResult.html.includes('最新'), 'Release 视图展示最新版本与发布说明');
  ok(releaseResult.html.includes('v0.9.0') && releaseResult.html.includes('预发布') && releaseResult.html.includes('3 个 Release'), 'Release 视图展示历史版本、预发布标记与数量');
  const persistedRelease = await plugin.run(makeCtx({ repos: alpha, scanChildren: false }, sidecarBridge, storage));
  ok(persistedRelease.html.includes('data-plugin-view="release"'), '刷新时读取已保存的 Release 视图模式');
  const treeAgain = await plugin.run(makeCtx({ repos: `${alpha}\n${beta}`, limit: 2, scanChildren: false, __action: 'view-tree' }, sidecarBridge, storage));
  ok(prefs.viewMode === 'tree' && treeAgain.html.includes('data-plugin-view="tree"'), '点击树形切换后恢复树形视图并持久化');

  const empty = await plugin.run(makeCtx({ repos: '', scanChildren: true }, sidecarBridge, storage));
  ok(empty.view === 'html' && empty.html.includes('还没有配置 Git 仓库'), '未配置仓库时显示空状态引导');
  const noSidecar = await plugin.run(makeCtx({ repos: alpha, scanChildren: false }, undefined));
  ok(noSidecar.view === 'text' && noSidecar.text.includes('sidecar'), '宿主没有 sidecar 时给出明确错误');
  const errorResult = await plugin.run(makeCtx({ repos: notRepo, scanChildren: false }, sidecarBridge, storage));
  ok(errorResult.view === 'html' && errorResult.html.includes('不是 Git 仓库'), '无效仓库路径在卡片内显示错误');

  console.log(`✓ sidecar + plugin 端到端测试通过（${checks.length} 项）`);
  for (const item of checks) console.log(`  ✓ ${item}`);
} catch (err) {
  console.error(`✗ ${err && err.message ? err.message : err}`);
  if (client && client.stderr) console.error(`sidecar stderr:\n${client.stderr.slice(-1200)}`);
  process.exitCode = 1;
} finally {
  if (client) await client.close();
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* ignore */ }
  }
}