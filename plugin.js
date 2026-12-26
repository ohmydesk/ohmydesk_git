/*
 * Git 管理（v0.5.0）：桌面卡片内查看本地与 GitHub 云端 Git 仓库的分支、状态、最近提交与发布版本。
 *
 * 支持三种可切换视图：
 *   - 树形（默认）：仓库 → 分支 → 提交的层级树，当前分支展开提交时间线；
 *   - 列表：紧凑的仓库状态 + 最近提交列表；
 *   - Release：展示发布版本（本地读取 Git 标签，云端读取 GitHub Releases）。
 * 视图模式保存在插件 storage，点击卡片内「树形 / 列表 / Release」即可切换。
 *
 * 本地仓库通过 ctx.sidecar.call 读取只读 git 信息；云端仓库通过宿主 http API
 * 请求 api.github.com（manifest.cors 仅放行该域名），结果缓存 5 分钟。
 */

/* @ohmydesk-manifest */
export const manifest = {
  schema: 1,
  id: 'git-manager',
  name: 'Git 管理',
  version: '0.5.0',
  author: 'Ohmydesk',
  description: '在桌面以可切换的树形/列表/Release 视图查看本地与 GitHub 云端 Git 仓库的分支、改动、提交与发布版本。',
  tags: ['开发与工具', 'Git'],
  entry: './plugin.js',
  cors: ['https://api.github.com'],
  apis: ['storage', 'http'],
  nativeHost: [],
  sidecar: { entry: 'sidecar/main.py', timeoutMs: 15000 },
  settings: [
    {
      key: 'localRepos',
      label: '本地仓库目录',
      type: 'list',
      default: [],
      columns: [
        { key: 'path', label: '本地路径', placeholder: 'C:\\Ohmydesk\\main' },
        { key: 'name', label: '显示名（可选）', placeholder: 'Ohmydesk' },
      ],
      hint: '每行一个本机 Git 仓库或工作区目录；目录本身不是仓库时会自动扫描下一级子目录（最多 8 个）',
    },
    {
      key: 'cloudRepos',
      label: '云端仓库（GitHub）',
      type: 'list',
      default: [],
      columns: [
        { key: 'repo', label: '云端仓库', placeholder: 'owner/repo 或 GitHub 链接' },
        { key: 'name', label: '显示名（可选）', placeholder: 'Ohmydesk Git 插件' },
      ],
      hint: '每行一个 GitHub 仓库；公开仓库可直接读取，私有仓库或 API 限流时可在下方填写 Token',
    },
    {
      key: 'githubToken',
      label: 'GitHub Token（可选）',
      type: 'text',
      secret: true,
      default: '',
      hint: '只保存在本机插件设置，用于访问私有云端仓库或提高 GitHub API 限额；不填写时只请求公开数据',
    },
    {
      key: 'scanChildren',
      label: '扫描下一级本地仓库',
      type: 'switch',
      default: true,
      hint: '本地路径本身不是 Git 仓库时，自动扫描它的下一级子文件夹（最多 8 个仓库）',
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
      hint: '本地仓库每次刷新都读取 git；云端仓库会缓存 5 分钟，点击刷新可强制重读',
    },
  ],
  risk: 'high',
};

const MAX_PATHS = 20;
const MAX_CLOUD_REPOS = 10;
const MAX_SHOWN_REPOS = 8;
const MAX_TREE_BRANCHES = 3;
const MAX_RELEASE_ITEMS = 3;
const CLOUD_CACHE_TTL = 5 * 60 * 1000;
const GITHUB_API = 'https://api.github.com';
const HASH_STYLE = 'flex:none;padding:1px 5px;border-radius:5px;background-color:var(--color-surface);border:1px solid var(--color-border);color:var(--color-foreground-subtlest);font-size:9px;line-height:1.4;letter-spacing:0.02em';
const PANEL_STYLE = 'display:flex;flex-direction:column;gap:0;min-width:0;padding:11px 12px;border-radius:13px;background:linear-gradient(155deg, color-mix(in srgb, var(--color-foreground) 4%, transparent), transparent 46%);background-color:color-mix(in srgb, var(--color-surface) 60%, transparent);border:1px solid var(--color-border)';
const TILE_LOCAL_STYLE = 'width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;flex:none;background-color:color-mix(in srgb, var(--color-foreground) 8%, transparent);border:1px solid var(--color-border);color:var(--color-foreground-subtle);font-size:11px;font-weight:700;line-height:1';
const TILE_CLOUD_STYLE = 'width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;flex:none;background-color:color-mix(in srgb, var(--color-link) 13%, transparent);border:1px solid color-mix(in srgb, var(--color-link) 24%, transparent);color:var(--color-link);font-size:8.5px;font-weight:700;letter-spacing:0.02em;line-height:1';

function monogramFor(name) {
  const chars = Array.from(cleanText(name) || 'G');
  return (chars[0] || 'G').toUpperCase();
}

function repoMark(repo, name) {
  if (repo && repo.cloud) return `<span style="${TILE_CLOUD_STYLE}">GH</span>`;
  return `<span style="${TILE_LOCAL_STYLE}">${esc(monogramFor(name))}</span>`;
}

function repoSubtitle(repo) {
  if (!repo) return '';
  if (repo.cloud) {
    const full = cleanText(repo.fullName || '');
    return full ? `github.com/${full}` : (cleanText(repo.root) || 'GitHub');
  }
  return cleanText(repo.root || repo.input || '') || '本地仓库';
}

