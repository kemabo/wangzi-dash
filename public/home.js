'use strict';
// 门店经营主页（完全独立应用）：自带数据服务，八档经营数据统一来自后台首页口径的落盘快照。
const $ = (id) => document.getElementById(id);
const COLORS = ['#ffd479', '#7fd8c8', '#ffab7a', '#a8b8ff', '#f2a0c8', '#8fd0ff'];

// 带超时的 JSON fetch：后端偶发排队/网络挂起时，按钮不能永远停在「正在保存…」或灰色禁用
async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, Object.assign({}, opts, { signal: ctl.signal }));
    return await r.json();
  } finally { clearTimeout(t); }
}

// 八档与销售总览表头、大类排名选项卡完全同步（今天/昨天/本周/上周/本月/上月/本年/去年）
const PERIODS = [
  { key: 'today', label: '今天', cls: 'today' },
  { key: 'yesterday', label: '昨天', cls: 'prev' },
  { key: 'thisWeek', label: '本周', cls: 'now' },
  { key: 'lastWeek', label: '上周', cls: 'prev' },
  { key: 'thisMonth', label: '本月', cls: 'now' },
  { key: 'lastMonth', label: '上月', cls: 'prev' },
  { key: 'thisYear', label: '本年', cls: 'year' },
  { key: 'lastYear', label: '去年', cls: 'last' },
];

const state = {
  stores: [],
  cache: new Map(),       // range -> payload
  rankCache: new Map(),   // range -> 大类排名数据
  reportDates: [],
  rankRange: 'today',     // 右侧大类排名当前档位（只由排名区选项卡控制）
  rankStore: 'all',       // 大类·门店排名门店筛选：all=全部门店，其余为门店 key
  rankOpen: new Set(),    // 已展开中类的大类名称（点击大类展开 / 再点收回）
  subAllCache: new Map(), // range|store -> 全部大类的中类明细（一次归集，点大类直接取）
  subAllLoading: new Set(),
  sortRange: 'today',     // 销售总览按哪一档金额给门店排序（默认今日）
  sortDir: 'desc',        // 销售总览排序方向：desc=从高到低，asc=从低到高
  editCode: '',           // 门店小窗口编辑模式下的原商户ID，空=新增模式
  adminOk: false,
};

function fmtMoney(n) {
  const v = Number(n) || 0;
  return '¥' + v.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}
function fmtQty(n) {
  return (Number(n) || 0).toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}
function dotColor(code) {
  const i = state.stores.findIndex(s => String(s.key) === String(code));
  return COLORS[(i < 0 ? 0 : i) % COLORS.length];
}
function setStatus(txt) {
  const el = $('footStatus');
  if (el) el.textContent = txt;
}

async function loadStores() {
  const j = await fetch('/api/stores', { cache: 'no-store' }).then(r => r.json()).catch(() => ({}));
  const accts = (j && j.accounts) || [];
  const snaps = (j && j.stores) || [];
  state.stores = accts.length
    ? accts.map(a => ({ key: String(a.tenantCode), name: a.alias || String(a.tenantCode) }))
    : snaps.map(s => ({ key: String(s.key), name: s.name || String(s.key) }));
}

// 只读本机已落盘的快照；绝不调用 /api/data（它在快照缺失时会排队重新抓取）
async function fetchRange(range) {
  if (state.cache.has(range)) return state.cache.get(range);
  const j = await fetch(`/api/portal-data?range=${encodeURIComponent(range)}`, { cache: 'no-store' })
    .then(r => r.json()).catch(() => ({}));
  const payload = (j && j.status === 'ok' && j.payload) ? j.payload : null;
  state.cache.set(range, payload);
  return payload;
}

async function fetchRank(range) {
  if (state.rankCache.has(range)) return state.rankCache.get(range);
  const j = await fetch(`/api/portal-rank?range=${encodeURIComponent(range)}`, { cache: 'no-store' })
    .then(r => r.json()).catch(() => ({}));
  state.rankCache.set(range, j);
  return j;
}

// 一次取回该档位全部大类的中类明细；点击某个大类直接从内存取，不再按需逐个请求
async function fetchSubAll(range, store) {
  const key = `${range}|${store || 'all'}`;
  if (state.subAllCache.has(key)) return state.subAllCache.get(key);
  if (state.subAllLoading.has(key)) return null;
  state.subAllLoading.add(key);
  try {
    const j = await fetch(`/api/portal-subcats-all?range=${encodeURIComponent(range)}&store=${encodeURIComponent(store || 'all')}`, { cache: 'no-store' })
      .then(r => r.json()).catch(() => ({ ok: false }));
    if (j && j.ok && j.cats) {
      state.subAllCache.set(key, j.cats);
      return j.cats;
    }
    return null;
  } finally {
    state.subAllLoading.delete(key);
  }
}

async function loadReportList() {
  const j = await fetch('/api/daily-reports', { cache: 'no-store' }).then(r => r.json()).catch(() => ({}));
  state.reportDates = (j && j.dates) || [];
  const el = $('reportCount');
  if (el) el.textContent = String(state.reportDates.length);
}

/** 打开即重建：把本机已落盘的数据汇总成 3 本滚动工作簿（日报表 / 月报表 / 年报表），纯本地写盘 */
async function loadXlsxReports() {
  const j = await fetch('/api/daily-xlsx/catchup', { method: 'POST', cache: 'no-store' })
    .then(r => r.json()).catch(() => null);
  const set = (id, v) => { const e = $(id); if (e) e.textContent = String(v || 0); };
  set('xlsxCount', j && j.ok ? (j.upto ? `${j.days}（截至 ${j.upto}）` : j.days) : 0);
  set('monthCount', j && j.ok ? j.months : 0);
  set('yearCount', j && j.ok ? j.years : 0);
  const btn = $('btnReportDir');
  if (btn && j && j.ok && j.dir) btn.title = '点击打开报表文件夹：' + j.dir;
}

