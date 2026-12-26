'use strict';
// 独立主页版本库：与「安装/发布目录」彻底解耦。
// 安装目录随时改名/删除/重装都不影响历史版本；默认 D:\王子鞋服经营主页-版本库，
// 可用环境变量 PORTAL_VERSION_VAULT 覆盖。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DEFAULT_VAULT = 'D:\\王子鞋服经营主页-版本库';

function vaultDir() {
  const env = (process.env.PORTAL_VERSION_VAULT || '').trim();
  return env ? path.resolve(env) : DEFAULT_VAULT;
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function readVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8'));
}

// 归档清单以源码目录为唯一真源，绝不读取安装/发布目录
function archiveFiles() {
  return [
    ['王子鞋服经营主页.exe', path.join(ROOT, 'dist', 'homeapp', '王子鞋服经营主页.exe')],
    ['version.json', path.join(ROOT, 'version.json')],
    ['使用说明.txt', path.join(ROOT, 'publish', '使用说明.txt')],
    ['config.json', path.join(ROOT, 'publish', 'config.json')],
    ['王子鞋服经营主页.ico', path.join(ROOT, '王子鞋服经营主页.ico')],
  ];
}

function notesOf(vj, version) {
  return (vj.changelog || []).find(x => x.startsWith('v' + version + ' ')) || '(无变更说明)';
}

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function versionCmp(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

function archive({ verbose = true } = {}) {
  const vj = readVersion();
  const version = vj.version;
  const build = vj.build || '';
  const vault = vaultDir();
  const dir = path.join(vault, 'v' + version);
  fs.mkdirSync(dir, { recursive: true });

  const items = [];
  for (const [name, src] of archiveFiles()) {
    if (!fs.existsSync(src)) {
      if (verbose) console.log('[version-vault] 跳过缺失文件：' + src);
      continue;
    }
    const dst = path.join(dir, name);
    const srcHash = sha256(src);
    if (!fs.existsSync(dst) || sha256(dst) !== srcHash) fs.copyFileSync(src, dst);
    items.push({ file: name, bytes: fs.statSync(dst).size, sha256: srcHash });
  }

  const at = stamp();
  const exe = items.find(x => x.file === '王子鞋服经营主页.exe');
  const notes = notesOf(vj, version);
  const lines = [
    `王子鞋服经营主页 v${version}`,
    `BUILD：${build}`,
    `归档时间：${at}`,
    `版本库：${vault}`,
    '',
    '文件清单（SHA-256）',
    ...items.map(x => `  ${x.file}  ${x.bytes} B  ${x.sha256}`),
    '',
    '本版变更',
    `  ${notes}`,
    '',
    '恢复方式：把本目录内 5 个文件复制到任意安装目录，双击 exe 即可；',
    '配置与数据存放在 %LOCALAPPDATA%\\王子鞋服经营主页\\，与安装目录无关。',
  ];
  fs.writeFileSync(path.join(dir, 'MANIFEST.txt'), lines.join('\r\n') + '\r\n', 'utf8');

  // 版本索引：同版本重打包只更新对应记录，不做重复版本目录
  const idxFile = path.join(vault, '版本索引.json');
  let idx = [];
  try { const j = JSON.parse(fs.readFileSync(idxFile, 'utf8')); if (Array.isArray(j)) idx = j; } catch (_) { /* 首次创建 */ }
  idx = idx.filter(x => x.version !== version);
  idx.push({ version, build, dir: 'v' + version, archivedAt: at, exeSha256: exe ? exe.sha256 : '', notes });
  idx.sort((a, b) => versionCmp(b.version, a.version));
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2) + '\n', 'utf8');

  fs.writeFileSync(path.join(vault, 'README.txt'), [
    '王子鞋服经营主页 · 版本库',
    '========================================',
    '',
    '本目录是各版本的唯一存档位置，与「安装/发布目录」完全分离。',
    '安装目录（当前为 D:\\王子鞋服经营主页-独立发布包）只是程序文件位置，',
    '可以随时改名、删除、重装，里面只放最新版本那一套文件。',
    '',
    '目录结构：每个 vX.Y.Z\\ 一份完整版本，含 exe、version.json、',
    '使用说明.txt、config.json（6 家门店配置种子）、ico、MANIFEST.txt（含 SHA-256）。',
    '版本索引.json 列出全部已归档版本；历史变更记录.txt 是全部版本的变更说明。',
    '',
    '新版本怎么进来：每次执行 node build-homeapp.js 打包完成会自动归档，',
    '不依赖安装目录是否还在。需要换位置时设环境变量 PORTAL_VERSION_VAULT。',
    '',
    '要回退/换电脑：复制对应 vX.Y.Z\\ 里的 5 个文件到任意文件夹，双击 exe。',
    '门店配置、登录会话、快照与报表都在 %LOCALAPPDATA%\\王子鞋服经营主页\\，',
    '安装目录删掉或改名都不会丢数据。',
  ].join('\r\n') + '\r\n', 'utf8');

  fs.writeFileSync(path.join(vault, '历史变更记录.txt'), [
    '王子鞋服经营主页 · 全部版本变更记录',
    '（源自 version.json changelog，最新在前）',
    '',
    '说明：v1.9.7 之前的可执行文件在历次发版时被同名覆盖，未保留二进制，',
    '此处保留完整变更说明；自 v1.9.7 起每版程序文件完整归档。',
    '',
    ...(vj.changelog || []).map((x, i) => `${i + 1}. ${x}`),
  ].join('\r\n') + '\r\n', 'utf8');

  if (verbose) console.log(`[version-vault] 已归档 v${version} → ${dir}（${items.length} 个文件）`);
  return { vault, dir, version, items };
}

module.exports = { archive, vaultDir, sha256 };
