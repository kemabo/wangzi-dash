'use strict';
// 门店大屏 - 全局配置
// 覆盖优先级：exe 旁 config.json > config.local.js > 内置默认（exe 打包后内置默认生效）
const fs = require('fs');
const path = require('path');
const os = require('os');

const isSea = (() => { try { return require('node:sea').isSea(); } catch (e) { return false; } })();
const exeDir = isSea ? path.dirname(process.execPath) : __dirname;

/**
 * 主程序目录（HOME）：同一台电脑上只允许一套数据。
 *
 * 背景：发布包文件夹里也会放一份 exe 供拷贝到新电脑。过去本机上存在两份 exe 时，
 * 它们各带一套 data（会话 / 快照 / 门店配置），双击到副本就会「从零冷启动」，
 * 表现出来就是「门店少了几家」「打开两三分钟不出数据」。
 *
 * 现在用 %LOCALAPPDATA% 下的一个小标记文件登记「这台机器的主程序在哪」：
 *   - 从发布包 / dist 这类分发目录里启动 → 直接共用已登记主程序的 data 与 config.json
 *   - 从别处（正常安装位置）启动 → 登记 / 接管为这台机器的主程序
 * 拷到新电脑时没有标记文件，就用自己所在目录，行为和以前完全一致。
 */
/**
 * 【独立主页专属存储】安装目录只是放 exe 的地方，随时可能被改名、移动、删除或重装，
 * 所以门店配置、登录会话、快照、日报归档一律放在程序自己的固定数据目录：
 *   %LOCALAPPDATA%\王子鞋服经营主页\   （可用 PORTAL_DATA_HOME 环境变量改位置）
 * 首次运行时把安装目录里的 config.json 与 data/ 作为「种子」复制进去，
 * 之后只认这一份：安装目录怎么变都不丢数据；拷到新电脑也能带着包内初始数据直接跑。
 * 极端情况下该目录不可写，就退回安装目录，保证程序仍能启动。
 */
function resolvePortalStorage(installDir) {
  const base = process.env.PORTAL_DATA_HOME
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), '王子鞋服经营主页');
  try {
    fs.mkdirSync(base, { recursive: true });
    const dstCfg = path.join(base, 'config.json');
    const srcCfg = path.join(installDir, 'config.json');
    if (!fs.existsSync(dstCfg) && fs.existsSync(srcCfg)) fs.copyFileSync(srcCfg, dstCfg);
    const dstData = path.join(base, 'data');
    const srcData = path.join(installDir, 'data');
    if (!fs.existsSync(dstData)) fs.mkdirSync(dstData, { recursive: true });
    if (fs.existsSync(srcData)) {
      // 种子同步按「补齐缺失文件」而非「目录不存在才整包复制」：
      // 安装目录里后补的年度汇总、历史日报、快照等，老数据目录也要能拿到，
      // 否则本年累计 / 去年 / 大类历史排名会一直是 0。已有文件一律不覆盖。
      // 只补轻量归档，跳过商品档案/库存/原始报表等几十 MB 的中间缓存：
      // 首页轻量通道用不到它们，复制只会拖慢首次启动并占磁盘。
      const SKIP = /^(items3-|itemstock2-|styles-|raw-|risale2-|rsub-|rstock2-)/;
      const copyMissing = (src, dst) => {
        for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
          const s = path.join(src, ent.name), d = path.join(dst, ent.name);
          try {
            if (ent.isDirectory()) {
              if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
              copyMissing(s, d);
            } else if (ent.isFile() && !fs.existsSync(d) && !SKIP.test(ent.name)) {
              fs.copyFileSync(s, d);
            }
          } catch (e) { }
        }
      };
      copyMissing(srcData, dstData);
    }
    return base;
  } catch (e) {
    return installDir;
  }
}