function starBadge(repo) {
  const stars = countOf(repo && repo.stars);
  if (!repo || !repo.cloud || !stars) return '';
  return `<span style="display:inline-flex;align-items:center;gap:3px;flex:none;padding:2px 7px;border-radius:999px;background-color:var(--color-surface);border:1px solid var(--color-border);color:var(--color-foreground-subtle);font-size:9px;font-weight:600;line-height:1.4;white-space:nowrap" title="GitHub Stars">★ ${stars}</span>`;
}

function repoHeaderHtml(repo, name, subtitle, rightHtml) {
  const rawName = cleanText(name) || '仓库';
  const nameTitle = cleanText(repo && repo.description) || rawName;
  const sub = cleanText(subtitle) || repoSubtitle(repo);
  return `<div style="display:flex;align-items:center;gap:9px;min-width:0">
    ${repoMark(repo, rawName)}
    <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px">
      <span style="font-size:12.5px;font-weight:650;line-height:1.35;color:var(--color-foreground);overflow:hidden;white-space:nowrap" title="${esc(nameTitle)}">${esc(fitText(rawName, 26))}</span>
      <span style="font-size:9.5px;line-height:1.35;color:var(--color-foreground-subtlest);overflow:hidden;white-space:nowrap" title="${esc(sub)}">${esc(fitText(sub, 44))}</span>
    </div>
    <div style="display:inline-flex;align-items:center;gap:5px;flex:none">${rightHtml || ''}</div>
  </div>`;
}

function errorRepoSection(repo) {
  const rawLabel = cleanText((repo && (repo.name || repo.input)) || '仓库');
  const label = fitText(rawLabel, 26);
  const sub = cleanText(repo && (repo.input || '')) || (repo && repo.cloud ? 'GitHub' : '本地路径');
  return `<section style="${PANEL_STYLE};gap:6px">
    <div style="display:flex;align-items:center;gap:9px;min-width:0">
      ${repoMark(repo, rawLabel)}
      <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px">
        <span style="font-size:12.5px;font-weight:650;line-height:1.35;color:var(--color-foreground);overflow:hidden;white-space:nowrap" title="${esc(rawLabel)}">${esc(label)}</span>
        <span style="font-size:9.5px;line-height:1.35;color:var(--color-foreground-subtlest);overflow:hidden;white-space:nowrap" title="${esc(sub)}">${esc(fitText(sub, 44))}</span>
      </div>
      <span style="flex:none;padding:2px 8px;border-radius:999px;font-size:9.5px;font-weight:600;line-height:1.4;background-color:var(--color-destructive-surface);color:var(--color-destructive-surface-foreground);border:1px solid color-mix(in srgb, var(--color-destructive) 24%, transparent)">不可用</span>
    </div>
    <div style="font-size:10.5px;line-height:1.5;color:var(--color-warning-surface-foreground);overflow-wrap:break-word;padding-left:35px">${esc(cleanText(repo && repo.error) || '不是 Git 仓库')}</div>
  </section>`;
}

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

function normalizeLocalPath(raw) {
  let text = cleanText(raw);
  if (!text || text.startsWith('#')) return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function parseLocalEntries(rawList, legacyRaw) {
  const entries = [];
  const seen = new Set();
  const pushEntry = (rawPath, rawName) => {
    const path = normalizeLocalPath(rawPath);
    if (!path || seen.has(path)) return;
    seen.add(path);
    entries.push({ path, name: cleanText(rawName) });
  };
  if (Array.isArray(rawList)) {
    for (const row of rawList) {
      if (typeof row === 'string') pushEntry(row, '');
      else if (row && typeof row === 'object') pushEntry(row.path || row.dir || row.directory || '', row.name || row.label || '');
      if (entries.length >= MAX_PATHS) break;
    }
  }
  // 兼容 v0.3 及更早版本的 repos 多行文本设置。
  if (!entries.length && legacyRaw != null) {
    const lines = Array.isArray(legacyRaw) ? legacyRaw : String(legacyRaw).split(/\r?\n/);
    for (const item of lines) {
      pushEntry(item, '');
      if (entries.length >= MAX_PATHS) break;
    }
  }
  return entries;
}

function parseGitHubRepo(raw) {
  const text = cleanText(raw);
  if (!text) return null;
  let owner = '';
  let repo = '';
  const urlMatch = text.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
  if (urlMatch) {
    owner = urlMatch[1];
    repo = urlMatch[2].replace(/\.git$/i, '');
  } else {
    const short = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
    if (!short) return null;
    owner = short[1];
    repo = short[2].replace(/\.git$/i, '');
  }
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo, full: `${owner}/${repo}` };
}

