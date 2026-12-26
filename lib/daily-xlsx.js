'use strict';
/**
 * 交易与类别报表 → 3 个滚动汇总工作簿（纯本地、零联网）。
 *
 * 输出固定 D:\王子鞋服日报表\（D 盘不可写时退到 %LOCALAPPDATA%\王子鞋服经营数据大屏\日报表）：
 *   王子鞋服日报表.xlsx —— 每天像流水账一样往下追加
 *       各门店每日流水 / 类别每日汇总 / 类别门店明细 / 库存快照
 *   王子鞋服月报表.xlsx —— 所有月份在一张表里
 *       门店月度汇总 / 每日销售趋势 / 类别月度汇总 / 类别门店明细
 *   王子鞋服年报表.xlsx —— 所有年份在一张表里
 *       门店年度汇总 / 每月销售趋势 / 类别年度汇总 / 类别门店明细
 *
 * 数据来源（全部本机已落盘文件）：
 *   ① data/reports/YYYY-MM-DD.json   每日交易报表归档（门店 × 大类明细）
 *   ② data/yearly-daily.json         年度「门店 × 日」明细，补没归档类别明细的日子
 *   ③ data/rstock2-<门店>.json       库存快照（按顶层大类跨分支汇总）
 *
 * 旧版按日/按月/按年拆开的单文件会自动移入「旧版分日表格存档/」子目录，不删除。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { buildXlsx } = require('./xlsx');

const FIXED_DIR = 'D:\\王子鞋服日报表';
const FALLBACK_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  '王子鞋服经营数据大屏', '日报表'
);
const DAILY_NAME = '王子鞋服日报表.xlsx';
const MONTHLY_NAME = '王子鞋服月报表.xlsx';
const YEARLY_NAME = '王子鞋服年报表.xlsx';
const ARCHIVE_SUBDIR = '旧版分日表格存档';
const SINCE_FILE = '_起始日.txt';
const VER_FILE = '_表格格式版本.txt';
const UPTO_FILE = '_报表截止日.txt';
const FORMAT_VERSION = 4;          // v4：合并为日报表 / 月报表 / 年报表 三个滚动工作簿
const LEGACY_LEDGER = '王子鞋服类别销售毛利台账.xlsx';
const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(n(v) * 100) / 100;
const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const dayStr = (d) => {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const rate = (gross, sale) => sale > 0 ? Number((gross / sale * 100).toFixed(2)) : 0;
const pct = (part, total) => total > 0 ? Number((part / total * 100).toFixed(2)) : 0;
const money = (v) => ({ v: r2(v), s: 'money' });
const intv = (v) => ({ v: r2(v), s: 'int' });
const cell = (v, s) => ({ v, s });

let cachedOut = '';

/**
 * 加载某门店本地库存快照（rstock2-<tenantCode>.json）。
 * 一个 tenantCode = 一个门店，其下门店1/门店2/总部等分支全部汇总进该门店；
 * 每行是「净自有值」，按顶层大类归属后求和得到该大类的完整库存。
 */
function loadInventory(DATA_DIR, storeCode) {
  try {
    const candidates = [
      path.join(DATA_DIR, `rstock2-${storeCode}.json`),
      path.join(process.env.LOCALAPPDATA || '', '王子鞋服经营主页', 'data', `rstock2-${storeCode}.json`),
    ];
    let rows = null, snapDate = '';
    for (const f of candidates) {
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (d && Array.isArray(d.value)) { rows = d.value; snapDate = String(d.tag || ''); break; }
      } catch (e) { }
    }
    if (!rows || !rows.length) return null;

    let minLen = 99;
    for (const r of rows) {
      const len = String(r.categoryCode == null ? '' : r.categoryCode).trim().length;
      if (len > 0 && len < minLen) minLen = len;
    }
    if (!minLen || minLen > 9) return null;
    const topName = new Map();
    for (const r of rows) {
      const code = String(r.categoryCode == null ? '' : r.categoryCode).trim();
      if (code.length !== minLen) continue;
      topName.set(code, String(r.categoryName || '').trim());
    }

    const map = new Map();
    for (const r of rows) {
      const code = String(r.categoryCode == null ? '' : r.categoryCode).trim();
      if (!code) continue;
      const topCode = code.length === minLen ? code : code.slice(0, minLen);
      const name = topName.get(topCode) || String(r.categoryName || '').trim();
      if (!name) continue;
      const o = map.get(name) || { stockQty: 0, costAmount: 0, retailAmount: 0 };
      o.stockQty += n(r.stockQty);
      o.costAmount += n(r.costAmount);
      o.retailAmount += n(r.retailAmount);
      map.set(name, o);
    }
    return { map, snapDate };
  } catch (e) { return null; }
}