/** 版本与更新状态：显示当前版本；发现新版时按钮变成「升级」，也可手动点升级 */
async function loadUpdateStatus() {
  const btn = $('btnUpdate');
  if (!btn) return;
  const j = await fetch('/api/update/status', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
  if (!j || !j.ok) return;
  btn.hidden = false;
  const cur = j.current && j.current.version ? ('v' + j.current.version) : '版本 —';
  // 鼠标悬停版本按钮可查看程序自己的数据存储位置（与安装目录分离）
  fetch('/api/status', { cache: 'no-store' }).then(r => r.json()).then(st => {
    if (st && st.dataDir) btn.title = `当前版本 ${cur} · 数据存储：${st.dataDir}`;
  }).catch(() => { });
  if (j.installing) {
    btn.textContent = '升级中 ' + (j.installing.percent || 0) + '%';
    btn.disabled = true;
  } else if (j.hasUpdate) {
    btn.textContent = '升级 v' + (j.latest && j.latest.version || '');
    btn.disabled = false;
    btn.classList.add('add');
  } else {
    btn.textContent = cur;
    btn.disabled = false;
    btn.classList.remove('add');
  }
}

/* ---------- 版本与更新弹窗 ----------
 * 点页脚版本按钮 / 门店管理「检测版本升级」后弹出：
 * 直接显示当前版本、是否有新版本、新版本说明，并在窗口内一键升级（含进度），
 * 不用再去页脚找按钮。升级中窗口持续轮询进度。 */
let upPollTimer = null;

function updateDialogOpen() {
  const m = $('updateMask');
  return !!(m && !m.hidden);
}

function setUpdateState(cls, topHtml) {
  const s = $('upState');
  if (!s) return;
  s.className = 'up-state ' + cls;
  s.innerHTML = '<div class="up-prog-top">' + topHtml + '</div>';
}

/** 把 /api/update/status 的对象渲染进弹窗：升级中 > 有新版本 > 检查失败 > 已是最新 */
function renderUpdateView(j) {
  const cur = j.current && j.current.version ? ('v' + j.current.version) : '—';
  $('upCurVer').textContent = cur;
  const src = (j.sources || []).find(s => s.id === j.source);
  $('upSrc').textContent = src ? ('更新源：' + src.label)
    : (j.latest && j.latest.sourceLabel ? ('更新源：' + j.latest.sourceLabel) : '');
  const instBtn = $('upInstall');
  const s = $('upState');
  if (j.installing) {
    const pct = j.installing.percent || 0;
    s.className = 'up-state busy';
    s.innerHTML = '<div class="up-prog-top">正在升级 <span class="ver">v' + esc(j.latest && j.latest.version || '') + '</span>…</div>' +
      '<div class="up-prog"><i style="width:' + pct + '%"></i></div>' +
      '<div class="up-prog-sub">' + pct + '% · 完成后程序自动重启</div>';
    instBtn.hidden = true;
    return;
  }
  instBtn.hidden = true;
  if (j.hasUpdate && j.latest) {
    const lv = 'v' + (j.latest.version || '');
    const log = j.latest.changelog
      ? '<div class="up-log"><b>更新内容</b>\n' + esc(j.latest.changelog) + '</div>' : '';
    s.className = 'up-state newver';
    s.innerHTML = '<div class="up-prog-top">发现新版本 <span class="ver">' + esc(lv) + '</span>' +
      (j.latest.build ? '（' + esc(j.latest.build) + '）' : '') + '</div>' + log;
    instBtn.hidden = false;
    return;
  }
  if (j.lastError) {
    s.className = 'up-state err';
    s.innerHTML = '<div class="up-prog-top">未能联网检查更新</div><div class="up-log">' + esc(j.lastError) + '</div>';
    return;
  }
  s.className = 'up-state latest';
  s.innerHTML = '<div class="up-prog-top">已是最新版本，无需升级 ✓</div>';
}

async function openUpdateDialog(opts = {}) {
  const m = $('updateMask');
  if (!m) return;
  m.hidden = false;
  $('upCurVer').textContent = '—';
  $('upSrc').textContent = '';
  $('upInstall').hidden = true;
  setUpdateState('busy', '正在读取版本信息…');
  // 先展示当前状态
  let j = await fetch('/api/update/status', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
  if (j && j.ok) renderUpdateView(j);
  // 需要联网检查（门店管理点「检测版本升级」进来时）
  if (opts.check) {
    setUpdateState('busy', '正在联网检查新版本…');
    const c = await fetch('/api/update/check', { method: 'POST' }).then(r => r.json()).catch(() => null);
    if (c && c.ok) {
      j = await fetch('/api/update/status', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
      if (j && j.ok) renderUpdateView(j);
    } else {
      setUpdateState('err', '检查更新失败：' + ((c && c.error) || '网络错误'));
    }
  }
  // 打开期间持续轮询，实时反映升级进度 / 状态变化
  if (upPollTimer) clearInterval(upPollTimer);
  upPollTimer = setInterval(() => {
    if (!updateDialogOpen()) { clearInterval(upPollTimer); upPollTimer = null; return; }
    fetch('/api/update/status', { cache: 'no-store' }).then(r => r.json()).then(x => {
      if (x && x.ok) renderUpdateView(x);
    }).catch(() => { });
  }, 1500);
}

function closeUpdateDialog() {
  const m = $('updateMask');
  if (m) m.hidden = true;
  if (upPollTimer) { clearInterval(upPollTimer); upPollTimer = null; }
}

async function startUpgrade() {
  const instBtn = $('upInstall');
  if (instBtn) { instBtn.disabled = true; instBtn.textContent = '正在启动…'; }
  try {
    await fetch('/api/update/install', { method: 'POST' });
    // 进度交给轮询刷新
  } catch (e) {
    if (instBtn) { instBtn.disabled = false; instBtn.textContent = '立即升级'; }
    setUpdateState('err', '启动升级失败：' + (e.message || e));
  }
}

/** 数据自检：新电脑取不到数时，把原因直接摆在页面上，不用猜 */
async function loadSelfcheck() {
  const bar = $('selfcheckBar');
  if (!bar) return;
  const j = await fetch('/api/status', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
  const sc = j && j.selfcheck;
  if (!sc) return;
  const msgs = [];
  if (!sc.configExists || sc.accountsCount === 0) {
    msgs.push('<b>没读到门店配置</b>：请把 <code>config.json</code> 放在本程序同一个文件夹里（和 exe 并排）。');
  }
  if (sc.lastError) {
    msgs.push('<b>取数失败</b>：' + esc(sc.lastError.range || '') + ' — ' + esc(sc.lastError.message || '') +
      '。请确认这台电脑能上网、能访问收银系统后台。');
  }
  // 独立主页：已改成「打开即更新」，不再有营业时段限制，这条提示只对大屏有意义。
  if (!sc.open && !sc.standalone) {
    msgs.push('当前不在营业时段（09:00–22:30），大屏按策略不联网取数，只显示已保存的数据；营业时段会自动更新。');
  }
  if (msgs.length) {
    bar.innerHTML = '数据自检：' + msgs.join('　');
    bar.hidden = false;
    bar.classList.remove('ok');
  } else {
    bar.hidden = true;
  }
}

function storeStats(payload, code) {
  const empty = { amount: 0, qty: 0, gross: 0 };
  if (!payload) return empty;
  let qtyFromCats = 0, gross = 0;
  for (const c of (payload.categories || [])) {
    const v = (c.byStore || {})[String(code)] || {};
    qtyFromCats += Number(v.qty) || 0;
    gross += Number(v.gross) || 0;
  }
  const t = (payload.tenants || []).find(x => String(x.tenantCode) === String(code));
  const amount = t && Number.isFinite(Number(t.saleAmount)) ? Number(t.saleAmount) : 0;
  // 销售数量以门店后台汇总为权威口径：按类别名累加会因后台类别名差异漏算，
  // 只有门店件数缺失时才退回类别累加（大类排名仍用类别分摊件数）。
  const qty = t && Number(t.saleQty) > 0 ? Number(t.saleQty) : qtyFromCats;
  return { amount, qty, gross };
}

// 八档（含本年 / 去年）统一由后台首页口径落盘，页面只读不抓取
function periodStats(range, code) {
  return storeStats(state.cache.get(range), code);
}

function deltaHtml(cur, prev) {
  if (!prev || prev.amount <= 0 || !cur) return '';
  const raw = (cur.amount - prev.amount) / prev.amount * 100;
  const d = Math.round(raw);
  // 不足 1% 时保留一位小数，避免出现「↑0%」这种看不出方向的箭头
  const txt = d === 0 ? Math.abs(raw).toFixed(1) : String(Math.abs(d));
  return ` · <span class="delta ${raw >= 0 ? 'up' : 'down'}">${raw >= 0 ? '↑' : '↓'}${txt}%</span>`;
}

// 毛利率 = 毛利额 / 销售额，全部取自已落盘快照，不产生任何后台请求。
// 挂在金额那一行的右侧（小字金色标签），把副行留给件数与增减。
function gpInline(cur) {
  const amount = Number(cur.amount) || 0;
  const gross = Number(cur.gross) || 0;
  if (amount <= 0 || gross <= 0) return '';
  const pct = (gross / amount * 100).toFixed(1);
  return `<span class="gp-inline" title="毛利率 ${pct}%"><i>毛利率</i>${pct}%</span>`;
}

function cellHtml(range, prevKey) {
  const cls = 'cell-' + (PERIODS.find(p => p.key === range) || { cls: 'now' }).cls;
  return (code) => {
    const cur = periodStats(range, code);
    const prev = prevKey ? periodStats(prevKey, code) : null;
    const sub = `${fmtQty(cur.qty)} 件${deltaHtml(cur, prev)}`;
    const gp = range === 'today' ? gpInline(cur) : '';
    return `<td class="${cls}"><div class="amt">${fmtMoney(cur.amount)}${gp}</div><div class="sub">${sub}</div></td>`;
  };
}

// 汇总：把全部门店在同一档位的销售额 / 数量 / 毛利额加起来
function sumStats(range) {
  const out = { amount: 0, qty: 0, gross: 0 };
  for (const s of state.stores) {
    const v = periodStats(range, String(s.key));
    out.amount += v.amount;
    out.qty += v.qty;
    out.gross += Number(v.gross) || 0;
  }
  return out;
}
function sumCellHtml(range, prevKey) {
  const cls = 'cell-' + (PERIODS.find(p => p.key === range) || { cls: 'now' }).cls;
  const cur = sumStats(range);
  const prev = prevKey ? sumStats(prevKey) : null;
  const sub = `${fmtQty(cur.qty)} 件${deltaHtml(cur, prev)}`;
  const gp = range === 'today' ? gpInline(cur) : '';
  return `<td class="${cls}"><div class="amt">${fmtMoney(cur.amount)}${gp}</div><div class="sub">${sub}</div></td>`;
}

/* ---------- 顶部门店入口（横排在品牌右侧） ---------- */
function renderHeaderStores() {
  const box = $('storeLinks');
  if (!box) return;
  const today = state.cache.get('today');
  const tenants = (today && today.tenants) || [];
  const amountOf = (s) => {
    const t = tenants.find(x => String(x.tenantCode) === String(s.key));
    return t ? Number(t.todayAmount != null ? t.todayAmount : t.saleAmount) || 0 : 0;
  };
  // 门店入口按「今日销售」从高到低排列；颜色按门店固定，不随排名变化
  const chips = [...state.stores]
    .sort((a, b) => amountOf(b) - amountOf(a))
    .map((s) => {
      const amt = amountOf(s);
      return `<button class="store-chip" type="button" data-code="${esc(s.key)}" style="--dot:${dotColor(s.key)}"
        title="点击进入业务后台：${esc(s.name)}（门店ID ${esc(s.key)}）">
        <span class="sc-name">${esc(s.name)}</span>
        <span class="sc-sale"><small>今日</small>${fmtMoney(amt)}<em class="sc-id" title="门店ID">ID ${esc(s.key)}</em></span>
      </button>`;
    }).join('');
  box.innerHTML = chips;
  // 点击门店：用该店商户ID/账号/密码登录并在受控浏览器新标签打开业务后台（#/home）
  box.onclick = async (e) => {
    const btn = e.target.closest('.store-chip');
    if (!btn) return;
    const code = btn.dataset.code;
    const name = state.stores.find(s => String(s.key) === String(code))?.name || code;
    btn.disabled = true;
    setStatus(`正在进入后台：${name}…`);
    try {
      const j = await fetchJson('/api/open-backend', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantCode: code }),
      }, 18000);
      if (!j.ok) throw new Error(j.error || '打开失败');
      setStatus(`已在当前浏览器新标签打开：${name}`);
    } catch (err) {
      const msg = err.message || String(err);
      setStatus(`进入后台失败：${msg}`);
      // 服务端已打开官方登录页，这里再给一次醒目提示，避免用户误以为“点门店没反应”
      if (/官方登录页|passport2/.test(msg)) {
        setTimeout(() => alert('已为您打开官方登录页（passport2.td365.com.cn/Account/Login#）。\n\n请重新输入商户ID、账号、密码，并完成验证码后正常登录一次；登录成功后，再回来点门店即可进入后台。'), 100);
      }
    } finally { btn.disabled = false; }
  };
}

/* ---------- 顶部概览条 ---------- */
function renderKpis() {
  const sum = (range) => {
    const p = state.cache.get(range);
    if (!p) return 0;
    return (p.tenants || []).reduce((a, t) => a + (Number(t.saleAmount) || 0), 0);
  };
  const yearSum = sum('thisYear');
  const today = sum('today'), yesterday = sum('yesterday');
  const week = sum('thisWeek'), lastWeek = sum('lastWeek');
  const month = sum('thisMonth'), lastMonth = sum('lastMonth');
  const kpi = (state.cache.get('today') || {}).kpi || {};
  const hasKpi = Object.keys(kpi).length > 0;
  const todaySum = sumStats('today');
  const rate = Number(kpi.grossRate) > 0
    ? Number(kpi.grossRate)
    : (todaySum.amount > 0 ? todaySum.gross / todaySum.amount * 100 : 0);
  $('kToday').textContent = fmtMoney(today);
  $('kTodayQty').textContent = hasKpi ? `${fmtQty(kpi.saleQty)} 件` : '—';
  $('kTodayCust').textContent = hasKpi ? `${fmtQty(kpi.customers)} 客单` : '—';
  $('kTodayGp').textContent = rate > 0 ? `毛利率 ${rate.toFixed(1)}%` : '毛利率 —';
  $('kStores').textContent = String(state.stores.length);
  $('kWeek').textContent = fmtMoney(week);
  $('kMonth').textContent = fmtMoney(month);
  const setDelta = (txtId, boxId, a, b, label) => {
    const el = $(txtId), box = $(boxId);
    if (!el) return;
    if (b > 0) {
      const p = Math.round((a - b) / b * 100);
      el.textContent = `${p >= 0 ? '↑' : '↓'} ${label} ${p >= 0 ? '+' : ''}${p}%`;
      if (box) { box.classList.remove('up', 'down'); box.classList.add(p >= 0 ? 'up' : 'down'); }
    } else {
      el.textContent = `${label} 暂无数据`;
      if (box) box.classList.remove('up', 'down');
    }
  };
  setDelta('kTodayDeltaTxt', 'kTodayDelta', today, yesterday, '较昨日');
  setDelta('kWeekSub', 'kWeekDelta', week, lastWeek, '较上周');
  setDelta('kMonthSub', 'kMonthDelta', month, lastMonth, '较上月');
  $('kYesterday').textContent = fmtMoney(yesterday);
  $('kLastWeek').textContent = fmtMoney(lastWeek);
  $('kLastMonth').textContent = fmtMoney(lastMonth);
  $('kTodaySub').textContent = `本年累计 ${fmtMoney(yearSum)}`;
}

/* ---------- 销售总览（八档） ---------- */
function renderSales() {
  const body = $('salesBody');
  if (!body) return;
  // 今天与昨天比、本周与上周比、本月与上月比；增减都排在件数后面，与右侧档位同一套布局
  const prevOf = { today: 'yesterday', thisWeek: 'lastWeek', thisMonth: 'lastMonth' };
  const makers = PERIODS.map(p => cellHtml(p.key, prevOf[p.key]));
  // 按当前档位金额排序：点表头切换档位，再点同一档位切换升/降序
  const sign = state.sortDir === 'asc' ? 1 : -1;
  const rows = [...state.stores].sort((a, b) =>
    sign * ((periodStats(state.sortRange, String(a.key)).amount || 0) -
            (periodStats(state.sortRange, String(b.key)).amount || 0)));
  body.innerHTML = rows.map((s, i) => {
    const code = String(s.key);
    return `<tr>
      <td class="store-cell"><span class="store-label" style="--dot:${dotColor(code)}"><i class="row-rank${i === 0 ? ' top' : ''}" title="按${(PERIODS.find(p => p.key === state.sortRange) || PERIODS[0]).label}销售额排名">${i + 1}</i><i class="store-dot"></i><span class="sl-name">${esc(s.name)}</span></span></td>
      ${makers.map(f => f(code)).join('')}
    </tr>`;
  }).join('') || '<tr><td colspan="9" class="empty">还没有门店数据</td></tr>';
  syncHeadPick();

  // 合计行：始终固定在表格底部，滚动时也看得见
  const foot = $('salesFoot');
  if (foot) {
    const sums = PERIODS.map(p => sumCellHtml(p.key, prevOf[p.key]));
    foot.innerHTML = state.stores.length ? `<tr class="sum-row">
      <td class="store-cell"><span class="sum-label"><i class="sum-mark">Σ</i>合计 · ${state.stores.length} 家门店</span></td>
      ${sums.join('')}
    </tr>` : '';
  }

  const ready = PERIODS.every(p => state.cache.get(p.key));
  const sortLabel = (PERIODS.find(p => p.key === state.sortRange) || PERIODS[0]).label;
  const dirLabel = state.sortDir === 'asc' ? '升序' : '降序';
  $('salesUpdated').textContent = (ready ? '八档数据已就绪' : '部分周期读取中…') + ` · 按${sortLabel}${dirLabel}`;
}

/* ---------- 销售总览表头：点某档按该档排序，再点同一档切换升/降序 ---------- */
function syncHeadPick() {
  const table = $('salesTable');
  if (!table) return;
  table.querySelectorAll('thead th[data-range]').forEach(th => {
    const on = th.dataset.range === state.sortRange;
    th.classList.toggle('pick', on);
    th.classList.toggle('desc', on && state.sortDir !== 'asc');
    th.classList.toggle('asc', on && state.sortDir === 'asc');
    th.title = `点击按${(PERIODS.find(p => p.key === th.dataset.range) || PERIODS[0]).label}销售额排序门店`;
  });
}
function setSortRange(range) {
  if (!PERIODS.some(p => p.key === range)) return;
  if (state.sortRange === range) state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
  else { state.sortRange = range; state.sortDir = 'desc'; }
  syncHeadPick();
  renderSales();   // 只重排销售总览的门店行，不动右侧大类排名的档位
}

/* ---------- 大类 × 门店排名（档位只由本区选项卡控制，门店由下拉筛选） ---------- */
function renderRankTabs() {
  const box = $('rankRanges');
  if (!box) return;
  box.innerHTML = PERIODS.map(p =>
    `<button type="button" class="rtab${p.key === state.rankRange ? ' on' : ''}" data-k="${p.key}">${p.label}</button>`
  ).join('');
  box.onclick = (e) => {
    const b = e.target.closest('.rtab');
    if (!b) return;
    state.rankRange = b.dataset.k;
    state.rankOpen.clear();
    renderRankTabs();
    renderRank();
  };
}
function renderRankStoreSel() {
  const sel = $('rankStoreSel');
  if (!sel) return;
  const cur = state.rankStore;
  const valid = cur === 'all' || state.stores.some(s => String(s.key) === String(cur));
  if (!valid) state.rankStore = 'all';
  sel.innerHTML = '<option value="all">全部门店</option>' +
    state.stores.map(s => `<option value="${esc(s.key)}">${esc(s.name)}</option>`).join('');
  if (state.rankStore !== 'all') {
    const opt = [...sel.options].find(o => o.value === String(state.rankStore));
    if (opt) opt.selected = true;
  }
  sel.onchange = () => { state.rankStore = sel.value; state.rankOpen.clear(); renderRank(); };
}

async function renderRank() {
  const box = $('rankList');
  if (!box) return;
  const j = await fetchRank(state.rankRange);
  const cats = (j && j.cats) || [];
  const src = j && j.source ? j.source : '本地数据';
  const srcEl = $('rankSource');
  srcEl.textContent = '按销售额';
  srcEl.title = `数据来源：${src}`;
  renderRankStoreSel();
  const label = (PERIODS.find(p => p.key === state.rankRange) || {}).label || '今天';
  const onlyStore = state.rankStore === 'all' ? null : state.stores.find(s => String(s.key) === String(state.rankStore));
  const storeList = onlyStore ? [onlyStore] : state.stores;
  let meta = `${label}口径 · ${cats.length} 个大类` +
    (onlyStore ? ` · 仅看${onlyStore.name}` : ' · 全部门店') +
    (j && j.days ? ` · 累计 ${j.days} 天交易报表` : '');
  if (j && j.source === '年度汇总') {
    meta = `${label}暂无每日大类报表，暂用年度门店总额汇总；随每日归档逐步细化`;
  } else if (j && j.days && j.days < 7 && (state.rankRange === 'thisYear' || state.rankRange === 'lastYear')) {
    meta += ' · 归档天数较少，仅供趋势参考';
  }
  $('rankMeta').textContent = meta;

  const list = cats.map(c => {
    const rows = storeList.map(s => ({
      code: String(s.key), name: s.name,
      amount: Number((c.byStore || {})[String(s.key)]) || 0,
      qty: Number((c.qtyByStore || {})[String(s.key)]) || 0,
    })).filter(x => x.amount > 0).sort((a, b) => b.amount - a.amount);
    return { name: c.name, rows, total: rows.reduce((a, x) => a + x.amount, 0) };
  }).filter(c => c.rows.length);
  if (onlyStore) list.sort((a, b) => b.total - a.total);
  const topList = list.slice(0, 16);

  if (!topList.length) {
    box.innerHTML = '<div class="empty small">该区间暂无大类明细，交易报表归档后会逐步完整</div>';
    return;
  }
  const allSubs = state.subAllCache.get(`${state.rankRange}|${state.rankStore}`) || null;
  const subsHtml = (name) => {
    if (!state.rankOpen.has(name)) return '';
    if (allSubs) {
      const subs = allSubs[name] || [];
      if (!subs.length) return '<div class="sub-empty">该区间暂无中类明细</div>';
      const mx = subs[0].amount || 1;
      return '<div class="sub-list">' + subs.map((s, i) => {
        const pct = Math.max(38, Math.round(s.amount / mx * 100));
        return `<div class="sub-row">
          <span class="sub-rank">${i + 1}</span>
          <div class="store-bar-out sub-bar-out"><div class="store-bar-in sub-bar-in" style="width:${pct}%">
            <span class="store-name">${esc(s.name)}</span>
            <span class="store-amt">${fmtMoney(s.amount)}<small class="store-qty">${fmtQty(s.qty)} 件</small></span>
          </div></div>
        </div>`;
      }).join('') + '</div>';
    }
    return '<div class="sub-loading">中类明细后台预加载中，稍候即可展开…</div>';
  };
  if (onlyStore) {
    const max = topList[0].total || 1;
    box.innerHTML = topList.map((cat, i) => {
      const pct = Math.max(52, Math.round(cat.total / max * 100));
      const open = state.rankOpen.has(cat.name);
      return `<div class="cat-card cat-single${open ? ' open' : ''}">
        <div class="store-row clickable" data-cat="${esc(cat.name)}">
          <span class="store-rank${i < 3 ? ' top' + (i + 1) : ''}">${i + 1}</span>
          <div class="store-bar-out"><div class="store-bar-in" style="width:${pct}%">
            <span class="store-name">${esc(cat.name)}</span>
            <span class="store-amt">${fmtMoney(cat.total)}<small class="store-qty">${fmtQty(cat.rows[0].qty)} 件</small></span>
          </div></div>
          <span class="cat-caret">${open ? '▾' : '▸'}</span>
        </div>
        ${subsHtml(cat.name)}
      </div>`;
    }).join('');
  } else {
    box.innerHTML = topList.map(cat => {
      const max = cat.rows[0].amount || 1;
      const open = state.rankOpen.has(cat.name);
      return `<div class="cat-card${open ? ' open' : ''}">
      <div class="cat-head clickable" data-cat="${esc(cat.name)}">
        <span class="cat-name">${esc(cat.name)}</span>
        <span class="cat-total"><small>合计</small>${fmtMoney(cat.total)}<span class="cat-caret">${open ? '▾' : '▸'}</span></span>
      </div>
      ${cat.rows.map((r, i) => {
        const pct = Math.max(52, Math.round(r.amount / max * 100));
        return `
        <div class="store-row${i % 2 ? ' even' : ''}">
          <span class="store-rank${i < 3 ? ' top' + (i + 1) : ''}">${i + 1}</span>
          <div class="store-bar-out"><div class="store-bar-in" style="width:${pct}%">
            <span class="store-name">${esc(r.name)}</span>
            <span class="store-amt">${fmtMoney(r.amount)}<small class="store-qty">${fmtQty(r.qty)} 件</small></span>
          </div></div>
        </div>`;
      }).join('')}
      ${subsHtml(cat.name)}
    </div>`;
    }).join('');
  }
  // 预加载尚未到手的全部大类中类明细：一次请求覆盖所有大类，回来后原地重绘
  if (!allSubs && !state.subAllLoading.has(`${state.rankRange}|${state.rankStore}`)) {
    const wantRange = state.rankRange, wantStore = state.rankStore;
    fetchSubAll(wantRange, wantStore).then(() => {
      if (state.rankRange === wantRange && state.rankStore === wantStore) renderRank();
    });
  }
}

/* ---------- 新增 / 编辑门店小窗口（三要素 + 门店名称，全部可编辑） ---------- */
function aTip(msg, ok) {
  const el = $('fTip');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'form-tip' + (ok ? ' ok' : '');
}

/** mode='add' 新增门店；mode='edit' 编辑门店（三要素与门店名称全部可改） */
function openStoreForm(mode, code) {
  const m = $('storeFormMask');
  if (!m) return;
  const editing = mode === 'edit';
  const s = editing ? state.stores.find(x => String(x.key) === String(code)) : null;
  if (editing && !s) { mTip('没找到该门店'); return; }
  state.editCode = editing ? String(code) : '';
  $('storeFormTitle').textContent = editing ? `编辑门店：${s.name || code}` : '新增门店';
  $('fCode').value = editing ? String(code) : '';
  $('fCode').readOnly = false;
  $('fUser').value = editing ? (s.userAccount || '9999') : '9999';
  $('fAlias').value = editing ? (s.name || String(code)) : '';
  $('fPass').value = '';
  $('fPass').placeholder = editing ? '留空表示沿用原密码' : '该店后台密码';
  $('fSave').textContent = editing ? '保存修改' : '保存';
  aTip('');
  m.hidden = false;
  setTimeout(() => { $('fCode').focus(); }, 50);
}

function closeStoreForm() {
  const m = $('storeFormMask');
  if (m) m.hidden = true;
  state.editCode = '';
}

async function saveStoreForm() {
  const editing = !!state.editCode;
  const oldCode = state.editCode;
  const code = ($('fCode').value || '').trim();
  const userAccount = ($('fUser').value || '').trim() || '9999';
  const alias = ($('fAlias').value || '').trim();
  const password = ($('fPass').value || '').trim();
  if (!code) { aTip('请填写商户ID（三要素必填）'); return; }
  if (!/^[0-9A-Za-z_-]{2,20}$/.test(code)) { aTip('商户ID格式不对，通常是8位数字'); return; }
  if (!userAccount) { aTip('请填写账号（三要素必填）'); return; }
  if (!editing && !password) { aTip('请填写密码（三要素必填）'); return; }
  const btn = $('fSave');
  btn.disabled = true;
  aTip(editing ? '正在验证并保存…' : '正在测试连接…');
  try {
    // 恢复原版行为：先测连接，通过才保存；连不上就明确报错、不写入无效门店，
    // 避免出现「只有门店ID、首页跳不了后台、也没有数据」的半成品门店。
    const inheritFrom = (editing && oldCode !== code) ? oldCode : '';
    const t = await fetchJson('/api/branches/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ tenantCode: code, userAccount, password }, inheritFrom ? { inheritFrom } : {})),
    }, 22000).catch(() => ({ ok: false, error: '连接测试超时，请稍后重试' }));
    if (!t.ok) { aTip('连接失败：' + (t.error || '未知') + '（未保存）'); return; }
    aTip(`连接成功（${t.branchCount || 0} 个分店），正在保存…`);
    // 门店名称选填：留空时自动用后台返回的门店名称，拿不到才回退商户ID
    const finalAlias = alias || String(t.tenantName || '').trim() || code;
    const body = Object.assign({ tenantCode: code, userAccount, alias: finalAlias, enabled: true }, inheritFrom ? { inheritFrom } : {});
    if (password) body.password = password;
    const j = await fetchJson('/api/branches', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, 12000).catch(() => ({ ok: false, error: '保存超时，请重试' }));
    if (!j.ok) { aTip((editing ? '保存失败：' : '新增失败：') + (j.error || '未知')); return; }
    // 编辑时若改了商户ID，删掉旧条目
    if (editing && oldCode !== code) {
      await fetch(`/api/branches/remove?tenantCode=${encodeURIComponent(oldCode)}`, { method: 'POST' })
        .then(r => r.json()).catch(() => ({}));
    }
    // 立即同步本地门店清单（不等 loadAll 异步返回），保证管理弹窗与顶部栏马上出现新门店
    state.stores = state.stores.filter(s => String(s.key) !== String(code) && String(s.key) !== String(oldCode));
    state.stores.push({ key: String(code), name: finalAlias });
    aTip(editing ? `已保存门店 ${code}（${finalAlias}）` : `已添加门店 ${code}（${finalAlias}）`, true);
    closeStoreForm();
    renderManageList();
    renderHeaderStores();
    loadAll();
  } catch (err) { aTip((editing ? '保存失败：' : '新增失败：') + (err.message || err)); }
  finally { btn.disabled = false; }
}