function parseCloudEntries(rawList) {
  const rows = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const rawRepo = typeof row === 'string' ? row : (row && (row.repo || row.url || row.repository || row.path) || '');
    const repo = cleanText(rawRepo);
    if (!repo || repo.startsWith('#')) continue;
    const key = repo.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      repo,
      name: cleanText(row && typeof row === 'object' ? row.name : ''),
      parsed: parseGitHubRepo(repo),
    });
    if (out.length >= MAX_CLOUD_REPOS) break;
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
    return `<span style="display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 8px;border-radius:999px;background-color:var(--color-success-surface);color:var(--color-success-surface-foreground);border:1px solid color-mix(in srgb, var(--color-success) 22%, transparent);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap"><span style="width:5px;height:5px;border-radius:50%;background-color:var(--color-success);flex:none"></span>干净</span>`;
  }
  const bg = info.conflicted ? 'var(--color-destructive-surface)' : 'var(--color-warning-surface)';
  const fg = info.conflicted ? 'var(--color-destructive-surface-foreground)' : 'var(--color-warning-surface-foreground)';
  const dot = info.conflicted ? 'var(--color-destructive)' : 'var(--color-warning)';
  return `<span style="display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 8px;border-radius:999px;background-color:${bg};color:${fg};border:1px solid color-mix(in srgb, ${dot} 24%, transparent);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap"><span style="width:5px;height:5px;border-radius:50%;background-color:${dot};flex:none"></span>${info.total} 处改动</span>`;
}

function repoHeaderBadge(repo, info) {
  if (repo && repo.cloud) {
    const label = repo.private ? 'GitHub · 私有' : 'GitHub 云端';
    return `<span style="display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 8px;border-radius:999px;background-color:color-mix(in srgb, var(--color-link) 12%, transparent);color:var(--color-link);border:1px solid color-mix(in srgb, var(--color-link) 24%, transparent);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap" title="来自 GitHub API 的云端仓库"><span style="width:5px;height:5px;border-radius:50%;background-color:var(--color-link);flex:none"></span>${label}</span>`;
  }
  return statusPill(info);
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
  const dot = tone === 'danger'
    ? 'var(--color-destructive)'
    : tone === 'info'
      ? 'var(--color-link)'
      : 'var(--color-warning)';
  return `<span style="display:inline-flex;flex:none;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:9px;line-height:1.4;font-weight:500;white-space:nowrap;background-color:${bg};color:${fg}"><span style="width:4px;height:4px;border-radius:50%;background-color:${dot};flex:none"></span>${esc(label)} <b style="font-weight:650">${count}</b></span>`;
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
    out.push(`<span style="flex:none;padding:2px 7px;border-radius:999px;background-color:var(--color-success-surface);color:var(--color-success-surface-foreground);font-size:9px;font-weight:600;line-height:1.4;white-space:nowrap" title="领先 ${esc(upstream || '上游')} ${ahead} 个提交">领先 ${ahead}</span>`);
  }
  if (behind) {
    out.push(`<span style="flex:none;padding:2px 7px;border-radius:999px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);font-size:9px;font-weight:600;line-height:1.4;white-space:nowrap" title="落后 ${esc(upstream || '上游')} ${behind} 个提交">落后 ${behind}</span>`);
  }
  if (upstream && !ahead && !behind) {
    out.push(`<span style="flex:none;padding:2px 7px;border-radius:999px;background-color:var(--color-surface);border:1px solid var(--color-border);font-size:9px;font-weight:500;line-height:1.4;color:var(--color-foreground-subtlest);white-space:nowrap" title="与上游 ${esc(upstream)} 同步">已同步</span>`);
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
  const tab = (action, label, active) => `<span role="button" data-plugin-action="${action}" style="display:inline-flex;align-items:center;justify-content:center;padding:4px 12px;border-radius:8px;font-size:10.5px;line-height:1.4;font-weight:${active ? 650 : 500};letter-spacing:0.01em;white-space:nowrap;background-color:${active ? 'var(--color-foreground)' : 'transparent'};color:${active ? 'var(--color-background)' : 'var(--color-foreground-subtle)'};box-shadow:${active ? '0 1px 3px rgba(0, 0, 0, 0.22)' : 'none'}">${label}</span>`;
  return `<div data-plugin-view="${mode}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0">
    <div style="display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:11px;background-color:var(--color-surface);border:1px solid var(--color-border);flex:none">
      ${tab('view-tree', '树形', mode === 'tree')}
      ${tab('view-list', '列表', mode === 'list')}
      ${tab('view-release', 'Release', mode === 'release')}
    </div>
    <span role="button" data-plugin-action="refresh" title="刷新 Git 状态" style="display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:9px;font-size:10.5px;line-height:1.4;font-weight:500;color:var(--color-foreground-subtle);background-color:var(--color-surface);border:1px solid var(--color-border);box-shadow:0 1px 2px rgba(0, 0, 0, 0.08);white-space:nowrap;flex:none"><span style="font-size:11.5px;line-height:1;flex:none">↻</span>刷新</span>
  </div>`;
}

function emptyHtml(mode) {
  return `<div style="display:flex;flex-direction:column;gap:11px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;min-height:138px;padding:16px 12px;text-align:center;width:100%;border-radius:13px;border:1px dashed var(--color-border-hover);background-color:var(--color-surface)">
      <div style="width:32px;height:32px;border-radius:10px;display:flex;align-items:center;justify-content:center;flex:none;background-color:var(--color-card);border:1px solid var(--color-border);box-shadow:0 2px 6px rgba(0, 0, 0, 0.08);font-size:15px;line-height:1;color:var(--color-foreground-subtle)">⎇</div>
      <div style="display:flex;flex-direction:column;gap:3px">
        <div style="font-size:12px;font-weight:650;color:var(--color-foreground)">还没有配置 Git 仓库</div>
        <div style="font-size:10.5px;line-height:1.55;color:var(--color-foreground-subtle)">打开卡片设置，添加「本地仓库目录」或「云端仓库」</div>
      </div>
      <div style="display:flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap;margin-top:2px">
        <code style="${HASH_STYLE}">C:\\Ohmydesk\\main</code>
        <span style="font-size:9px;color:var(--color-foreground-subtlest)">或</span>
        <code style="${HASH_STYLE}">ohmydesk/ohmydesk_git</code>
      </div>
    </div>
  </div>`;
}