/** 输出目录：固定绝对路径，与应用实例/数据目录无关 */
function outDir() {
  if (cachedOut) return cachedOut;
  for (const d of [FIXED_DIR, FALLBACK_DIR]) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      cachedOut = d;
      return d;
    } catch (e) { /* 换下一个兜底位置 */ }
  }
  cachedOut = FIXED_DIR;
  return FIXED_DIR;
}

/** kind: daily | monthly | yearly → 对应合并后的工作簿路径 */
function filePath(kind) {
  const k = /month|月/i.test(String(kind || '')) ? 'monthly'
    : /year|年/i.test(String(kind || '')) ? 'yearly' : 'daily';
  const name = k === 'monthly' ? MONTHLY_NAME : k === 'yearly' ? YEARLY_NAME : DAILY_NAME;
  return path.join(outDir(), name);
}

function aliasOf(aliases, code) {
  return (aliases && aliases[String(code)]) || String(code);
}

// ---------------- 读取本机已归档数据 ----------------
let reportCache = null, reportCacheAt = 0, reportCacheDir = '';
function listReportDates(DATA_DIR) {
  try {
    return fs.readdirSync(path.join(DATA_DIR, 'reports'))
      .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10)).sort();
  } catch (e) { return []; }
}
function loadReport(DATA_DIR, date) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'reports', `${date}.json`), 'utf8')); }
  catch (e) { return null; }
}
/** 已归档交易报表（按日期升序），60 秒缓存 */
function allReports(DATA_DIR) {
  if (reportCache && reportCacheDir === DATA_DIR && Date.now() - reportCacheAt < 60000) return reportCache;
  const out = [];
  for (const d of listReportDates(DATA_DIR)) {
    const rep = loadReport(DATA_DIR, d);
    if (rep && rep.stores) out.push({ date: d, rep });
  }
  reportCache = out; reportCacheAt = Date.now(); reportCacheDir = DATA_DIR;
  return out;
}
function loadYearlyDays(DATA_DIR) {
  try {
    const yd = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'yearly-daily.json'), 'utf8'));
    return (yd && yd.days) || {};
  } catch (e) { return {}; }
}

/** 报表只做到「昨天」：返回昨天日期字符串（本地时区） */
function yesterdayStr(today = dayStr(new Date())) {
  const d = new Date(`${today}T12:00:00`);
  d.setDate(d.getDate() - 1);
  return dayStr(d);
}

/** 已归档日期清单（年度每日明细 + 交易报表归档），只到昨天，不触发写盘 */
function listDates(DATA_DIR, today = dayStr(new Date())) {
  const limit = yesterdayStr(today);
  const set = new Set(Object.keys(loadYearlyDays(DATA_DIR)).filter(d => dateOk(d) && d <= limit));
  for (const d of listReportDates(DATA_DIR)) if (dateOk(d) && d <= limit) set.add(d);
  return [...set].sort();
}

function firstDataDate(DATA_DIR, limit = '') {
  let best = '';
  for (const d of Object.keys(loadYearlyDays(DATA_DIR))) if (dateOk(d) && (!limit || d <= limit) && (!best || d < best)) best = d;
  for (const d of listReportDates(DATA_DIR)) if (dateOk(d) && (!limit || d <= limit) && (!best || d < best)) best = d;
  return best;
}

/** 起始日：首次运行取「本机已有数据的最早日期」，之后沿用并随更早数据前移 */
function sinceDate(DATA_DIR, today) {
  const f = path.join(outDir(), SINCE_FILE);
  try {
    const s = fs.readFileSync(f, 'utf8').trim();
    if (dateOk(s)) {
      const earlier = firstDataDate(DATA_DIR, yesterdayStr(today));
      if (earlier && earlier < s) { fs.writeFileSync(f, earlier, 'utf8'); return earlier; }
      return s;
    }
  } catch (e) { }
  const start = firstDataDate(DATA_DIR, yesterdayStr(today)) || yesterdayStr(today);
  try {
    fs.mkdirSync(outDir(), { recursive: true });
    fs.writeFileSync(f, start, 'utf8');
  } catch (e) { }
  return start;
}