function resolveHome() {
  const self = exeDir;
  // 【完全独立应用】王子鞋服经营主页.exe：不读大屏的 install.json，也不把数据绑在
  // 会被改名/删除的安装目录上，统一交给自己的固定存储目录 resolvePortalStorage()。
  const isPortal = isSea && (process.env.PORTAL_STANDALONE === '1'
    || /王子鞋服经营主页\.exe$/i.test(process.execPath));
  if (isPortal) return resolvePortalStorage(self);
  // 更新安装用的临时副本：主目录由调用方指定，且绝不能改写登记文件，
  // 否则「这台机器的主程序」会被指到 update 临时目录里去。
  const locked = process.env.DASH_HOME_LOCK;
  if (locked) { try { if (fs.existsSync(locked)) return locked; } catch (e) { } }
  try {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const dir = path.join(base, '王子鞋服经营数据大屏');
    const marker = path.join(dir, 'install.json');
    let reg = null;
    try { reg = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch (e) { }
    const sep = self + path.sep;
    // 分发副本（含独立主页交付文件夹）：名字里带「发布包 / 部署包 / dist」即视为副本。
    // 本机上有已登记的主程序数据目录时共用它，避免多出第二套数据造成双份抓取撞厂家限流；
    // 拷到新电脑时没有 install.json 登记，就用自己所在目录，完全自包含、不依赖任何其它应用。
    const isDistro = /(发布包|部署包|dist)[\\/]/i.test(sep);
    // 已登记过主程序、且那份数据还在：分发副本直接共用，避免多出第二套数据
    if (isDistro && reg && reg.dir && reg.dir !== self && fs.existsSync(path.join(reg.dir, 'data'))) {
      return reg.dir;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ dir: self, at: Date.now() }), 'utf8');
    } catch (e) { }
  } catch (e) { }
  return self;
}
const homeDir = resolveHome();

const LOCALS = [
  path.join(homeDir, 'config.json'),
  path.join(exeDir, 'config.json'),
  path.join(__dirname, 'config.local.js'),
  path.join(__dirname, '..', 'config.local.js'),
];

const DEFAULT_ACCOUNTS = [
  { tenantCode: '10000001', userAccount: 'your_account', password: 'your_password_here', alias: '示例门店A' },
  { tenantCode: '10000002', userAccount: 'your_account', password: 'your_password_here', alias: '示例门店B' },
  { tenantCode: '10000003', userAccount: 'your_account', password: 'your_password_here', alias: '示例门店C' },
];

let ACCOUNTS = DEFAULT_ACCOUNTS;
let PORT_FILE = 0;
for (const f of LOCALS) {
  if (!fs.existsSync(f)) continue;
  try {
    let ext;
    if (f.toLowerCase().endsWith('.json')) ext = JSON.parse(fs.readFileSync(f, 'utf8'));
    else ext = require(f);
    if (ext && Array.isArray(ext.accounts) && ext.accounts.length) ACCOUNTS = ext.accounts;
    if (ext && Number(ext.port) > 0) PORT_FILE = Number(ext.port);
    break;
  } catch (e) { /* ignore */ }
}

// 正式版本号统一从 version.json 读取（构建时随 bundle 打入），避免发版时多处忘记改
let VER = { version: '1.9.8', build: '2026-12-19' };
try {
  const v = require('./version.json');
  if (v && v.version) VER = { version: String(v.version), build: String((v.homeApp && v.homeApp.build) || v.build || VER.build) };
} catch (e) { /* 缺 version.json 时用兜底值 */ }

module.exports = {
  // 正式版本号：界面「运行」页与 /api/status 都会带出去
  APP_NAME: '王子鞋服经营主页',
  VERSION: VER.version,
  BUILD: VER.build,
  PORT: PORT_FILE || Number(process.env.DASHBOARD_PORT || 8765),
  REFRESH_MS: Number(process.env.DASHBOARD_REFRESH_MS || 60000),
  // 会话提前多久（毫秒）判定为过期并自动重登：默认 5 分钟
  SESSION_MARGIN_MS: 5 * 60 * 1000,
  // 单账号请求失败重试次数
  RETRY: 2,
  ACCOUNTS,
  EXE_DIR: exeDir,
  // 数据与门店配置统一放在这里：分发副本会自动指向已登记的主程序目录
  HOME_DIR: homeDir,
  IS_SEA: isSea,
};