function errorHtml(mode, message) {
  return `<div style="display:flex;flex-direction:column;gap:11px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;gap:6px;padding:11px 12px;border-radius:13px;background-color:var(--color-warning-surface);border:1px solid color-mix(in srgb, var(--color-warning) 24%, transparent);width:100%">
      <div style="display:flex;align-items:center;gap:7px">
        <span style="width:20px;height:20px;border-radius:50%;background-color:var(--color-warning);color:var(--color-background);display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;line-height:1;flex:none">!</span>
        <span style="font-size:11.5px;font-weight:650;color:var(--color-warning-surface-foreground)">Git 状态读取失败</span>
      </div>
      <div style="font-size:10.5px;line-height:1.55;color:var(--color-warning-surface-foreground);overflow-wrap:break-word;padding-left:27px">${esc(message)}</div>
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
  const lineColor = 'var(--color-border)';
  return `<div style="display:flex;gap:0;min-width:0" title="${esc(commitTitle(commit, now))}">
    <div style="width:16px;flex:none;display:flex;flex-direction:column;align-items:center">
      <div style="width:2px;height:${latest ? '4px' : '0'};background-color:${lineColor};flex:none"></div>
      ${latest
        ? `<div style="width:9px;height:9px;border-radius:50%;flex:none;background-color:var(--color-foreground);box-shadow:0 0 0 3px color-mix(in srgb, var(--color-foreground) 10%, transparent)"></div>`
        : `<div style="width:7px;height:7px;border-radius:50%;flex:none;background-color:transparent;border:1.5px solid var(--color-border-hover)"></div>`}
      <div style="width:2px;flex:1;min-height:${last ? '0' : '10px'};background-color:${last ? 'transparent' : lineColor}"></div>
    </div>
    <div style="flex:1;min-width:0;padding:0 0 ${last ? '1px' : '9px'} 7px;display:flex;flex-direction:column;gap:2px">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:11.5px;line-height:1.45;font-weight:${latest ? 600 : 500};color:${latest ? 'var(--color-foreground)' : 'var(--color-foreground-subtle)'}">${esc(subject)}</span>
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
    return `<div style="display:flex;align-items:center;gap:6px;margin-top:9px;padding-left:2px;font-size:10.5px;color:var(--color-foreground-subtlest)">${repo.empty ? '还没有提交' : '暂无提交记录'}</div>`;
  }
  return `<div style="display:flex;flex-direction:column;min-width:0;margin-top:9px">${commits.map((commit, index) => treeCommitRow(commit, index, commits.length, now)).join('')}</div>`;
}

function treeOtherBranch(branch, now) {
  const name = cleanText(branch.name);
  if (!name) return '';
  const time = relativeTime(branch.date, now);
  const subjectRaw = cleanText(branch.subject);
  const subject = subjectRaw ? fitText(subjectRaw, 34) : '最新提交';
  const hash = branch.headShort ? `<code style="${HASH_STYLE}">${esc(shortText(branch.headShort, 9))}</code>` : '';
  return `<div style="display:flex;align-items:center;gap:7px;min-width:0;padding:6px 8px;border-radius:9px;background-color:color-mix(in srgb, var(--color-foreground) 2.5%, transparent);border:1px solid color-mix(in srgb, var(--color-border) 55%, transparent)">
    <span style="width:7px;height:7px;border-radius:50%;border:1.5px solid var(--color-border-hover);background-color:transparent;flex:none"></span>
    <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="font-size:11px;font-weight:600;line-height:1.4;color:var(--color-foreground-subtle);overflow:hidden;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 24))}</span>
        <span style="flex:1;min-width:0"></span>
        <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:10px;color:var(--color-foreground-subtlest)">${esc(subject)}</span>
        ${hash}
      </div>
    </div>
  </div>`;
}

