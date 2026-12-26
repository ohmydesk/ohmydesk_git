/*
 * Git 管理：显示本机 Git 仓库的当前分支、工作区状态与最近提交。
 *
 * 插件本身在 Worker 中执行，只通过 ctx.sidecar.call 向自带 Python sidecar
 * 请求只读的 git status / git log 信息；sidecar 只调用本机 git，不联网。
 */

/* @ohmydesk-manifest */
export const manifest = {
  schema: 1,
  id: 'git-manager',
  name: 'Git 管理',
  version: '0.1.0',
  author: 'Ohmydesk',
  description: '在桌面查看本机 Git 仓库的当前分支、工作区改动和最近提交，支持多仓库与工作区自动发现。',
  tags: ['开发与工具', 'Git'],
  entry: './plugin.js',
  cors: [],
  apis: [],
  nativeHost: [],
  sidecar: { entry: 'sidecar/main.py', timeoutMs: 15000 },
  settings: [
    {
      key: 'repos',
      label: 'Git 仓库路径',
      type: 'textarea',
      default: '',
      hint: '每行一个本机路径，例如 C:\\Ohmydesk\\main；以 # 开头的行会忽略',
    },
    {
      key: 'scanChildren',
      label: '扫描下一级仓库',
      type: 'switch',
      default: true,
      hint: '路径本身不是 Git 仓库时，自动扫描它的下一级子文件夹（最多 8 个仓库）',
    },
    {
      key: 'limit',
      label: '最近提交条数',
      type: 'number',
      default: 5,
      min: 1,
      max: 12,
    },
    {
      key: 'refresh',
      label: '自动刷新间隔（秒）',
      type: 'number',
      default: 60,
      min: 5,
      max: 3600,
      hint: '每次刷新都在本机读取 git status 与 git log',
    },
  ],
  risk: 'high',
};

const MAX_PATHS = 20;
const MAX_SHOWN_REPOS = 8;

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortText(value, maxChars) {
  const chars = Array.from(cleanText(value));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function textUnits(ch) {
  const code = ch.codePointAt(0) || 0;
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff)
    ? 2
    : 1;
}

/** 按半角单位截断，尽量让 280px 宽的卡片里也能完整显示省略号。 */
function fitText(value, maxUnits) {
  const chars = Array.from(cleanText(value));
  let units = 0;
  for (let i = 0; i < chars.length; i += 1) {
    units += textUnits(chars[i]);
    if (units > maxUnits) {
      const limit = Math.max(1, maxUnits - 1);
      let used = 0;
      let end = 0;
      while (end < chars.length && used + textUnits(chars[end]) <= limit) {
        used += textUnits(chars[end]);
        end += 1;
      }
      return `${chars.slice(0, Math.max(1, end)).join('')}…`;
    }
  }
  return chars.join('');
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parsePaths(raw) {
  const lines = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/\r?\n/);
  const out = [];
  const seen = new Set();
  for (const item of lines) {
    let text = String(item == null ? '' : item).trim();
    if (!text || text.startsWith('#')) continue;
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
      text = text.slice(1, -1).trim();
    }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= MAX_PATHS) break;
  }
  return out;
}

function relativeTime(iso, now) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, now - t);
  if (diff < 60000) return '刚刚';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === new Date(now).getFullYear()) return `${mm}-${dd}`;
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function chip(label, count, tone) {
  const bg = tone === 'danger'
    ? 'var(--color-destructive-surface, rgba(229, 72, 77, 0.14))'
    : tone === 'info'
      ? 'var(--color-info-surface, rgba(64, 153, 255, 0.14))'
      : 'var(--color-warning-surface)';
  const fg = tone === 'danger'
    ? 'var(--color-destructive-surface-foreground, #f87171)'
    : tone === 'info'
      ? 'var(--color-info-surface-foreground, var(--color-info))'
      : 'var(--color-warning-surface-foreground)';
  return `<span style="display:inline-flex;flex:none;align-items:center;gap:3px;padding:1px 6px;border-radius:5px;font-size:10.5px;line-height:1.45;white-space:nowrap;background-color:${bg};color:${fg}">${esc(label)} <b style="font-weight:600">${count}</b></span>`;
}

function emptyHtml() {
  return `
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-height:104px;padding:6px 4px;text-align:center;width:100%">
      <div style="font-size:21px;line-height:1;color:var(--color-foreground-subtlest)">⎇</div>
      <div style="font-size:12px;font-weight:600;color:var(--color-foreground)">还没有配置 Git 仓库</div>
      <div style="font-size:11px;line-height:1.5;color:var(--color-foreground-subtle)">点右上角编辑 → 组件设置<br>填写本机仓库路径，每行一个</div>
    </div>`;
}

