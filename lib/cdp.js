// CDP 会话工具：注入 cookie、导航、抓取 XHR 请求+响应体
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 本地 CDP HTTP 请求必须有超时：Edge 偶发不响应 /json/new 时，
// 没有超时会让 /api/open-backend 永久挂起，前端门店按钮变成灰色不能点。
async function httpJson(port, p, method, timeoutMs = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${p}`,
      method ? { method, signal: ctl.signal } : { signal: ctl.signal });
    return await res.json();
  } finally { clearTimeout(t); }
}

function wsOpen(ws, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs);
    const ok = () => { clearTimeout(t); resolve(); };
    const fail = (e) => { clearTimeout(t); reject(e); };
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id != null && this.pending.has(msg.id)) { const r = this.pending.get(msg.id); this.pending.delete(msg.id); r(msg); }
      else if (msg.method) this.events.push(msg);
    });
    ws.addEventListener('close', () => {
      for (const [, rej] of this.pending) rej(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }
  send(method, params = {}, timeoutMs = 8000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }
      }, timeoutMs);
      this.pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(t); this.pending.delete(id); reject(e); }
    });
  }
  drain() { const e = this.events; this.events = []; return e; }
  evalAsync(expr, awaitPromise = false) {
    return this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise });
  }
}

async function launchChrome(port) {
  const userDir = path.join(os.tmpdir(), 'cdp-profile-' + port);
  const proc = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${userDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1920,1080',
    'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { const v = await httpJson(port, '/json/version'); if (v.webSocketDebuggerUrl) return proc; } catch (e) {}
    await sleep(400);
  }
  throw new Error('Chrome 启动失败');
}

async function openSession(port) {
  const targets = await httpJson(port, '/json/list');
  const page = targets.find(t => t.type === 'page') || await httpJson(port, '/json/new?about:blank', 'PUT');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await wsOpen(ws);
  return new CDP(ws);
}

module.exports = { launchChrome, openSession, sleep, httpJson, wsOpen, CDP, CHROME };