function treeRepo(repo, index, now) {
  if (!repo || repo.error) return errorRepoSection(repo);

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
    : `${repo.cloud ? '默认分支' : '当前分支'} ${currentName || 'HEAD'}${repo.upstream ? ` → ${repo.upstream}` : ''}`;
  const currentBadge = repo.cloud ? '默认分支' : '当前分支';
  const warning = cleanText(repo.warning)
    ? `<div style="font-size:9.5px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word;margin-top:8px;padding:6px 8px;border-radius:8px;background-color:var(--color-warning-surface)">${esc(repo.warning)}</div>`
    : '';
  const otherHtml = otherBranches.length
    ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:9px;padding-top:8px;border-top:1px solid var(--color-border);min-width:0">
        ${otherBranches.map((branch) => treeOtherBranch(branch, now)).join('')}
        ${remainingBranches ? `<div style="font-size:9.5px;color:var(--color-foreground-subtlest);padding-left:2px">另有 ${remainingBranches} 个分支</div>` : ''}
      </div>`
    : '';

  return `<section style="${PANEL_STYLE}">
    ${repoHeaderHtml(repo, repo.name || repoTitle || '仓库', repoSubtitle(repo), `${starBadge(repo)}${repoHeaderBadge(repo, info)}`)}
    <div style="display:flex;align-items:center;gap:7px;min-width:0;margin-top:10px;padding:7px 9px;border-radius:10px;background-color:var(--color-surface);border:1px solid var(--color-border)">
      <span style="width:18px;height:18px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;flex:none;background-color:color-mix(in srgb, var(--color-foreground) 8%, transparent);color:var(--color-foreground-subtle);font-size:10px;line-height:1">⎇</span>
      <span style="font-size:11.5px;font-weight:650;line-height:1.4;color:var(--color-foreground);overflow:hidden;white-space:nowrap;min-width:0" title="${esc(currentTitle)}">${esc(currentLabel)}</span>
      <span style="flex:none;padding:1px 6px;border-radius:5px;background-color:color-mix(in srgb, var(--color-foreground) 9%, transparent);color:var(--color-foreground-subtle);font-size:8.5px;font-weight:600;line-height:1.45;white-space:nowrap">${currentBadge}</span>
      <span style="flex:1;min-width:0"></span>
      <span style="display:inline-flex;align-items:center;gap:5px;flex:none">${aheadBehindHtml(repo)}</span>
    </div>
    ${chips ? `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:7px;min-width:0">${chips}</div>` : ''}
    ${treeCommitList(repo, now)}
    ${otherHtml}
    ${warning}
  </section>`;
}

function listCommitRow(commit, index, now) {
  const latest = index === 0;
  const subject = fitText(cleanText(commit.subject) || '(无提交说明)', 40);
  const time = relativeTime(commit.date, now);
  const hash = shortText(commit.shortHash || commit.hash || '???????', 9);
  return `<div style="display:flex;align-items:center;gap:7px;min-width:0;padding:2px 0;line-height:1.55" title="${esc(commitTitle(commit, now))}">
    <span style="width:5px;height:5px;border-radius:50%;flex:none;background-color:${latest ? 'var(--color-foreground)' : 'var(--color-border-hover)'}"></span>
    <code style="${HASH_STYLE}">${esc(hash)}</code>
    <span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;font-size:11px;color:${latest ? 'var(--color-foreground)' : 'var(--color-foreground-subtle)'};font-weight:${latest ? 550 : 400}">${esc(subject)}</span>
    <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap">${esc(time)}</span>
  </div>`;
}

function listRepo(repo, index, now) {
  if (!repo || repo.error) return errorRepoSection(repo);

  const info = statusInfo(repo);
  const chips = statusChips(info).join('');
  const ab = aheadBehindHtml(repo);
  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const branchText = repo.detached
    ? `游离 ${fitText(repo.headShort || repo.branch || 'HEAD', 7)}`
    : fitText(repo.branch || 'HEAD', 22);
  const branchTitle = repo.detached
    ? `游离 HEAD @ ${repo.headShort || ''}`
    : `${repo.cloud ? '默认分支' : '当前分支'} ${repo.branch || 'HEAD'}${repo.upstream ? ` → ${repo.upstream}` : ''}`;
  const branchKind = repo.cloud ? '默认' : '分支';
  const commits = Array.isArray(repo.commits) ? repo.commits : [];
  const commitsHtml = commits.length
    ? commits.map((commit, i) => listCommitRow(commit, i, now)).join('')
    : `<div style="padding:4px 0;font-size:10.5px;color:var(--color-foreground-subtlest)">${repo.empty ? '仓库还没有提交' : '没有读到提交记录'}</div>`;
  const warning = cleanText(repo.warning)
    ? `<div style="font-size:9.5px;line-height:1.45;color:var(--color-warning-surface-foreground);overflow-wrap:break-word;margin-top:8px;padding:6px 8px;border-radius:8px;background-color:var(--color-warning-surface)">${esc(repo.warning)}</div>`
    : '';

  return `<section style="${PANEL_STYLE}">
    ${repoHeaderHtml(repo, repo.name || repoTitle || '仓库', repoSubtitle(repo), `${starBadge(repo)}${repoHeaderBadge(repo, info)}`)}
    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;margin-top:10px">
      <span style="display:inline-flex;align-items:center;gap:5px;flex:none;max-width:100%;padding:3px 8px;border-radius:8px;background-color:var(--color-surface);border:1px solid var(--color-border);font-size:10px;line-height:1.4;color:var(--color-foreground);white-space:nowrap;overflow:hidden" title="${esc(branchTitle)}">
        <span style="font-size:8.5px;color:var(--color-foreground-subtlest);flex:none;letter-spacing:0.02em">${branchKind}</span>
        <span style="overflow:hidden;white-space:nowrap;font-weight:650">${esc(branchText)}</span>
      </span>
      ${ab}
      ${chips}
    </div>
    <div style="display:flex;flex-direction:column;gap:0;min-width:0;margin-top:9px;padding:7px 9px;border-radius:10px;background-color:var(--color-surface);border:1px solid var(--color-border)">${commitsHtml}</div>
    ${warning}
  </section>`;
}

function isPrereleaseTag(name) {
  return /(?:^|[-._])(?:alpha|beta|rc|pre|preview|dev|nightly|canary)(?:[.\-_]|\d|$)/i.test(cleanText(name));
}

function releaseCard(release, index, now) {
  const name = cleanText(release && release.name) || '未命名标签';
  const subject = fitText(cleanText(release && release.subject) || '暂无发布说明', 64);
  const pre = Boolean(release && release.prerelease) || isPrereleaseTag(name);
  const date = relativeTime(release && release.date, now);
  const target = shortText(cleanText(release && (release.targetShort || release.tagShort)), 9);
  const tagger = fitText(cleanText(release && release.tagger) || 'Release', 18);
  const latest = index === 0;
  const accent = latest
    ? (pre ? 'var(--color-warning)' : 'var(--color-success)')
    : 'var(--color-border-hover)';
  const cardStyle = latest
    ? `background:linear-gradient(135deg, ${pre ? 'color-mix(in srgb, var(--color-warning) 9%, transparent)' : 'color-mix(in srgb, var(--color-success) 9%, transparent)'}, transparent 58%);background-color:var(--color-surface);border:1px solid ${pre ? 'color-mix(in srgb, var(--color-warning) 28%, var(--color-border))' : 'color-mix(in srgb, var(--color-success) 28%, var(--color-border))'}`
    : 'background-color:var(--color-surface);border:1px solid var(--color-border)';
  return `<div style="display:flex;gap:9px;min-width:0;padding:10px 11px 10px 9px;border-radius:11px;${cardStyle}">
    <span style="width:3px;border-radius:999px;background-color:${accent};flex:none;align-self:stretch"></span>
    <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:5px">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <span style="font-size:12.5px;font-weight:700;line-height:1.35;color:var(--color-foreground);overflow:hidden;white-space:nowrap" title="${esc(name)}">${esc(fitText(name, 22))}</span>
        ${latest ? `<span style="flex:none;padding:1px 6px;border-radius:5px;background-color:var(--color-foreground);color:var(--color-background);font-size:8.5px;font-weight:650;line-height:1.45;white-space:nowrap">最新</span>` : ''}
        ${pre ? `<span style="flex:none;padding:1px 6px;border-radius:5px;background-color:var(--color-warning-surface);color:var(--color-warning-surface-foreground);border:1px solid color-mix(in srgb, var(--color-warning) 24%, transparent);font-size:8.5px;font-weight:600;line-height:1.45;white-space:nowrap">预发布</span>` : ''}
        <span style="flex:1;min-width:0"></span>
        <span style="flex:none;font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap" title="${esc(release && release.date ? release.date : '')}">${esc(date)}</span>
      </div>
      <div style="font-size:10.5px;line-height:1.55;color:var(--color-foreground-subtle);overflow-wrap:break-word">${esc(subject)}</div>
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        ${target ? `<code style="${HASH_STYLE}">${esc(target)}</code>` : ''}
        <span style="font-size:9.5px;color:var(--color-foreground-subtlest);white-space:nowrap;overflow:hidden">${esc(tagger)}</span>
      </div>
    </div>
  </div>`;
}

function releaseRepo(repo, index, now) {
  if (!repo || repo.error) return errorRepoSection(repo);
  const releases = Array.isArray(repo.releases) ? repo.releases : [];
  const total = Math.max(countOf(repo.releaseCount), releases.length);
  const shown = releases.slice(0, MAX_RELEASE_ITEMS);
  const remaining = Math.max(0, total - shown.length);
  const countLabel = total > 0 ? `${total} 个 Release` : '暂无 Release';
  const repoTitle = cleanText(repo.root || repo.name || repo.input || '');
  const emptyText = repo.cloud
    ? '还没有 GitHub Release · 在 GitHub 创建 Release 后会显示在这里'
    : '还没有 Release 标签 · 在本地打 tag 后会显示在这里';
  const body = shown.length
    ? `<div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;min-width:0">${shown.map((release, i) => releaseCard(release, i, now)).join('')}${remaining ? `<div style="font-size:9.5px;color:var(--color-foreground-subtlest);padding-left:2px">另有 ${remaining} 个版本</div>` : ''}</div>`
    : `<div style="font-size:10.5px;line-height:1.55;color:var(--color-foreground-subtlest);margin-top:10px;padding:10px;border-radius:10px;background-color:var(--color-surface);border:1px dashed var(--color-border-hover)">${esc(emptyText)}</div>`;
  const countText = `${repo.cloud ? 'GitHub · ' : ''}${countLabel}`;
  const countStyle = repo.cloud
    ? 'flex:none;padding:2px 8px;border-radius:999px;background-color:color-mix(in srgb, var(--color-link) 12%, transparent);color:var(--color-link);border:1px solid color-mix(in srgb, var(--color-link) 24%, transparent);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap'
    : 'flex:none;padding:2px 8px;border-radius:999px;background-color:var(--color-surface);color:var(--color-foreground-subtle);border:1px solid var(--color-border);font-size:9.5px;font-weight:600;line-height:1.4;white-space:nowrap';
  return `<section style="${PANEL_STYLE}">
    ${repoHeaderHtml(repo, repo.name || repoTitle || '仓库', repoSubtitle(repo), `<span style="${countStyle}">${esc(countText)}</span>`)}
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
  const localCount = repos.filter((repo) => repo && !repo.cloud && !repo.error).length;
  const cloudCount = repos.filter((repo) => repo && repo.cloud && !repo.error).length;
  if (repos.length > 1) {
    notes.push(`共 ${repos.length} 个仓库`);
    if (localCount && cloudCount) notes.push(`本地 ${localCount} · GitHub ${cloudCount}`);
  }
  const truncated = countOf(data && data.truncated);
  if (truncated) notes.push(`另有 ${truncated} 个未显示`);
  const note = notes.length
    ? `<div style="display:flex;align-items:center;justify-content:center;gap:5px;font-size:9.5px;color:var(--color-foreground-subtlest);padding-top:1px"><span style="width:4px;height:4px;border-radius:50%;background-color:var(--color-border-hover);flex:none"></span>${esc(notes.join(' · '))}</div>`
    : '';
  return `<div style="display:flex;flex-direction:column;gap:11px;width:100%;min-width:0">
    ${renderToolbar(mode)}
    <div style="display:flex;flex-direction:column;gap:9px;width:100%;min-width:0">${sections}</div>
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

function firstLineText(value) {
  const lines = String(value == null ? '' : value).split(/\r?\n/);
  for (const line of lines) {
    const cleaned = cleanText(String(line).replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, ''));
    if (cleaned) return cleaned;
  }
  return '';
}