function versionOf() {
  try { return Number(fs.readFileSync(path.join(outDir(), VER_FILE), 'utf8').trim()) || 0; }
  catch (e) { return 0; }
}
function writeVersion() {
  try { fs.writeFileSync(path.join(outDir(), VER_FILE), String(FORMAT_VERSION), 'utf8'); }
  catch (e) { }
}

/** 一天里每个「大类 × 门店」的销售与毛利明细 */
function catRowsOfDay(rep, aliases) {
  const rows = [];
  for (const [code, s] of Object.entries((rep && rep.stores) || {})) {
    const store = s.name || aliasOf(aliases, code);
    for (const c of (s.categories || [])) {
      rows.push({
        cat: c.name || '未分类', store, code: String(code),
        sale: n(c.amount), qty: n(c.qty), gross: n(c.gross),
      });
    }
  }
  return rows;
}

/** 把明细按大类合并（跨门店） */
function catAggregate(rows) {
  const m = new Map();
  for (const c of rows) {
    const o = m.get(c.cat) || { name: c.cat, sale: 0, qty: 0, gross: 0 };
    o.sale += c.sale; o.qty += c.qty; o.gross += c.gross;
    m.set(c.cat, o);
  }
  return [...m.values()].sort((a, b) => b.sale - a.sale);
}

// ---------------- 组装数据模型 ----------------
function loadModel(DATA_DIR, aliases, today) {
  const repStores = new Map();
  const catDays = [];
  for (const { date, rep } of allReports(DATA_DIR)) {
    if (today && date > today) continue;
    const stores = [];
    for (const [code, s] of Object.entries(rep.stores || {})) {
      stores.push({
        code: String(code),
        name: s.name || aliasOf(aliases, code),
        sale: n(s.total && s.total.amount),
        qty: n(s.total && s.total.qty),
        gross: n(s.total && s.total.gross),
      });
    }
    if (stores.length) repStores.set(date, stores);
    const rows = catRowsOfDay(rep, aliases);
    if (rows.length) catDays.push({ date, agg: catAggregate(rows), rows });
  }
  catDays.sort((a, b) => a.date.localeCompare(b.date));

  const yd = loadYearlyDays(DATA_DIR);
  const dateSet = new Set();
  for (const d of Object.keys(yd)) if (dateOk(d) && (!today || d <= today)) dateSet.add(d);
  for (const d of repStores.keys()) dateSet.add(d);
  const days = [];
  for (const date of [...dateSet].sort()) {
    let stores = repStores.get(date);
    if (!stores) {
      stores = Object.entries(yd[date] || {}).map(([code, v]) => ({
        code: String(code),
        name: v.name || aliasOf(aliases, code),
        sale: n(v.sale), qty: n(v.qty), gross: n(v.profit),
      }));
    }
    stores.sort((a, b) => b.sale - a.sale);
    if (stores.length) days.push({ date, stores });
  }
  return { days, catDays, stock: stockSnapshot(DATA_DIR, aliases, days) };
}

/** 当前库存快照：按门店与按大类分别汇总（含当天无销售但有库存的大类） */
function stockSnapshot(DATA_DIR, aliases, days) {
  const dirs = [DATA_DIR, path.join(process.env.LOCALAPPDATA || '', '王子鞋服经营主页', 'data')].filter(Boolean);
  const codes = new Set();
  for (const dir of dirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = /^rstock2-(\d+)\.json$/.exec(f);
        if (m) codes.add(m[1]);
      }
    } catch (e) { }
  }
  const names = new Map();
  for (const d of [...days].reverse()) {
    for (const s of d.stores) if (!names.has(s.code)) names.set(s.code, s.name);
  }
  const stores = [];
  const catMap = new Map();
  for (const code of codes) {
    const inv = loadInventory(DATA_DIR, code);
    if (!inv || !inv.map || !inv.map.size) continue;
    let stockQty = 0, costAmount = 0, retailAmount = 0;
    for (const [name, o] of inv.map) {
      stockQty += o.stockQty; costAmount += o.costAmount; retailAmount += o.retailAmount;
      const c = catMap.get(name) || { name, stockQty: 0, costAmount: 0, retailAmount: 0 };
      c.stockQty += o.stockQty; c.costAmount += o.costAmount; c.retailAmount += o.retailAmount;
      catMap.set(name, c);
    }
    stores.push({
      code, name: names.get(code) || aliasOf(aliases, code),
      stockQty, costAmount, retailAmount, snapDate: inv.snapDate || '',
    });
  }
  stores.sort((a, b) => b.costAmount - a.costAmount);
  const cats = [...catMap.values()].sort((a, b) => b.costAmount - a.costAmount);
  return { stores, cats };
}