/* ---------- 门店管理（新增 / 门店名修改 / 删除 / 检测升级） ---------- */
function mTip(msg, ok) {
  const el = $('manageTip');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'form-tip' + (ok ? ' ok' : '');
}

function openStoreManageModal() {
  const m = $('manageMask');
  if (!m) return;
  m.hidden = false;
  mTip('');
  renderManageList();
  initAutoGenSwitch();   // 每次打开都读一次开关的最新状态
  setTimeout(() => {
    const first = $('manageList').querySelector('.rn-input');
    if (first) first.focus();
  }, 50);
}

function renderManageList() {
  const list = $('manageList');
  if (!list) return;
  list.innerHTML = state.stores.length ? state.stores.map(s => `
    <div class="rn-row" data-code="${esc(s.key)}">
      <i class="rn-dot" style="background:${dotColor(s.key)}"></i>
      <span class="rn-code">${esc(s.key)}</span>
      <input class="rn-input" type="text" value="${esc(s.name)}" maxlength="30" autocomplete="off" aria-label="门店名称">
      <button class="rn-edit" type="button">编辑</button>
      <button class="rn-del" type="button">删除</button>
      <button class="rn-yes" type="button">确认删除</button>
      <button class="rn-cancel" type="button">取消</button>
    </div>`).join('') : '<div class="empty small">还没有配置门店</div>';
}