function githubErrorMessage(err, full) {
  const raw = err && err.message ? err.message : String(err || '');
  if (raw.includes('HTTP 404')) return `云端仓库 ${full} 不存在或无权限访问`;
  if (raw.includes('HTTP 401')) return 'GitHub Token 无效或已过期';
  if (raw.includes('HTTP 403')) return 'GitHub API 限流或拒绝访问，可在设置中填写 Token';
  if (/超时|timeout|abort/i.test(raw)) return 'GitHub API 请求超时，请检查网络或代理';
  if (raw.includes('网络或 CORS 拒绝')) return '无法访问 GitHub API，请检查网络或本机代理';
  if (raw.includes('CORS 拒绝')) return 'manifest.cors 未放行 api.github.com';
  return raw ? `GitHub API 请求失败：${raw}` : 'GitHub API 请求失败';
}

async function githubGet(ctx, token, endpoint) {
  if (!ctx || typeof ctx.fetchJson !== 'function') {
    throw new Error('当前宿主没有启用 HTTP API，无法读取云端仓库');
  }
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return ctx.fetchJson(`${GITHUB_API}${endpoint}`, { headers, timeout: 6000 });
}

async function safeCloudGet(ctx, token, endpoint) {
  try {
    return { data: await githubGet(ctx, token, endpoint), error: '' };
  } catch (err) {
    return { data: null, error: err && err.message ? err.message : String(err || '未知错误') };
  }
}

