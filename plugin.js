/*
 * Git 管理（v0.3.0）：桌面卡片内查看本机 Git 仓库的分支、状态与最近提交。
 *
 * 支持三种可切换视图：
 *   - 树形（默认）：仓库 → 分支 → 提交的层级树，当前分支展开提交时间线；
 *   - 列表：紧凑的仓库状态 + 最近提交列表；
 *   - Release：按本地 Git 标签展示发布版本（最新版本、预发布标记、日期与标签说明）。
 * 视图模式保存在插件 storage，点击卡片内「树形 / 列表 / Release」即可切换。
 *
 * 插件运行在 Web Worker 中，只通过 ctx.sidecar.call 请求只读 Git 信息；
 * sidecar 的调用见 sidecar/main.py。
 */

/* @ohmydesk-manifest */
export const manifest = {
  schema: 1,
  id: 'git-manager',
  name: 'Git 管理',
  version: '0.3.0',
  author: 'Ohmydesk',
  description: '在桌面以可切换的树形/列表/Release 视图查看本机 Git 仓库的分支、工作区改动、最近提交与发布版本。',
  tags: ['开发与工具', 'Git'],
  entry: './plugin.js',
  cors: [],
  apis: ['storage'],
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
const MAX_TREE_BRANCHES = 3;
const MAX_RELEASE_ITEMS = 3;
const HASH_STYLE = 'flex:none;padding:1px 4px;border-radius:4px;background-color:var(--color-surface);color:var(--color-foreground-subtlest);font-size:9px;line-height:1.4';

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

/** 按半角单位截断，尽量让窄卡片里也能完整显示省略号。 */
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

function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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

function statusInfo(repo) {
  const status = (repo && repo.status) || {};
  const staged = countOf(status.staged);
  const unstaged = countOf(status.unstaged);
  const untracked = countOf(status.untracked);
  const conflicted = countOf(status.conflicted);
  return {
    staged,
    unstaged,
    untracked,
    conflicted,
    clean: staged + unstaged + untracked + conflicted === 0,
    total: staged + unstaged + untracked + conflicted,
  };
}

function statusPill(info) {
  if (info.clean) {
    return `<span style="display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 8px;border-radius:999px;background-color:var(--color-success-surface);color:var(--color-success-surface-foreground);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap"><span style="width:5px;height:5px;border-radius:50%;background-color:var(--color-success);flex:none"></span>干净</span>`;
  }
  const bg = info.conflicted ? 'var(--color-destructive-surface)' : 'var(--color-warning-surface)';
  const fg = info.conflicted ? 'var(--color-destructive-surface-foreground)' : 'var(--color-warning-surface-foreground)';
  const dot = info.conflicted ? 'var(--color-destructive)' : 'var(--color-warning)';
  return `<span style="display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 8px;border-radius:999px;background-color:${bg};color:${fg};font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap"><span style="width:5px;height:5px;border-radius:50%;background-color:${dot};flex:none"></span>${info.total} 处改动</span>`;
}

function chip(label, count, tone) {
  const bg = tone === 'danger'
    ? 'var(--color-destructive-surface)'
    : tone === 'info'
      ? 'color-mix(in srgb, var(--color-link) 14%, transparent)'
      : 'var(--color-warning-surface)';
  const fg = tone === 'danger'
    ? 'var(--color-destructive-surface-foreground)'
    : tone === 'info'
      ? 'var(--color-link)'
      : 'var(--color-warning-surface-foreground)';
  return `<span style="display:inline-flex;flex:none;align-items:center;gap:3px;padding:1px 6px;border-radius:5px;font-size:9.5px;line-height:1.45;white-space:nowrap;background-color:${bg};color:${fg}">${esc(label)} <b style="font-weight:650">${count}</b></span>`;
}

function statusChips(info) {
  const out = [];
  if (info.conflicted) out.push(chip('冲突', info.conflicted, 'danger'));
  if (info.staged) out.push(chip('暂存', info.staged, 'warning'));
  if (info.unstaged) out.push(chip('修改', info.unstaged, 'warning'));
  if (info.untracked) out.push(chip('未跟踪', info.untracked, 'info'));
  return out;
}

function aheadBehindHtml(repo) {
  const ahead = countOf(repo && repo.ahead);
  const behind = countOf(repo && repo.behind);
  const upstream = cleanText(repo && repo.upstream);
  const out = [];
  if (ahead) {
    out.push(`<span style="flex:none;font-size:9.5px;font-weight:600;color:var(--color-success-surface-foreground);white-space:nowrap" title="领先 ${esc(upstream || '上游')} ${ahead} 个提交">领先 ${ahead}</span>`);
  }
  if (behind) {
    out.push(`<span style="flex:none;font-size:9.5px;font-weight:600;color:var(--color-warning-surface-foreground);white-space:nowrap" title="落后 ${esc(upstream || '上游')} ${behind} 个提交">落后 ${behind}</span>`);
  }
  if (upstream && !ahead && !behind) {
    out.push(`<span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap" title="与上游 ${esc(upstream)} 同步">已同步</span>`);
  }
  return out.join('');
}

function refBadge(ref) {
  const type = String((ref && ref.type) || 'remote');
  const name = cleanText(ref && ref.name);
  if (!name) return '';
  if (type === 'head') {
    const title = name === 'HEAD' ? 'HEAD' : `HEAD → ${name}`;
    return `<span style="flex:none;padding:1px 5px;border-radius:4px;background-color:var(--color-foreground);color:var(--color-background);font-size:8.5px;font-weight:650;line-height:1.45;white-space:nowrap" title="${esc(title)}">HEAD</span>`;
  }
  if (type === 'tag') {
    return `<span style="flex:none;padding:1px 5px;border-radius:4px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);font-size:8.5px;font-weight:600;line-height:1.45;white-space:nowrap" title="标签 ${esc(name)}"># ${esc(fitText(name, 12))}</span>`;
  }
  if (type === 'local') {
    return `<span style="flex:none;padding:1px 5px;border-radius:4px;background-color:var(--color-surface);color:var(--color-foreground-subtle);font-size:8.5px;line-height:1.45;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 12))}</span>`;
  }
  return `<span style="flex:none;padding:1px 5px;border-radius:4px;background-color:var(--color-surface);color:var(--color-foreground-subtlest);font-size:8.5px;line-height:1.45;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 12))}</span>`;
}

function commitTitle(commit, now) {
  const subject = cleanText(commit.subject) || '(无提交说明)';
  const author = cleanText(commit.author) || '未知作者';
  const time = relativeTime(commit.date, now);
  return `${subject} · ${author}${time ? ` · ${time}` : ''}`;
}

function renderToolbar(mode) {
  const tab = (action, label, active) => `<span role="button" data-plugin-action="${action}" style="display:inline-flex;align-items:center;justify-content:center;padding:3px 11px;border-radius:7px;font-size:10.5px;line-height:1.4;font-weight:${active ? 650 : 500};white-space:nowrap;background-color:${active ? 'var(--color-foreground)' : 'transparent'};color:${active ? 'var(--color-background)' : 'var(--color-foreground-subtle)'}">${label}</span>`;
  return `<div data-plugin-view="${mode}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0">
    <div style="display:inline-flex;align-items:center;gap:1px;padding:2px;border-radius:9px;background-color:var(--color-surface);border:1px solid var(--color-border);flex:none">
      ${tab('view-tree', '树形', mode === 'tree')}
      ${tab('view-list', '列表', mode === 'list')}
      ${tab('view-release', 'Release', mode === 'release')}
    </div>
    <span role="button" data-plugin-action="refresh" title="刷新 Git 状态" style="display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:8px;font-size:10.5px;line-height:1.4;color:var(--color-foreground-subtle);background-color:var(--color-surface);border:1px solid var(--color-border);white-space:nowrap;flex:none">↻ 刷新</span>
  </div>`;
}

function emptyHtml(mode) {
  return `<div style="display:flex;flex-direction:column;gap:10px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-height:108px;padding:4px 6px;text-align:center;width:100%">
      <div style="display:flex;align-items:center;gap:5px;font-size:11px;color:var(--color-foreground-subtlest);line-height:1">
        <span style="width:6px;height:6px;border-radius:50%;background-color:var(--color-foreground-subtlest);flex:none"></span>
        <span style="width:12px;height:1px;background-color:var(--color-border-hover);display:block"></span>
        <span style="width:5px;height:5px;border-radius:50%;border:1.5px solid var(--color-foreground-subtlest);display:block"></span>
      </div>
      <div style="font-size:12px;font-weight:600;color:var(--color-foreground)">还没有配置 Git 仓库</div>
      <div style="font-size:11px;line-height:1.55;color:var(--color-foreground-subtle)">打开卡片设置，填写本机仓库路径<br>例如 C:\\Ohmydesk\\main，每行一个</div>
    </div>
  </div>`;
}

function errorHtml(mode, message) {
  return `<div style="display:flex;flex-direction:column;gap:10px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;gap:5px;padding:9px 10px;border-radius:9px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);width:100%">
      <div style="font-size:11.5px;font-weight:600">Git 状态读取失败</div>
      <div style="font-size:10.5px;line-height:1.5;overflow-wrap:break-word">${esc(message)}</div>
    </div>
  </div>`;
}

function treeCommitRow(commit, index, total, now) {
  const latest = index === 0;
  const last = index === total - 1;
  const subject = fitText(cleanText(commit.subject) || '(无提交说明)', 42);
  const author = fitText(cleanText(commit.author) || '未知作者', 16);
  const time = relativeTime(commit.date, now);
  const refs = Array.isArray(commit.refs) ? commit.refs.slice(0, 2) : [];
  const refsHtml = refs.map(refBadge).join('');
  const hash = shortText(commit.shortHash || commit.hash || '???????', 9);
  return `<div style="display:flex;gap:0;min-width:0" title="${esc(commitTitle(commit, now))}">
    <div style="width:14px;flex:none;display:flex;flex-direction:column;align-items:center">
      <div style="width:2px;height:${latest ? '3px' : '0'};background-color:var(--color-border);flex:none"></div>
      <div style="width:${latest ? '9px' : '7px'};height:${latest ? '9px' : '7px'};border-radius:50%;flex:none;background-color:${latest ? 'var(--color-foreground)' : 'var(--color-card)'};border:2px solid ${latest ? 'var(--color-foreground)' : 'var(--color-border-hover)'}"></div>
      <div style="width:2px;flex:1;min-height:${last ? '0' : '8px'};background-color:${last ? 'transparent' : 'var(--color-border)'}"></div>
    </div>
    <div style="flex:1;min-width:0;padding:0 0 ${last ? '1px' : '8px'} 6px;display:flex;flex-direction:column;gap:2px">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:11.5px;line-height:1.45;font-weight:${latest ? 600 : 500};color:var(--color-foreground)">${esc(subject)}</span>
        <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden">
        <code style="${HASH_STYLE}">${esc(hash)}</code>
        <span style="font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap;overflow:hidden">${esc(author)}</span>
        ${refsHtml}
      </div>
    </div>
  </div>`;
}

function treeCommitList(repo, now) {
  const commits = Array.isArray(repo.commits) ? repo.commits : [];
  if (!commits.length) {
    return `<div style="display:flex;align-items:center;gap:6px;padding:2px 0 0 13px;font-size:10.5px;color:var(--color-foreground-subtlest)">${repo.empty ? '还没有提交' : '暂无提交记录'}</div>`;
  }
  return `<div style="display:flex;flex-direction:column;min-width:0;margin-top:2px">${commits.map((commit, index) => treeCommitRow(commit, index, commits.length, now)).join('')}</div>`;
}

function treeOtherBranch(branch, now) {
  const name = cleanText(branch.name);
  if (!name) return '';
  const time = relativeTime(branch.date, now);
  const subject = fitText(cleanText(branch.subject) || '暂无提交', 36);
  const hash = branch.headShort ? `<code style="${HASH_STYLE}">${esc(shortText(branch.headShort, 9))}</code>` : '';
  return `<div style="display:flex;flex-direction:column;gap:2px;min-width:0">
    <div style="display:flex;align-items:center;gap:6px;min-width:0">
      <span style="width:7px;height:7px;border-radius:50%;border:1.5px solid var(--color-border-hover);background-color:var(--color-card);flex:none"></span>
      <span style="font-size:11px;font-weight:550;color:var(--color-foreground-subtle);overflow:hidden;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 24))}</span>
      <span style="flex:1;min-width:0"></span>
      <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
    </div>
    <div style="display:flex;align-items:center;gap:6px;padding-left:13px;min-width:0">
      <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:10px;color:var(--color-foreground-subtlest)">${esc(subject)}</span>
      ${hash}
    </div>
  </div>`;
}

function treeRepo(repo, index, now) {
  const separated = index > 0
    ? 'padding-top:10px;border-top:1px solid var(--color-border)'
    : 'padding-top:0';
  if (!repo || repo.error) {
    const label = fitText((repo && (repo.name || repo.input)) || '仓库', 24);
    return `<section style="display:flex;flex-direction:column;gap:4px;min-width:0;${separated}">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:650;color:var(--color-foreground)" title="${esc((repo && repo.input) || label)}">${esc(label)}</span>
        <span style="flex:none;padding:1px 7px;border-radius:999px;font-size:9.5px;background-color:var(--color-destructive-surface);color:var(--color-destructive-surface-foreground)">不可用</span>
      </div>
      <div style="font-size:10.5px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(cleanText(repo && repo.error) || '不是 Git 仓库')}</div>
    </section>`;
  }

  const info = statusInfo(repo);
  const chips = statusChips(info).join('');
  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const branches = Array.isArray(repo.branches) ? repo.branches : [];
  const currentName = repo.detached ? '' : cleanText(repo.branch || '');
  const otherBranches = branches
    .filter((branch) => branch && branch.name && branch.name !== currentName && !branch.current)
    .slice(0, MAX_TREE_BRANCHES);
  const currentInList = !repo.detached && branches.some((branch) => branch.name === currentName);
  const remainingBranches = Math.max(0, branches.length - otherBranches.length - (currentInList ? 1 : 0));
  const currentLabel = repo.detached
    ? `游离 ${fitText(repo.headShort || repo.branch || 'HEAD', 10)}`
    : fitText(currentName || 'HEAD', 24);
  const currentTitle = repo.detached
    ? `游离 HEAD @ ${repo.headShort || ''}`
    : `当前分支 ${currentName || 'HEAD'}${repo.upstream ? ` → ${repo.upstream}` : ''}`;
  const warning = cleanText(repo.warning)
    ? `<div style="font-size:9.5px;line-height:1.4;color:var(--color-warning-surface-foreground);overflow-wrap:break-word;padding-left:13px">${esc(repo.warning)}</div>`
    : '';

  return `<section style="display:flex;flex-direction:column;gap:0;min-width:0;${separated}">
    <div style="display:flex;align-items:center;gap:7px;min-width:0">
      <span style="font-size:9px;color:var(--color-foreground-subtlest);flex:none;line-height:1">▾</span>
      <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12.5px;font-weight:650;color:var(--color-foreground)" title="${esc(repoTitle)}">${esc(fitText(repo.name || repoTitle || '仓库', 24))}</span>
      ${statusPill(info)}
    </div>
    <div style="display:flex;flex-direction:column;gap:6px;margin-left:4px;margin-top:6px;padding-left:11px;border-left:1px solid var(--color-border);min-width:0">
      <div style="display:flex;flex-direction:column;gap:4px;min-width:0">
        <div style="display:flex;align-items:center;gap:6px;min-width:0">
          <span style="width:7px;height:7px;border-radius:50%;background-color:var(--color-foreground);flex:none"></span>
          <span style="font-size:11.5px;font-weight:650;color:var(--color-foreground);overflow:hidden;white-space:nowrap" title="${esc(currentTitle)}">${esc(currentLabel)}</span>
          <span style="flex:none;padding:1px 5px;border-radius:5px;background-color:var(--color-foreground);color:var(--color-background);font-size:8.5px;font-weight:650;line-height:1.45;white-space:nowrap">当前分支</span>
          <span style="flex:1;min-width:0"></span>
          <span style="display:inline-flex;align-items:center;gap:5px;flex:none">${aheadBehindHtml(repo)}</span>
        </div>
        ${chips ? `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding-left:13px">${chips}</div>` : ''}
        ${treeCommitList(repo, now)}
        ${warning}
      </div>
      ${otherBranches.map((branch) => treeOtherBranch(branch, now)).join('')}
      ${remainingBranches ? `<div style="font-size:9.5px;color:var(--color-foreground-subtlest);padding-left:13px">另有 ${remainingBranches} 个分支</div>` : ''}
    </div>
  </section>`;
}

function listCommitRow(commit, index, now) {
  const latest = index === 0;
  const subject = fitText(cleanText(commit.subject) || '(无提交说明)', 38);
  const time = relativeTime(commit.date, now);
  const hash = shortText(commit.shortHash || commit.hash || '???????', 9);
  return `<div style="display:flex;align-items:center;gap:6px;min-width:0;line-height:1.55" title="${esc(commitTitle(commit, now))}">
    <code style="${HASH_STYLE}">${esc(hash)}</code>
    <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:11px;color:${latest ? 'var(--color-foreground)' : 'var(--color-foreground-subtle)'};font-weight:${latest ? 550 : 400}">${esc(subject)}</span>
    <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
  </div>`;
}

function listRepo(repo, index, now) {
  const separated = index > 0
    ? 'padding-top:10px;border-top:1px solid var(--color-border)'
    : 'padding-top:0';
  if (!repo || repo.error) {
    const label = fitText((repo && (repo.name || repo.input)) || '仓库', 24);
    return `<section style="display:flex;flex-direction:column;gap:4px;min-width:0;${separated}">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:650;color:var(--color-foreground)" title="${esc((repo && repo.input) || label)}">${esc(label)}</span>
        <span style="flex:none;padding:1px 7px;border-radius:999px;font-size:9.5px;background-color:var(--color-destructive-surface);color:var(--color-destructive-surface-foreground)">不可用</span>
      </div>
      <div style="font-size:10.5px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(cleanText(repo && repo.error) || '不是 Git 仓库')}</div>
    </section>`;
  }

  const info = statusInfo(repo);
  const chips = statusChips(info).join('');
  const ab = aheadBehindHtml(repo);
  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const branchText = repo.detached
    ? `游离 ${fitText(repo.headShort || repo.branch || 'HEAD', 7)}`
    : fitText(repo.branch || 'HEAD', 22);
  const branchTitle = repo.detached
    ? `游离 HEAD @ ${repo.headShort || ''}`
    : `当前分支 ${repo.branch || 'HEAD'}${repo.upstream ? ` → ${repo.upstream}` : ''}`;
  const commits = Array.isArray(repo.commits) ? repo.commits : [];
  const commitsHtml = commits.length
    ? commits.map((commit, i) => listCommitRow(commit, i, now)).join('')
    : `<div style="padding:2px 0;font-size:10.5px;color:var(--color-foreground-subtlest)">${repo.empty ? '仓库还没有提交' : '没有读到提交记录'}</div>`;
  const warning = cleanText(repo.warning)
    ? `<div style="font-size:9.5px;line-height:1.4;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(repo.warning)}</div>`
    : '';

  return `<section style="display:flex;flex-direction:column;gap:5px;min-width:0;${separated}">
    <div style="display:flex;align-items:center;gap:6px;min-width:0">
      <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:650;color:var(--color-foreground)" title="${esc(repoTitle)}">${esc(fitText(repo.name || repoTitle || '仓库', 24))}</span>
      ${statusPill(info)}
    </div>
    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0">
      <span style="display:inline-flex;align-items:center;gap:5px;flex:none;max-width:100%;padding:2px 7px;border-radius:6px;background-color:var(--color-surface);border:1px solid var(--color-border);font-size:10px;line-height:1.4;color:var(--color-foreground);white-space:nowrap;overflow:hidden" title="${esc(branchTitle)}">
        <span style="font-size:8.5px;color:var(--color-foreground-subtlest);flex:none">分支</span>
        <span style="overflow:hidden;white-space:nowrap;font-weight:600">${esc(branchText)}</span>
      </span>
      ${ab}
      ${chips}
    </div>
    <div style="display:flex;flex-direction:column;gap:1px;min-width:0;margin-top:1px">${commitsHtml}</div>
    ${warning}
  </section>`;
}

function isPrereleaseTag(name) {
  return /(?:^|[-._])(?:alpha|beta|rc|pre|preview|dev|nightly|canary)(?:[.\-_]|\d|$)/i.test(cleanText(name));
}

function releaseCard(release, index, now) {
  const name = cleanText(release && release.name) || '未命名标签';
  const subject = fitText(cleanText(release && release.subject) || '暂无发布说明', 64);
  const pre = isPrereleaseTag(name);
  const date = relativeTime(release && release.date, now);
  const target = shortText((release && (release.targetShort || release.tagShort)) || '???????', 9);
  const tagger = fitText(cleanText(release && release.tagger) || 'Release', 18);
  const accent = index === 0 ? 'var(--color-success)' : 'var(--color-border-hover)';
  return `<div style="display:flex;gap:8px;min-width:0;padding:9px 10px 9px 9px;border-radius:10px;background-color:var(--color-surface);border:1px solid var(--color-border)">
    <span style="width:3px;border-radius:999px;background-color:${accent};flex:none;align-self:stretch"></span>
    <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="font-size:12.5px;font-weight:700;line-height:1.35;color:var(--color-foreground);overflow:hidden;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 22))}</span>
        ${index === 0 ? `<span style="flex:none;padding:1px 5px;border-radius:5px;background-color:var(--color-foreground);color:var(--color-background);font-size:8.5px;font-weight:650;line-height:1.45;white-space:nowrap">最新</span>` : ''}
        ${pre ? `<span style="flex:none;padding:1px 5px;border-radius:5px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);font-size:8.5px;font-weight:600;line-height:1.45;white-space:nowrap">预发布</span>` : ''}
        <span style="flex:1;min-width:0"></span>
        <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap" title="${esc(release && release.date ? release.date : '')}">${esc(date)}</span>
      </div>
      <div style="font-size:10.5px;line-height:1.5;color:var(--color-foreground-subtle);overflow-wrap:break-word">${esc(subject)}</div>
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <code style="${HASH_STYLE}">${esc(target)}</code>
        <span style="font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap;overflow:hidden">${esc(tagger)}</span>
      </div>
    </div>
  </div>`;
}

function releaseRepo(repo, index, now) {
  const separated = index > 0
    ? 'padding-top:10px;border-top:1px solid var(--color-border)'
    : 'padding-top:0';
  if (!repo || repo.error) {
    const label = fitText((repo && (repo.name || repo.input)) || '仓库', 24);
    return `<section style="display:flex;flex-direction:column;gap:4px;min-width:0;${separated}">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:650;color:var(--color-foreground)" title="${esc((repo && repo.input) || label)}">${esc(label)}</span>
        <span style="flex:none;padding:1px 7px;border-radius:999px;font-size:9.5px;background-color:var(--color-destructive-surface);color:var(--color-destructive-surface-foreground)">不可用</span>
      </div>
      <div style="font-size:10.5px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word">${esc(cleanText(repo && repo.error) || '不是 Git 仓库')}</div>
    </section>`;
  }
  const releases = Array.isArray(repo.releases) ? repo.releases : [];
  const total = Math.max(countOf(repo.releaseCount), releases.length);
  const shown = releases.slice(0, MAX_RELEASE_ITEMS);
  const remaining = Math.max(0, total - shown.length);
  const countLabel = total > 0 ? `${total} 个 Release` : '暂无 Release';
  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const body = shown.length
    ? `<div style="display:flex;flex-direction:column;gap:7px;margin-left:4px;margin-top:7px;padding-left:11px;border-left:1px solid var(--color-border);min-width:0">${shown.map((release, i) => releaseCard(release, i, now)).join('')}${remaining ? `<div style="font-size:9.5px;color:var(--color-foreground-subtlest);padding-left:2px">另有 ${remaining} 个版本</div>` : ''}</div>`
    : `<div style="font-size:10.5px;line-height:1.5;color:var(--color-foreground-subtlest);margin-left:4px;margin-top:7px;padding-left:11px;border-left:1px solid var(--color-border)">还没有 Release 标签 · 在本地打 tag 后会显示在这里</div>`;
  return `<section style="display:flex;flex-direction:column;gap:0;min-width:0;${separated}">
    <div style="display:flex;align-items:center;gap:7px;min-width:0">
      <span style="font-size:9px;color:var(--color-foreground-subtlest);flex:none;line-height:1">▾</span>
      <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:12.5px;font-weight:650;color:var(--color-foreground)" title="${esc(repoTitle)}">${esc(fitText(repo.name || repoTitle || '仓库', 24))}</span>
      <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(countLabel)}</span>
    </div>
    ${body}
  </section>`;
}

function renderResult(data, mode, now) {
  if (data && data.error) return errorHtml(mode, data.error);
  const repos = (Array.isArray(data && data.repos) ? data.repos : []).slice(0, MAX_SHOWN_REPOS);
  if (!repos.length) return errorHtml(mode, '没有得到任何仓库信息，请检查插件设置里的路径。');
  const renderRepo = mode === 'list' ? listRepo : mode === 'release' ? releaseRepo : treeRepo;
  const sections = repos.map((repo, index) => renderRepo(repo, index, now)).join('');
  const notes = [];
  if (repos.length > 1) notes.push(`共 ${repos.length} 个仓库`);
  const truncated = countOf(data && data.truncated);
  if (truncated) notes.push(`另有 ${truncated} 个未显示`);
  const note = notes.length
    ? `<div style="font-size:9.5px;color:var(--color-foreground-subtlest);padding-top:2px">${esc(notes.join(' · '))}</div>`
    : '';
  return `<div style="display:flex;flex-direction:column;gap:10px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;gap:10px;width:100%;min-width:0">${sections}</div>
    ${note}
  </div>`;
}

async function resolveMode(ctx, action) {
  let mode = 'tree';
  if (ctx.storage && typeof ctx.storage.get === 'function') {
    try {
      const saved = await ctx.storage.get('viewMode', 'tree');
      if (saved === 'tree' || saved === 'list' || saved === 'release') mode = saved;
    } catch (_) { /* 旧宿主或未授权时回退到默认树形 */ }
  }
  if (action === 'view-tree' || action === 'view-list' || action === 'view-release') {
    mode = action === 'view-list' ? 'list' : action === 'view-release' ? 'release' : 'tree';
    if (ctx.storage && typeof ctx.storage.set === 'function') {
      try { await ctx.storage.set('viewMode', mode); } catch (_) { /* 忽略存储失败，本次仍切换 */ }
    }
  }
  return mode;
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
    const action = String(options.__action || '');
    const mode = await resolveMode(ctx || {}, action);
    const paths = parsePaths(options.repos);
    const limit = clampInt(options.limit, 1, 12, 5);
    const scanChildren = !(options.scanChildren === false || options.scanChildren === 'false' || options.scanChildren === 0 || options.scanChildren === '0');
    const latency = () => Math.max(0, Math.round(((typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now()) - started));

    if (!paths.length) {
      return {
        view: 'html',
        html: emptyHtml(mode),
        actions: [],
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
        html: errorHtml(mode, message),
        actions: [],
        latencyMs: latency(),
        updatedAt,
        pluginRuntime: 'Python',
      };
    }

    return {
      view: 'html',
      html: renderResult(data, mode, now),
      actions: [],
      latencyMs: latency(),
      updatedAt,
      pluginRuntime: 'Python',
      hint: data && data.gitVersion ? `git ${data.gitVersion}` : '',
    };
  },
};