function closeStoreManageModal() {
  const m = $('manageMask');
  if (m) m.hidden = true;
}

/** 行内操作：删除确认 / 取消 / 新增 */
function onManageListClick(e) {
  const row = e.target.closest('.rn-row');
  if (!row) return;
  const code = row.dataset.code;
  if (!code) return;
  if (e.target.closest('.rn-edit')) { openStoreForm('edit', code); return; }
  // 删除流程
  if (e.target.closest('.rn-del')) {
    $('manageList').querySelectorAll('.rn-row.confirm-del').forEach(r => r.classList.remove('confirm-del'));
    row.classList.add('confirm-del');
    const name = (row.querySelector('.rn-input') || {}).value || code;
    mTip(`确定删除「${name}」(${code}) 吗？再点一次「确认删除」才会生效。`);
    return;
  }
  if (e.target.closest('.rn-cancel')) { row.classList.remove('confirm-del'); mTip(''); return; }
  if (e.target.closest('.rn-yes')) removeStoreFromModal(code, row);
}

async function removeStoreFromModal(code, row) {
  const btn = row.querySelector('.rn-yes');
  if (btn) btn.disabled = true;
  mTip('正在删除…');
  try {
    const j = await fetchJson(`/api/branches/remove?tenantCode=${encodeURIComponent(code)}`, { method: 'POST' }, 12000)
      .catch(() => ({ ok: false, error: '删除超时，请重试' }));
    if (!j.ok) {
      mTip('删除失败：' + (j.error || '未知'));
      if (btn) btn.disabled = false;
      return;
    }
    row.remove();
    state.stores = state.stores.filter(s => String(s.key) !== String(code));
    if (!$('manageList').querySelector('.rn-row')) $('manageList').innerHTML = '<div class="empty small">还没有配置门店</div>';
    renderHeaderStores();
    mTip(`已删除门店 ${code}`, true);
    loadAll();
  } catch (err) { mTip('删除失败：' + err.message); if (btn) btn.disabled = false; }
}