async function fetchCloudRepo(ctx, token, entry, limit, force, now) {
  const fail = (message) => ({
    input: entry.repo,
    name: entry.name || entry.repo || '云端仓库',
    cloud: true,
    error: message,
  });
  const parsed = entry.parsed || parseGitHubRepo(entry.repo);
  if (!parsed) return fail('云端仓库格式应为 owner/repo 或 GitHub 链接');
  const full = parsed.full;
  const cacheKey = `cloudRepo:${full.toLowerCase()}:${limit}:${token ? 'auth' : 'public'}`;
  if (!force && ctx.storage && typeof ctx.storage.get === 'function') {
    try {
      const cached = await ctx.storage.get(cacheKey, null);
      if (cached && cached.data && Number.isFinite(cached.cachedAt)
        && now - cached.cachedAt >= 0 && now - cached.cachedAt < CLOUD_CACHE_TTL) {
        const data = { ...cached.data };
        if (entry.name) data.name = entry.name;
        return data;
      }
    } catch (_) { /* 缓存不可用时直接请求 */ }
  }

  const encoded = `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
  let info;
  try {
    info = await githubGet(ctx, token, `/repos/${encoded}`);
  } catch (err) {
    return fail(githubErrorMessage(err, full));
  }
  const defaultBranch = cleanText(info && info.default_branch) || 'main';
  const warnings = [];
  const [branchesRes, commitsRes, releasesRes] = await Promise.all([
    safeCloudGet(ctx, token, `/repos/${encoded}/branches?per_page=10`),
    safeCloudGet(ctx, token, `/repos/${encoded}/commits?sha=${encodeURIComponent(defaultBranch)}&per_page=${limit}`),
    safeCloudGet(ctx, token, `/repos/${encoded}/releases?per_page=10`),
  ]);

  let branchesRaw = [];
  if (branchesRes.error) warnings.push('分支列表读取失败');
  else branchesRaw = Array.isArray(branchesRes.data) ? branchesRes.data : [];
  let commitsRaw = [];
  if (commitsRes.error) {
    if (!/HTTP 409/.test(commitsRes.error)) warnings.push('最近提交读取失败');
  } else {
    commitsRaw = Array.isArray(commitsRes.data) ? commitsRes.data : [];
  }
  let releasesRaw = [];
  if (releasesRes.error) warnings.push('Release 读取失败');
  else releasesRaw = Array.isArray(releasesRes.data) ? releasesRes.data : [];

  const commits = commitsRaw.slice(0, limit).map((item) => {
    const commitObj = (item && item.commit) || {};
    const authorObj = commitObj.author || {};
    const sha = cleanText(item && item.sha);
    const message = String(commitObj.message || '');
    return {
      shortHash: sha.slice(0, 7),
      hash: sha,
      subject: cleanText(message.split(/\r?\n/)[0] || ''),
      author: cleanText(authorObj.name || (item && item.author && item.author.login) || ''),
      date: cleanText(authorObj.date || ''),
      refs: [],
    };
  });
  if (commits[0]) commits[0].refs = [{ type: 'head', name: defaultBranch }];

  const branches = [];
  const seenBranch = new Set();
  for (const branch of branchesRaw) {
    const name = cleanText(branch && branch.name);
    if (!name || seenBranch.has(name)) continue;
    seenBranch.add(name);
    branches.push({
      name,
      current: name === defaultBranch,
      headShort: cleanText(branch && branch.commit && branch.commit.sha).slice(0, 7),
      upstream: null,
      subject: '',
      date: '',
    });
  }
  if (!seenBranch.has(defaultBranch)) {
    branches.unshift({
      name: defaultBranch,
      current: true,
      headShort: commits[0] ? commits[0].shortHash : '',
      upstream: null,
      subject: '',
      date: '',
    });
  }

  const releases = releasesRaw
    .filter((item) => item && !item.draft)
    .map((item) => {
      const tag = cleanText(item.tag_name || item.name || '');
      const bodyLine = firstLineText(item.body || item.name || tag);
      const targetRaw = cleanText(item.target_commitish);
      const targetShort = /^[0-9a-f]{7,40}$/i.test(targetRaw) ? targetRaw.slice(0, 7) : '';
      return {
        name: tag || cleanText(item.name) || '未命名版本',
        type: 'github',
        tagShort: '',
        targetShort,
        date: cleanText(item.published_at || item.created_at || ''),
        subject: bodyLine || '暂无发布说明',
        tagger: cleanText(item.author && item.author.login) || 'GitHub',
        prerelease: Boolean(item.prerelease),
      };
    });

  const result = {
    input: entry.repo,
    name: cleanText(info && info.name) || parsed.repo,
    cloud: true,
    provider: 'github',
    fullName: full,
    htmlUrl: cleanText(info && info.html_url) || `https://github.com/${full}`,
    description: cleanText(info && info.description),
    private: Boolean(info && info.private),
    stars: countOf(info && info.stargazers_count),
    pushedAt: cleanText(info && info.pushed_at),
    root: `github.com/${full}`,
    branch: defaultBranch,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    empty: commits.length === 0,
    status: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    commits,
    branches,
    releases,
    releaseCount: releases.length,
    warning: warnings.join('；'),
  };

  if (ctx.storage && typeof ctx.storage.set === 'function') {
    try { await ctx.storage.set(cacheKey, { cachedAt: now, data: result }); } catch (_) { /* 忽略缓存写入失败 */ }
  }
  return entry.name ? { ...result, name: entry.name } : result;
}

