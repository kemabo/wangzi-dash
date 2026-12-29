'use strict';
// 可见浏览器启动、CDP 会话注入与页面导航（供门店选择器使用）
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { openSession, httpJson, wsOpen, sleep } = require('./cdp');

function findBrowser() {
  const candidates = [
    process.env.WANGZI_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  return candidates.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || '';
}

function isPortFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function findFreePort(start) {
  for (let p = start; p < start + 80; p++) if (await isPortFree(p)) return p;
  throw new Error('没有可用浏览器调试端口');
}

function launchAppWindow(url) {
  const browser = findBrowser();
  if (!browser) throw new Error('没找到 Edge 或 Chrome，请安装 Microsoft Edge');
  const profile = path.join(os.homedir(), 'AppData', 'Local', '王子鞋服门店选择器', 'app-profile');
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--app=${url}`,
    `--user-data-dir=${profile}`,
    '--window-size=460,660',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const proc = spawn(browser, args, { stdio: 'ignore', windowsHide: false });
  proc.on('error', () => {});
  return proc;
}

async function waitForCdp(port, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await httpJson(port, '/json/version');
      if (v && v.webSocketDebuggerUrl) return v;
    } catch (e) { }
    await sleep(250);
  }
  throw new Error('浏览器调试端口启动超时');
}

// 固定调试端口 + 固定 profile：让所有门店后台都开在「同一个受控浏览器实例」里，
// 每次点门店只是新增一个标签页，而不是弹一个新窗口。
const CTRL_PORT = 9500;
function controlProfile() {
  return path.join(os.homedir(), 'AppData', 'Local', '王子鞋服经营数据大屏', 'backend-browser-profile');
}

/** 受控浏览器首次启动时的初始页面：直接开经营主页，别留一个空白窗口/空白标签。 */
function portalHome() {
  return process.env.PORTAL_HOME_URL || 'http://127.0.0.1:8790/home';
}

// 确保受控浏览器在跑：端口已有本程序的调试服务就复用，否则启动一次。
// startUrl 作为唯一初始标签，避免 about:blank 残留成用户看到的「多余空白窗口」。
async function ensureBrowser(port, startUrl = '') {
  try {
    const v = await httpJson(port, '/json/version');
    if (v && v.webSocketDebuggerUrl) return { reused: true, proc: null };
  } catch (e) { }
  const browser = findBrowser();
  if (!browser) throw new Error('没找到 Edge 或 Chrome，请安装 Microsoft Edge');
  const profile = controlProfile();
  try { fs.mkdirSync(profile, { recursive: true }); } catch (e) { }
  // 不再加 --new-window：带 URL 启动时本来就会开唯一一个窗口；
  // 之后所有页面都用 CDP 在这个窗口里新建标签，不会额外弹窗口。
  const proc = spawn(browser, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    startUrl || portalHome(),
  ], { stdio: 'ignore', windowsHide: false, detached: true });
  proc.on('error', () => {});
  // 独立应用启动器几百毫秒就退出，浏览器必须脱离父进程存活，
  // 否则会随启动器一起被回收（表现为「打开过一次但马上消失、下次又是新窗口」）。
  if (proc.unref) { try { proc.unref(); } catch (e) { } }
  await waitForCdp(port);
  return { reused: false, proc };
}

// 在该实例里新建一个标签页并返回 CDP 会话。
// 传 url 时直接创建已导航到该地址的标签（不再经历 about:blank 中间态）；
// 不传时创建空白标签，供需要先注入 Cookie 再导航的后台登录使用。
async function newTab(port, url = '') {
  // Edge/Chrome DevTools HTTP：PUT /json/new?<url> 会新建标签并返回 target 信息
  let target = null;
  try {
    target = await httpJson(port, url ? `/json/new?${encodeURIComponent(url)}` : '/json/new?about:blank', 'PUT');
  } catch (e) { }
  if (target && target.webSocketDebuggerUrl) {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await wsOpen(ws);
    return new (require('./cdp').CDP)(ws);
  }
  // 兜底：用 browser-level Target.createTarget 新建标签
  const v = await httpJson(port, '/json/version');
  const bws = new WebSocket(v.webSocketDebuggerUrl);
  let bc;
  try {
    await wsOpen(bws);
    bc = new (require('./cdp').CDP)(bws);
    const r = await bc.send('Target.createTarget', { url: url || 'about:blank', newWindow: false });
    const tid = r && r.result && r.result.targetId;
    const list = await httpJson(port, '/json/list');
    const t = (list || []).find(x => x.id === tid);
    if (!t || !t.webSocketDebuggerUrl) throw new Error('新建标签失败');
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await wsOpen(ws);
    return new (require('./cdp').CDP)(ws);
  } finally {
    try { bws.close(); } catch (e) { }
  }
}

// 在「当前这个受控浏览器」里打开本地页面（主页 / 大屏），不注入任何登录态。
// 若这个页面已经有标签开着，就直接把它切到前台，不再重复开标签 —— 双击独立应用时像个正常的 App。
async function openLocalPage(url) {
  const { reused } = await ensureBrowser(CTRL_PORT, url);
  // 浏览器刚启动：初始标签就是这个页面，不新建标签、也不留空白窗口
  if (!reused) return { url, port: CTRL_PORT };
  if (reused) {
    try {
      const list = await httpJson(CTRL_PORT, '/json/list');
      const hit = (list || []).find(t => t && t.type === 'page' && String(t.url || '').includes(new URL(url).pathname)
        && String(t.url || '').startsWith(new URL(url).origin));
      if (hit && hit.webSocketDebuggerUrl) {
        const ws = new WebSocket(hit.webSocketDebuggerUrl);
        try {
          await wsOpen(ws);
          const c = new (require('./cdp').CDP)(ws);
          await c.send('Page.enable');
          // 复用已开着的主页标签时必须强制刷新（忽略缓存）：
          // 升级 exe 后如果只置前不刷新，浏览器会一直停留在旧版 HTML 结构
          // （例如合计行仍嵌在滚动表内、下方大片留白），新 CSS/JS 生效但结构没更新，
          // 表现就是「之前改好的合计栏又跑上去了」。
          try { await c.send('Page.reload', { ignoreCache: true }); } catch (e) { }
          await c.send('Page.bringToFront');
          return { url, port: CTRL_PORT, focused: true };
        } finally { try { ws.close(); } catch (_) { } }
      }
    } catch (e) { }
  }
  try {
    // 直接创建已导航到主页的标签，中间不出现 about:blank
    const cdp = await newTab(CTRL_PORT, url);
    try { if (cdp && cdp.ws) cdp.ws.close(); } catch (_) { }
    await sleep(600);
    return { url, port: CTRL_PORT };
  } catch (e) {
    const browser = findBrowser();
    try { if (browser) spawn(browser, ['--new-window', url], { stdio: 'ignore', windowsHide: false, detached: true }); } catch (_) { }
    throw new Error('主页窗口打开失败：' + (e && e.message || e));
  }
}

/** 在受控浏览器里新开一个本地文件夹标签（file:///），作为资源管理器弹窗失败时的可见兜底 */
async function openLocalFolderTab(dir) {
  const url = 'file:///' + String(dir).replace(/\\/g, '/').replace(/^\/+/, '');
  await ensureBrowser(CTRL_PORT, portalHome());
  const cdp = await newTab(CTRL_PORT, url);
  try {
    if (cdp) {
      await cdp.send('Page.enable');
      await cdp.send('Page.bringToFront');
    }
  } finally {
    try { if (cdp && cdp.ws) cdp.ws.close(); } catch (_) { }
  }
  return url;
}

async function openLoggedInPage(sess) {
  const browser = findBrowser();
  if (!browser) throw new Error('没找到 Edge 或 Chrome，请安装 Microsoft Edge');
  const url = `https://${sess.siteHost}/Subsite`;
  // 整体限时：任何一步 CDP 卡住都不能让 /api/open-backend 永久挂起（否则门店按钮一直灰色）
  const run = async () => {
    // 万一浏览器尚未启动（用户没先开主页），初始标签也直接是主页，不留空白窗口
    await ensureBrowser(CTRL_PORT, portalHome());
    let cdp = null;
    try {
      cdp = await newTab(CTRL_PORT);
      await cdp.send('Network.enable');
      for (const c of (sess.cookies || [])) {
        if (!c || !c.name) continue;
        try {
          await cdp.send('Network.setCookie', {
            name: c.name,
            value: c.value,
            domain: c.domain || '.td365.com.cn',
            path: c.path || '/',
            secure: true,
            httpOnly: false,
            sameSite: 'Lax',
          });
        } catch (e) { }
      }
      await cdp.send('Page.enable');
      await cdp.send('Page.navigate', { url });
      await sleep(2200);
      const cur = await cdp.evalAsync('location.href');
      const finalUrl = cur && cur.result && cur.result.result ? cur.result.result.value : url;
      return { url, finalUrl, port: CTRL_PORT };
    } finally {
      // 每次都必须关闭 CDP WebSocket：以前不关，标签被用户关掉后残留半死连接，
      // 第二次点门店就会卡在 CDP 新建标签上。
      try { if (cdp && cdp.ws) cdp.ws.close(); } catch (_) { }
    }
  };
  try {
    return await Promise.race([
      run(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('打开后台超时')), 15000)),
    ]);
  } catch (e) {
    // 兜底：仍打不开时用系统默认浏览器开一个普通窗口，至少能手动登录
    try { spawn(browser, ['--new-window', url], { stdio: 'ignore', windowsHide: false, detached: true }); } catch (_) { }
    throw new Error('已打开后台，但自动登录注入失败，请在浏览器里手动登录。' + (e.message || ''));
  }
}

/** 登录失败（密码错/风控/验证码）时打开官方登录页，
 * 供用户手动输入商户ID、账号、密码并完成验证码，正常登录一次。
 * 使用默认浏览器配置（不走受控调试实例），避免与已占用的调试端口冲突。 */
function openLoginPage() {
  const browser = findBrowser();
  if (!browser) throw new Error('没找到 Edge 或 Chrome，请安装 Microsoft Edge');
  const proc = spawn(browser, ['--new-window', 'https://passport2.td365.com.cn/Account/Login#'], { stdio: 'ignore', windowsHide: false, detached: true });
  proc.unref && proc.unref();
  return proc;
}

module.exports = { findBrowser, findFreePort, launchAppWindow, openLoggedInPage, openLocalFolderTab, openLocalPage, openLoginPage };