function sumRows(list) {
  return list.reduce((a, s) => ({
    sale: a.sale + n(s.sale), qty: a.qty + n(s.qty), gross: a.gross + n(s.gross),
  }), { sale: 0, qty: 0, gross: 0 });
}

// ---------------- 日报表 ----------------
function dailyStoreSheet(model) {
  const rows = [['日期', '门店', '销售额', '销售数量', '毛利额', '毛利率(%)', '当日占比(%)'].map(v => cell(v, 'h'))];
  for (const d of model.days) {
    const total = sumRows(d.stores);
    for (const s of d.stores) {
      rows.push([
        d.date, s.name, money(s.sale), intv(s.qty), money(s.gross),
        rate(s.gross, s.sale), pct(s.sale, total.sale),
      ]);
    }
    rows.push([
      cell(d.date, 'sub'), cell(`当日合计 · ${d.stores.length} 家`, 'sub'),
      cell(r2(total.sale), 'sub'), cell(r2(total.qty), 'sub'), cell(r2(total.gross), 'sub'),
      cell(rate(total.gross, total.sale), 'sub'), cell(100, 'sub'),
    ]);
  }
  if (!model.days.length) rows.push(['暂无本地销售数据']);
  return { name: '各门店每日流水', cols: [12, 26, 15, 12, 15, 12, 13], freeze: { row: 1 }, rows };
}

function dailyCatSheet(model) {
  const rows = [['日期', '大类', '销售额', '销售数量', '毛利额', '毛利率(%)', '当日占比(%)'].map(v => cell(v, 'h'))];
  for (const d of model.catDays) {
    const total = d.agg.reduce((a, c) => a + c.sale, 0);
    for (const c of d.agg) {
      rows.push([
        d.date, c.name, money(c.sale), intv(c.qty), money(c.gross),
        rate(c.gross, c.sale), pct(c.sale, total),
      ]);
    }
    const sum = sumRows(d.agg);
    rows.push([
      cell(d.date, 'sub'), cell(`当日合计 · ${d.agg.length} 个大类`, 'sub'),
      cell(r2(sum.sale), 'sub'), cell(r2(sum.qty), 'sub'), cell(r2(sum.gross), 'sub'),
      cell(rate(sum.gross, sum.sale), 'sub'), cell(100, 'sub'),
    ]);
  }
  if (!model.catDays.length) rows.push(['暂无类别明细归档；之后每天打开自动累积']);
  return { name: '类别每日汇总', cols: [12, 20, 15, 12, 15, 12, 13], freeze: { row: 1 }, rows };
}

function dailyCatStoreSheet(model) {
  const rows = [['日期', '大类', '门店', '销售额', '销售数量', '毛利额', '毛利率(%)', '类内排名'].map(v => cell(v, 'h'))];
  for (const d of model.catDays) {
    for (const c of d.agg) {
      const group = d.rows.filter(x => x.cat === c.name).sort((a, b) => b.sale - a.sale);
      group.forEach((x, i) => rows.push([
        d.date, x.cat, x.store, money(x.sale), intv(x.qty), money(x.gross), rate(x.gross, x.sale), i + 1,
      ]));
      const sub = sumRows(group);
      rows.push([
        cell(d.date, 'sub'), cell(`${c.name} 小计`, 'sub'), cell(`${group.length} 家门店`, 'sub'),
        cell(r2(sub.sale), 'sub'), cell(r2(sub.qty), 'sub'), cell(r2(sub.gross), 'sub'),
        cell(rate(sub.gross, sub.sale), 'sub'), '',
      ]);
    }
  }
  if (!model.catDays.length) rows.push(['暂无类别明细归档；之后每天打开自动累积']);
  return { name: '类别门店明细', cols: [12, 18, 24, 15, 12, 15, 12, 10], freeze: { row: 1 }, rows };
}