async function saveManage() {
  // 收集所有已有门店的别名修改
  const items = Array.from($('manageList').querySelectorAll('.rn-row[data-code]')).filter(r => r.dataset.code).map(row => ({
    tenantCode: row.dataset.code,
    alias: (row.querySelector('.rn-input') || {}).value || '',
  })).filter(x => String(x.alias).trim());
  if (!items.length) { mTip('没有可保存的门店'); return; }
  const btn = $('manageSave');
  btn.disabled = true;
  mTip('正在保存…');
  try {
    const j = await fetchJson('/api/branches/alias', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    }, 12000).catch(() => ({ ok: false, error: '保存超时，请重试' }));
    if (!j.ok) {
      mTip('保存失败：' + (j.error || '未知'));
      return;
    }
    mTip(`已保存 ${j.changed} 家门店名称`, true);
    setTimeout(() => {
      closeStoreManageModal();
      loadAll();
    }, 600);
  } catch (e) { mTip('保存失败：' + e.message); }
  finally { btn.disabled = false; }
}

/** 把汇总报表（日报表 / 月报表 / 年报表）下载到本地 */
async function downloadLocalData(book) {
  const k = ['daily', 'monthly', 'yearly'].includes(book) ? book : 'daily';
  const names = { daily: '王子鞋服日报表.xlsx', monthly: '王子鞋服月报表.xlsx', yearly: '王子鞋服年报表.xlsx' };
  try {
    const res = await fetch(`/api/daily-xlsx/file?book=${k}`);
    if (!res.ok) {
      const text = await res.text().catch(() => '未知错误');
      setStatus('下载本地数据失败：' + text);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = names[k];
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatus(`已下载本地数据：${a.download}`);
  } catch (e) {
    setStatus('下载本地数据失败：' + (e.message || e));
  }
}

/** 手动检测版本升级：直接弹出「版本与更新」窗口，检查结果 + 升级都在窗口里完成，不用再去页脚找按钮 */
function checkUpdateFromManage() {
  const btn = $('btnCheckUpdate');
  if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
  mTip('正在检查新版本…');
  loadUpdateStatus();
  setTimeout(() => {
    if (btn) { btn.disabled = false; btn.textContent = '🔍 检测版本升级'; }
    openUpdateDialog({ check: true });
  }, 120);
}

/** 每天自动生成表格开关（门店管理弹窗）：
 *  开 = 软件打开期间后台每天自动把三本汇总表写入 D:\王子鞋服日报表（补到昨天，同一天只写一次），
 *       关闭软件即停止；关 = 后台不再写盘，已生成的表格保留。
 *  状态持久化在服务端数据目录，重启后仍生效；切换立即调服务端保存。 */
async function initAutoGenSwitch() {
  const chk = $('autoGenChk');
  if (!chk) return;
  const setTip = (on) => {
    const el = $('genState');
    if (el) el.textContent = on ? '开 · 软件打开期间每天自动写入 D 盘' : '关 · 不再自动生成';
  };
  try {
    const j = await fetch('/api/auto-gen', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
    chk.checked = !!(j && j.enabled);
    setTip(chk.checked);
  } catch (e) { setTip(chk.checked); }
  chk.onchange = async () => {
    const on = chk.checked;
    chk.disabled = true;
    try {
      const j = await fetch('/api/auto-gen', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: on }),
      }).then(r => r.json());
      if (!j || !j.ok) throw new Error((j && j.error) || '网络错误');
      setTip(on);
      mTip(on
        ? '已开启：软件打开期间每天自动生成表格到 D 盘（补到昨天），关闭软件即停止。'
        : '已关闭：不再自动生成表格，已生成的表格保留不动。', true);
      setStatus(on ? '每天自动表格生成：开' : '每天自动表格生成：关');
    } catch (e) {
      chk.checked = !on;
      setTip(!on);
      mTip('开关设置失败：' + (e.message || e));
    } finally { chk.disabled = false; }
  };
}