function errorHtml(message) {
  return `
    <div style="display:flex;flex-direction:column;gap:5px;padding:8px;border-radius:8px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);width:100%">
      <div style="font-size:12px;font-weight:600">Git 状态读取失败</div>
      <div style="font-size:11px;line-height:1.5;overflow-wrap:break-word">${esc(message)}</div>
    </div>`;
}

function commitRows(repo, now) {
  const commits = Array.isArray(repo.commits) ? repo.commits : [];
  if (!commits.length) {
    return `<div style="padding:2px 0;font-size:11px;color:var(--color-foreground-subtlest)">${repo.empty ? '仓库还没有提交' : '没有读到提交记录'}</div>`;
  }
  return commits.map((commit, index) => {
    const shortHash = shortText(commit.shortHash || commit.hash || '???????', 10);
    const subject = cleanText(commit.subject) || '(无提交说明)';
    const author = cleanText(commit.author) || '未知作者';
    const time = relativeTime(commit.date, now);
    const title = `${subject} · ${author}${time ? ` · ${time}` : ''}`;
    return `
      <div style="display:flex;align-items:center;gap:6px;min-width:0;line-height:1.55" title="${esc(title)}">
        <code style="flex:none;padding:1px 4px;border-radius:4px;background-color:var(--color-surface);color:var(--color-foreground-subtlest);font-size:10.5px;line-height:1.4">${esc(shortHash)}</code>
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:11.5px;color:${index === 0 ? 'var(--color-foreground)' : 'var(--color-foreground-subtle)'}">${esc(fitText(subject, 27))}</span>
        <span style="flex:none;font-size:10px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
      </div>`;
  }).join('');
}

function repoSection(repo, index, now) {
  const separated = index > 0
    ? 'padding-top:8px;border-top:1px solid var(--color-border)'
    : 'padding-top:0';
  if (!repo || repo.error) {
    const label = fitText((repo && (repo.name || repo.input)) || '仓库', 24);
    return `
      <section style="display:flex;flex-direction:column;gap:4px;min-width:0;${separated}">
        <div style="display:flex;align-items:center;gap:6px;min-width:0">
          <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:600;color:var(--color-foreground)" title="${esc((repo && repo.input) || label)}">${esc(label)}</span>
          <span style="flex:none;padding:1px 6px;border-radius:999px;font-size:10.5px;background-color:var(--color-destructive-surface, rgba(229, 72, 77, 0.14));color:var(--color-destructive-surface-foreground, #f87171)">不可用</span>
        </div>
        <div style="font-size:11px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(cleanText(repo && repo.error) || '不是 Git 仓库')}</div>
      </section>`;
  }

  const status = repo.status || {};
  const staged = countOf(status.staged);
  const unstaged = countOf(status.unstaged);
  const untracked = countOf(status.untracked);
  const conflicted = countOf(status.conflicted);
  const clean = staged + unstaged + untracked + conflicted === 0;
  const branchText = repo.detached
    ? `游离 ${fitText(repo.headShort || repo.branch || 'HEAD', 7)}`
    : fitText(repo.branch || 'HEAD', 18);
  const branchTitle = repo.detached
    ? `游离 HEAD @ ${repo.headShort || ''}`
    : `当前分支 ${repo.branch || 'HEAD'}${repo.upstream ? ` → ${repo.upstream}` : ''}`;

  const meta = [];
  if (clean) {
    meta.push(`<span style="flex:none;display:inline-flex;align-items:center;gap:4px;font-size:10.5px;color:var(--color-success-surface-foreground)"><span style="width:6px;height:6px;border-radius:50%;background-color:var(--color-success);flex:none"></span>工作区干净</span>`);
  } else {
    if (staged) meta.push(chip('暂存', staged, 'warning'));
    if (unstaged) meta.push(chip('修改', unstaged, 'warning'));
    if (untracked) meta.push(chip('未跟踪', untracked, 'info'));
    if (conflicted) meta.push(chip('冲突', conflicted, 'danger'));
  }

  const ahead = countOf(repo.ahead);
  const behind = countOf(repo.behind);
  if (repo.upstream) {
    if (ahead) meta.push(`<span style="flex:none;font-size:10.5px;font-weight:600;color:var(--color-success-surface-foreground)" title="领先 ${esc(repo.upstream)} ${ahead} 个提交">↑${ahead}</span>`);
    if (behind) meta.push(`<span style="flex:none;font-size:10.5px;font-weight:600;color:var(--color-warning-surface-foreground)" title="落后 ${esc(repo.upstream)} ${behind} 个提交">↓${behind}</span>`);
    if (!ahead && !behind) meta.push(`<span style="flex:none;font-size:10.5px;color:var(--color-foreground-subtlest);white-space:nowrap;overflow:hidden" title="与上游 ${esc(repo.upstream)} 同步">⇄ ${esc(fitText(repo.upstream, 14))}</span>`);
  }

  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const warning = cleanText(repo.warning)
    ? `<div style="font-size:10px;line-height:1.4;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(repo.warning)}</div>`
    : '';
  return `
    <section style="display:flex;flex-direction:column;gap:4px;min-width:0;${separated}">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12.5px;font-weight:650;color:var(--color-foreground)" title="${esc(repoTitle)}">${esc(fitText(repo.name || repoTitle || '仓库', 22))}</span>
        <span style="display:inline-flex;align-items:center;gap:4px;flex:none;max-width:68%;padding:1px 7px;border-radius:999px;background-color:var(--color-surface);border:1px solid var(--color-border);font-size:10.5px;line-height:1.5;color:var(--color-foreground);white-space:nowrap;overflow:hidden" title="${esc(branchTitle)}"><span style="color:var(--color-foreground-subtlest);flex:none">⎇</span><span style="overflow:hidden;white-space:nowrap">${esc(branchText)}</span></span>
      </div>
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0">${meta.join('')}</div>
      <div style="display:flex;flex-direction:column;gap:1px;min-width:0;margin-top:2px">${commitRows(repo, now)}</div>
      ${warning}
    </section>`;
}