function stockStoreSheet(stock) {
  const rows = [['排名', '门店', '库存数量', '库存金额', '零售金额', '快照日期'].map(v => cell(v, 'h'))];
  stock.stores.forEach((s, i) => rows.push([
    i + 1, s.name, intv(s.stockQty), money(s.costAmount), money(s.retailAmount), s.snapDate || '—',
  ]));
  if (!stock.stores.length) rows.push(['本机暂无库存快照']);
  const sum = stock.stores.reduce((a, s) => ({
    stockQty: a.stockQty + s.stockQty, costAmount: a.costAmount + s.costAmount, retailAmount: a.retailAmount + s.retailAmount,
  }), { stockQty: 0, costAmount: 0, retailAmount: 0 });
  rows.push([
    cell('合计', 'grand'), cell(`${stock.stores.length} 家门店`, 'grand'),
    cell(r2(sum.stockQty), 'grand'), cell(r2(sum.costAmount), 'grand'), cell(r2(sum.retailAmount), 'grand'), '',
  ]);
  return { name: '门店库存快照', cols: [7, 26, 14, 16, 16, 13], freeze: { row: 1 }, rows };
}

function stockCatSheet(stock) {
  const rows = [['排名', '大类', '库存数量', '库存金额', '零售金额'].map(v => cell(v, 'h'))];
  stock.cats.forEach((c, i) => rows.push([
    i + 1, c.name, intv(c.stockQty), money(c.costAmount), money(c.retailAmount),
  ]));
  if (!stock.cats.length) rows.push(['本机暂无库存快照']);
  const sum = stock.cats.reduce((a, c) => ({
    stockQty: a.stockQty + c.stockQty, costAmount: a.costAmount + c.costAmount, retailAmount: a.retailAmount + c.retailAmount,
  }), { stockQty: 0, costAmount: 0, retailAmount: 0 });
  rows.push([
    cell('合计', 'grand'), cell(`${stock.cats.length} 个大类`, 'grand'),
    cell(r2(sum.stockQty), 'grand'), cell(r2(sum.costAmount), 'grand'), cell(r2(sum.retailAmount), 'grand'),
  ]);
  return { name: '大类库存快照', cols: [7, 20, 14, 16, 16], freeze: { row: 1 }, rows };
}

// ---------------- 月报 / 年报：按期间分组的通用表 ----------------
/**
 * @param {object} o
 * @param {number} o.keyLen      期间键长度：7=月、4=年
 * @param {string} o.periodLabel 列名：月份 / 年份
 * @param {string} o.shareLabel  占比列名
 * @param {string} o.trendSheetName 趋势表名
 * @param {string} o.trendLabel     趋势列名
 * @param {string} o.repWord        报告词：月度 / 年度
 */