/* ---------- 打开即更新 ---------- */
// 独立主页改成「打开就更新」：每次打开都主动抓一次今日数据，不再依赖营业时段 / 5 分钟定时。
// 后端有 inflight 去重 + 令牌桶 + 熔断器，重复打开、并发打开都不会把收银后台压垮。
// 抓取期间轮询进度，完成后自动重新渲染；最多等 8 分钟，超时就用已有快照先显示。
async function kickTodayFetch(onProgress) {
  // 先看后端是否已经在抓（exe 启动时会自动 force 抓一次今日）；在抓就只轮询等待，不重复 POST。
  let alreadyBusy = false;
  try {
    const s0 = await fetch('/api/status', { cache: 'no-store' }).then(r => r.json());
    alreadyBusy = (s0.refreshing || []).indexOf('today') >= 0;
  } catch (e) { }
  if (!alreadyBusy) {
    try {
      const r = await fetch('/api/refresh?range=today', { method: 'POST' });
      if (!r.ok) return false;
    } catch (e) { return false; }
  }
  const t0 = Date.now();
  return new Promise((resolve) => {
    const poll = async () => {
      if (Date.now() - t0 > 8 * 60 * 1000) { resolve(false); return; } // 超时保护
      try {
        const s = await fetch('/api/status', { cache: 'no-store' }).then(r => r.json());
        const busy = (s.refreshing || []).indexOf('today') >= 0
          || (s.progress && s.progress.stage !== 'idle' && s.progress.range === 'today');
        if (typeof onProgress === 'function') onProgress(s);
        if (busy) { setTimeout(poll, 1500); return; }
        resolve(true);
      } catch (e) { resolve(false); }
    };
    setTimeout(poll, 1200);
  });
}