function renderResult(data, now) {
  if (data && data.error) return errorHtml(data.error);
  const repos = (Array.isArray(data && data.repos) ? data.repos : []).slice(0, MAX_SHOWN_REPOS);
  if (!repos.length) return errorHtml('没有得到任何仓库信息，请检查插件设置里的路径。');
  const sections = repos.map((repo, index) => repoSection(repo, index, now)).join('');
  const notes = [];
  if (repos.length > 1) notes.push(`共 ${repos.length} 个仓库`);
  const truncated = countOf(data && data.truncated);
  if (truncated) notes.push(`另有 ${truncated} 个未显示`);
  const note = notes.length
    ? `<div style="font-size:10px;color:var(--color-foreground-subtlest);padding-top:2px">${esc(notes.join(' · '))}</div>`
    : '';
  return `<div style="display:flex;flex-direction:column;gap:8px;width:100%;min-width:0">${sections}${note}</div>`;
}

export default {
  id: 'git-manager',
  name: 'Git 管理',
  settings: manifest.settings,

  async run(ctx) {
    const started = (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
    const now = Date.now();
    const updatedAt = Math.floor(now / 1000);
    const options = (ctx && ctx.options) || {};
    const paths = parsePaths(options.repos);
    const limit = clampInt(options.limit, 1, 12, 5);
    const scanChildren = !(options.scanChildren === false || options.scanChildren === 'false' || options.scanChildren === 0 || options.scanChildren === '0');
    const actions = [{ key: 'refresh', label: '刷新' }];
    const latency = () => Math.max(0, Math.round(((typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now()) - started));

    if (!paths.length) {
      return {
        view: 'html',
        html: emptyHtml(),
        actions,
        latencyMs: 0,
        updatedAt,
        pluginRuntime: 'Python',
      };
    }

    if (!ctx.sidecar || typeof ctx.sidecar.call !== 'function') {
      return {
        view: 'text',
        text: '当前宿主没有启用 Python sidecar，读不到本机 Git 仓库。',
        hint: '需要带 Python 运行时的 Ohmydesk 桌面宿主；安装插件时请确认外部脚本权限',
      };
    }

    let data;
    try {
      data = await ctx.sidecar.call('git.inspect', { paths, limit, scanChildren });
    } catch (err) {
      const message = err && err.message ? err.message : String(err || '未知错误');
      return {
        view: 'html',
        html: errorHtml(message),
        actions,
        latencyMs: latency(),
        updatedAt,
        pluginRuntime: 'Python',
      };
    }

    return {
      view: 'html',
      html: renderResult(data, now),
      actions,
      latencyMs: latency(),
      updatedAt,
      pluginRuntime: 'Python',
      hint: data && data.gitVersion ? `git ${data.gitVersion}` : '',
    };
  },
};