function groupedSheets(model, o) {
  const sheets = [];
  const keyOfDate = (date) => date.slice(0, o.keyLen);

  // 1) 门店分期汇总
  const sm = new Map();
  for (const d of model.days) {
    const k = keyOfDate(d.date);
    let pm = sm.get(k);
    if (!pm) { pm = new Map(); sm.set(k, pm); }
    for (const s of d.stores) {
      const x = pm.get(s.code) || { name: s.name, sale: 0, qty: 0, gross: 0 };
      x.name = s.name || x.name;
      x.sale += s.sale; x.qty += s.qty; x.gross += s.gross;
      pm.set(s.code, x);
    }
  }
  const rows1 = [[o.periodLabel, '门店', '销售额', '销售数量', '毛利额', '毛利率(%)', o.shareLabel].map(v => cell(v, 'h'))];
  for (const k of [...sm.keys()].sort()) {
    const list = [...sm.get(k).values()].sort((a, b) => b.sale - a.sale);
    const total = sumRows(list);
    for (const x of list) rows1.push([
      k, x.name, money(x.sale), intv(x.qty), money(x.gross), rate(x.gross, x.sale), pct(x.sale, total.sale),
    ]);
    rows1.push([
      cell(k, 'sub'), cell(`合计 · ${list.length} 家门店`, 'sub'), cell(r2(total.sale), 'sub'),
      cell(r2(total.qty), 'sub'), cell(r2(total.gross), 'sub'), cell(rate(total.gross, total.sale), 'sub'), cell(100, 'sub'),
    ]);
  }
  if (!sm.size) rows1.push(['暂无销售数据']);
  sheets.push({ name: `门店${o.repWord}汇总`, cols: [12, 26, 15, 12, 15, 12, 13], freeze: { row: 1 }, rows: rows1 });

  // 2) 趋势：月报按天、年报按月
  const tm = new Map();
  for (const d of model.days) {
    const k = o.trendKeyOf(d.date);
    const total = sumRows(d.stores);
    const x = tm.get(k) || { sale: 0, qty: 0, gross: 0 };
    x.sale += total.sale; x.qty += total.qty; x.gross += total.gross;
    tm.set(k, x);
  }
  const rows2 = [[o.trendLabel, '销售额', '销售数量', '毛利额', '毛利率(%)'].map(v => cell(v, 'h'))];
  for (const k of [...tm.keys()].sort()) {
    const x = tm.get(k);
    rows2.push([k, money(x.sale), intv(x.qty), money(x.gross), rate(x.gross, x.sale)]);
  }
  if (!tm.size) rows2.push(['暂无销售数据']);
  sheets.push({ name: o.trendSheetName, cols: [16, 15, 12, 15, 12], freeze: { row: 1 }, rows: rows2 });

  // 3) 类别分期汇总
  const cm = new Map();
  for (const d of model.catDays) {
    const k = keyOfDate(d.date);
    let pm = cm.get(k);
    if (!pm) { pm = new Map(); cm.set(k, pm); }
    for (const c of d.agg) {
      const x = pm.get(c.name) || { sale: 0, qty: 0, gross: 0 };
      x.sale += c.sale; x.qty += c.qty; x.gross += c.gross;
      pm.set(c.name, x);
    }
  }
  const rows3 = [[o.periodLabel, '大类', '销售额', '销售数量', '毛利额', '毛利率(%)', o.shareLabel].map(v => cell(v, 'h'))];
  for (const k of [...cm.keys()].sort()) {
    const list = [...cm.get(k).entries()].map(([name, x]) => ({ name, ...x })).sort((a, b) => b.sale - a.sale);
    const total = list.reduce((a, c) => a + c.sale, 0);
    for (const x of list) rows3.push([
      k, x.name, money(x.sale), intv(x.qty), money(x.gross), rate(x.gross, x.sale), pct(x.sale, total),
    ]);
    const sum = sumRows(list);
    rows3.push([
      cell(k, 'sub'), cell(`合计 · ${list.length} 个大类`, 'sub'), cell(r2(sum.sale), 'sub'),
      cell(r2(sum.qty), 'sub'), cell(r2(sum.gross), 'sub'), cell(rate(sum.gross, sum.sale), 'sub'), cell(100, 'sub'),
    ]);
  }
  if (!cm.size) rows3.push(['暂无类别明细归档']);
  sheets.push({ name: `类别${o.repWord}汇总`, cols: [12, 20, 15, 12, 15, 12, 13], freeze: { row: 1 }, rows: rows3 });

  // 4) 类别 × 门店
  const csm = new Map();
  for (const d of model.catDays) {
    const k = keyOfDate(d.date);
    let pm = csm.get(k);
    if (!pm) { pm = new Map(); csm.set(k, pm); }
    for (const x of d.rows) {
      let cmap = pm.get(x.cat);
      if (!cmap) { cmap = new Map(); pm.set(x.cat, cmap); }
      const y = cmap.get(x.store) || { sale: 0, qty: 0, gross: 0 };
      y.sale += x.sale; y.qty += x.qty; y.gross += x.gross;
      cmap.set(x.store, y);
    }
  }
  const rows4 = [[o.periodLabel, '大类', '门店', '销售额', '销售数量', '毛利额', '毛利率(%)'].map(v => cell(v, 'h'))];
  for (const k of [...csm.keys()].sort()) {
    const cats = [...csm.get(k).entries()].map(([name, cmap]) => {
      const list = [...cmap.entries()].map(([store, x]) => ({ store, ...x })).sort((a, b) => b.sale - a.sale);
      return { name, list, sale: list.reduce((s, x) => s + x.sale, 0) };
    }).sort((a, b) => b.sale - a.sale);
    for (const c of cats) {
      for (const x of c.list) rows4.push([
        k, c.name, x.store, money(x.sale), intv(x.qty), money(x.gross), rate(x.gross, x.sale),
      ]);
      const sub = sumRows(c.list);
      rows4.push([
        cell(k, 'sub'), cell(`${c.name} 小计`, 'sub'), cell(`${c.list.length} 家门店`, 'sub'),
        cell(r2(sub.sale), 'sub'), cell(r2(sub.qty), 'sub'), cell(r2(sub.gross), 'sub'), cell(rate(sub.gross, sub.sale), 'sub'),
      ]);
    }
  }
  if (!csm.size) rows4.push(['暂无类别明细归档']);
  sheets.push({ name: '类别门店明细', cols: [12, 18, 24, 15, 12, 15, 12], freeze: { row: 1 }, rows: rows4 });

  return sheets;
}