/* ---------- 加载 ---------- */
async function loadAll() {
  setStatus('正在读取后台八档经营数据…');
  state.cache.clear();
  state.rankCache.clear();
  await Promise.all([loadStores(), loadReportList(), loadSelfcheck(), loadUpdateStatus()]);
  await Promise.all(PERIODS.map(p => fetchRange(p.key)));
  // 主页数据出来后立刻在后台预加载大类中类明细（不阻塞首屏）
  fetchSubAll(state.rankRange, state.rankStore);
  renderHeaderStores();
  renderRankTabs();
  renderSales();
  renderKpis();
  renderRank();

  // 门店管理弹窗若仍开着，同步刷新列表，避免保存/删除后列表停在旧数据
  const mm = $('manageMask');
  if (mm && !mm.hidden) renderManageList();
  const ok = PERIODS.every(p => state.cache.get(p.key));
  setStatus(ok
    ? `数据来源：后台八档经营数据 · 更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
    : '部分档位仍在后台取数，稍后点「刷新」即可');
  loadXlsxReports();
}

document.addEventListener('DOMContentLoaded', () => {
  // 使用声明：每天首次打开必须点「我已知悉，责任自负」，未确认前遮罩拦截全部操作
  const nMask = $('noticeMask');
  const nOk = $('noticeOk');
  if (nMask && nOk) {
    const dayKey = 'wz_home_notice_v1';
    const d = new Date();
    const today = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    let acked = false;
    try { acked = localStorage.getItem(dayKey) === today; } catch (e) { }
    if (acked) {
      nMask.hidden = true;
    } else {
      nMask.hidden = false;
      nOk.onclick = () => {
        try { localStorage.setItem(dayKey, today); } catch (e) { }
        nMask.hidden = true;
      };
    }
  }
  $('btnRefresh').onclick = () => {
    loadAll();
    kickTodayFetch();
  };
  // 报表目录：点一下在资源管理器里打开 Excel 成品所在文件夹
  const dirBtn = $('btnReportDir');
  if (dirBtn) {
    dirBtn.title = '点击打开报表所在文件夹';
    dirBtn.onclick = async () => {
      try {
        const j = await fetch('/api/report-dir', { method: 'POST' }).then(r => r.json()).catch(() => ({}));
        if (j && j.ok) setStatus('报表目录：' + j.dir);
        else setStatus('报表目录：' + ((j && j.dir) || '未知') + '（自动打开失败，可手动前往）');
      } catch (e) { setStatus('打开报表目录失败：' + (e.message || e)); }
    };
  }
  $('btnUpdate').onclick = () => {
    // 点版本按钮直接弹出「版本与更新」窗口：看版本、看说明、一键升级，不用再找
    openUpdateDialog({ check: true });
  };
  // 版本与更新弹窗：关闭 / 重新检查 / 立即升级
  const um = $('updateMask');
  if (um) {
    $('updateClose').onclick = closeUpdateDialog;
    $('upClose2').onclick = closeUpdateDialog;
    um.onclick = (e) => { if (e.target === um) closeUpdateDialog(); };
    $('upCheck').onclick = async () => {
      setUpdateState('busy', '正在联网检查新版本…');
      const c = await fetch('/api/update/check', { method: 'POST' }).then(r => r.json()).catch(() => null);
      if (c && c.ok) {
        const j = await fetch('/api/update/status', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
        if (j && j.ok) renderUpdateView(j);
      } else {
        setUpdateState('err', '检查更新失败：' + ((c && c.error) || '网络错误'));
      }
    };
    $('upInstall').onclick = startUpgrade;
  }
  // 升级进行中时轮询进度（页脚按钮文案）
  setInterval(() => {
    const btn = $('btnUpdate');
    if (btn && /升级中/.test(btn.textContent || '')) loadUpdateStatus();
  }, 3000);
  // 点销售总览表头的任一档位，就按该档金额给门店排序（默认今日）
  $('salesTable').addEventListener('click', (e) => {
    const th = e.target.closest('thead th[data-range]');
    if (th) setSortRange(th.dataset.range);
  });
  // 大类点击展开/收起中类明细
  $('rankList').onclick = (e) => {
    const el = e.target.closest('[data-cat]');
    if (!el) return;
    const name = el.dataset.cat;
    if (state.rankOpen.has(name)) state.rankOpen.delete(name);
    else state.rankOpen.add(name);
    renderRank();
  };
  $('btnAddStore').onclick = () => openStoreForm('add');
  $('fSave').onclick = saveStoreForm;
  $('fClose').onclick = closeStoreForm;
  $('fCancel').onclick = closeStoreForm;
  $('storeFormMask').onclick = (e) => { if (e.target === $('storeFormMask')) closeStoreForm(); };
  $('btnManage').onclick = openStoreManageModal;
  $('manageClose').onclick = closeStoreManageModal;
  $('manageCancel').onclick = closeStoreManageModal;
  $('manageSave').onclick = saveManage;
  $('btnCheckUpdate').onclick = checkUpdateFromManage;
  initAutoGenSwitch();
  $('manageList').onclick = onManageListClick;
  $('manageMask').onclick = (e) => { if (e.target === $('manageMask')) closeStoreManageModal(); };
  // 后台每 5 分钟补一次思迅首页数据；前端纯读本地、每分钟重绘一次，
  // 页面不会停在「打开瞬间」那一份（首轮件数/大类还没补齐时尤其明显）。
  setInterval(() => { loadAll().catch(() => { }); }, 60 * 1000);
  setTimeout(() => { loadAll().catch(() => { }); }, 20 * 1000);
  // 打开即更新：先渲染已有快照（秒开），再后台触发今日抓取，完成后自动刷新数据
  loadAll().then(() => {
    kickTodayFetch((s) => {
      const busy = (s.refreshing || []).indexOf('today') >= 0
        || (s.progress && s.progress.stage !== 'idle' && s.progress.range === 'today');
      if (busy) {
        const done = s.progress && s.progress.total ? `${s.progress.done || 0}/${s.progress.total}` : '';
        setStatus('正在更新今日数据' + (done ? `（门店 ${done}）` : '') + '，完成后自动刷新…');
      }
    }).then((ok) => { if (ok) loadAll(); });
  });
});