async function loadLocalRepos(ctx, localEntries, limit, scanChildren) {
  const pathToName = new Map(localEntries.map((entry) => [entry.path, entry.name]));
  const paths = localEntries.map((entry) => entry.path);
  const data = await ctx.sidecar.call('git.inspect', { paths, limit, scanChildren });
  const repos = (Array.isArray(data && data.repos) ? data.repos : []).map((repo) => {
    if (!repo || repo.error) return repo;
    const override = pathToName.get(repo.input);
    if (override) return { ...repo, name: override };
    return repo;
  });
  return {
    repos,
    truncated: countOf(data && data.truncated),
    gitVersion: cleanText(data && data.gitVersion),
  };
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
    const localEntries = parseLocalEntries(options.localRepos, options.repos);
    const cloudEntries = parseCloudEntries(options.cloudRepos);
    const token = cleanText(options.githubToken);
    const limit = clampInt(options.limit, 1, 12, 5);
    const scanChildren = !(options.scanChildren === false || options.scanChildren === 'false' || options.scanChildren === 0 || options.scanChildren === '0');
    const latency = () => Math.max(0, Math.round(((typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now()) - started));

    if (!localEntries.length && !cloudEntries.length) {
      return {
        view: 'html',
        html: emptyHtml(mode),
        actions: [],
        latencyMs: 0,
        updatedAt,
        pluginRuntime: 'Python',
      };
    }

    if (localEntries.length && (!ctx.sidecar || typeof ctx.sidecar.call !== 'function')) {
      return {
        view: 'text',
        text: '当前宿主没有启用 Python sidecar，读不到本机 Git 仓库。',
        hint: '需要带 Python 运行时的 Ohmydesk 桌面宿主；安装插件时请确认外部脚本权限',
      };
    }

    const forceCloud = action === 'refresh';
    const localTask = localEntries.length
      ? loadLocalRepos(ctx, localEntries, limit, scanChildren)
      : Promise.resolve({ repos: [], truncated: 0, gitVersion: '' });
    const cloudTask = cloudEntries.length
      ? Promise.all(cloudEntries.map((entry) => fetchCloudRepo(ctx, token, entry, limit, forceCloud, now)))
      : Promise.resolve([]);

    let localData;
    let cloudRepos;
    try {
      [localData, cloudRepos] = await Promise.all([localTask, cloudTask]);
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

    const allRepos = [...(localData.repos || []), ...cloudRepos];
    const data = {
      repos: allRepos,
      truncated: countOf(localData.truncated) + Math.max(0, allRepos.length - MAX_SHOWN_REPOS),
      gitVersion: localData.gitVersion || '',
    };
    const runtime = localEntries.length && cloudEntries.length
      ? 'Python + GitHub API'
      : cloudEntries.length ? 'GitHub API' : 'Python';
    return {
      view: 'html',
      html: renderResult(data, mode, now),
      actions: [],
      latencyMs: latency(),
      updatedAt,
      pluginRuntime: runtime,
      hint: localData.gitVersion ? `git ${localData.gitVersion}` : '',
    };
  },
};