function writeBook(name, sheets) {
  const buf = buildXlsx(sheets);
  const file = path.join(outDir(), name);
  fs.writeFileSync(file, buf);
  return { file, bytes: buf.length };
}

// ---------------- 归档旧版单文件 ----------------
function archiveLegacy() {
  const dir = outDir();
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return 0; }
  const legacy = files.filter(f =>
    /^王子鞋服日报_\d{4}-\d{2}-\d{2}\.xlsx$/.test(f) ||
    /^王子鞋服月报_\d{4}-\d{2}\.xlsx$/.test(f) ||
    /^王子鞋服年报_\d{4}\.xlsx$/.test(f) ||
    f === LEGACY_LEDGER);
  if (!legacy.length) return 0;
  const dest = path.join(dir, ARCHIVE_SUBDIR);
  fs.mkdirSync(dest, { recursive: true });
  let moved = 0;
  for (const f of legacy) {
    try {
      fs.renameSync(path.join(dir, f), path.join(dest, f));
      moved++;
    } catch (e) { }
  }
  return moved;
}

/**
 * 打开时重建：把本机已落盘的全部数据（只到昨天）重画成 3 个滚动工作簿。
 * 幂等、纯本地、不联网；当天不做实时报表，次日补上昨天一天。
 */
function catchUp(DATA_DIR, aliases, today = dayStr(new Date())) {
  reportCache = null;
  const dir = outDir();
  let archived = 0;
  try { archived = archiveLegacy(); } catch (e) { }
  const limit = yesterdayStr(today);
  const since = sinceDate(DATA_DIR, today);

  let model;
  try { model = loadModel(DATA_DIR, aliases, limit); }
  catch (e) { return { ok: false, error: String((e && e.message) || e), dir }; }

  const dailySheets = [
    dailyStoreSheet(model),
    dailyCatSheet(model),
    dailyCatStoreSheet(model),
    stockStoreSheet(model.stock),
    stockCatSheet(model.stock),
  ];
  let daily, monthly, yearly;
  try {
    daily = writeBook(DAILY_NAME, dailySheets);
    monthly = writeBook(MONTHLY_NAME, groupedSheets(model, {
      keyLen: 7, periodLabel: '月份', shareLabel: '月内占比(%)', repWord: '月度',
      trendSheetName: '每日销售趋势', trendLabel: '日期', trendKeyOf: (d) => d,
    }));
    yearly = writeBook(YEARLY_NAME, groupedSheets(model, {
      keyLen: 4, periodLabel: '年份', shareLabel: '年内占比(%)', repWord: '年度',
      trendSheetName: '每月销售趋势', trendLabel: '月份', trendKeyOf: (d) => d.slice(0, 7),
    }));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), dir };
  }
  if (versionOf() < FORMAT_VERSION) writeVersion();
  try { fs.writeFileSync(path.join(outDir(), UPTO_FILE), limit, 'utf8'); } catch (e) { }

  const dates = model.days.map(d => d.date);
  return {
    ok: true, today, upto: limit, since, formatVersion: FORMAT_VERSION, dir,
    days: model.days.length, months: new Set(dates.map(d => d.slice(0, 7))).size,
    years: new Set(dates.map(d => d.slice(0, 4))).size,
    first: dates[0] || '', last: dates[dates.length - 1] || '', archived,
    paths: { daily: daily.file, monthly: monthly.file, yearly: yearly.file },
    bytes: { daily: daily.bytes, monthly: monthly.bytes, yearly: yearly.bytes },
    // 兼容旧字段
    dates,
    periods: {
      monthly: [...new Set(dates.map(d => d.slice(0, 7)))].sort(),
      yearly: [...new Set(dates.map(d => d.slice(0, 4)))].sort(),
    },
    ledger: monthly.file,
  };
}

module.exports = {
  outDir, filePath, listDates, catchUp, dayStr, yesterdayStr, archiveLegacy,
  DAILY_NAME, MONTHLY_NAME, YEARLY_NAME,
};
