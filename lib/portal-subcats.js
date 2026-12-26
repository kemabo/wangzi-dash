'use strict';
// 经营主页「大类 · 门店排名」中类下钻：按门店各自的类别主数据把
// RptSaleSummaryAnalysis（CategoryLevel=2）的中类行归到对应大类下。
// 全进程缓存：类别主数据 24h、中类报表今日 10 分钟 / 历史 24 小时，避免重复压收银后台。
// 一次遍历同时归集出全部大类的中类明细，点任意大类都从同一份缓存取，不再重复请求。
const fs = require('fs');
const path = require('path');
const { TenantSession } = require('./tenant');
const { safeGrid } = require('./collector');

const DAY_TTL = 24 * 3600 * 1000;
const TODAY_TTL = 10 * 60 * 1000;
const masterCache = new Map();   // tenantCode -> { at, byCode, byId }
const gridCache = new Map();     // tenantCode|begin|end -> { at, rows }
const allCache = new Map();      // range|store -> { at, data }
const inflight = new Map();      // range|store -> Promise

function dayStr(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function cacheFile() {
  const dir = process.env.DASH_DATA_DIR || path.join(__dirname, '..', 'data');
  return path.join(dir, 'portal-subcats.json');
}

function loadDisk() {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    for (const [k, v] of Object.entries(j || {})) if (v && v.data) allCache.set(k, v);
  } catch (e) { }
}
function saveDisk() {
  try {
    const o = {};
    for (const [k, v] of allCache) o[k] = v;
    fs.writeFileSync(cacheFile(), JSON.stringify(o), 'utf8');
  } catch (e) { }
}
loadDisk();

function saleAq(beginStr, endStr) {
  return [
    { Field: 'GroupType', Value: 'Category' },
    { Field: 'CategoryLevel', Value: '2' },
    { Field: 'BranchId', Operator: 'Equals', Value: '0' },
    { Field: 'Branch.Name', Operator: 'Equals', Value: '全部门店' },
    { Field: 'OperDate', Operator: 'Between', Value: `${beginStr},${endStr}` },
  ];
}

/** 类别主数据（含 ParentId 父子链），按门店缓存 24 小时 */
async function categoryMaster(acct) {
  const k = String(acct.tenantCode);
  const c = masterCache.get(k);
  if (c && Date.now() - c.at < DAY_TTL) return c;
  const ts = new TenantSession(acct);
  const d = await ts.api('api/v1/category/query', { PageSize: 5000, PageIndex: 0 });
  const byCode = new Map(), byId = new Map();
  for (const r of (d && d.Data) || []) {
    const o = { id: String(r.Id || ''), code: String(r.Code || ''), name: String(r.Name || ''), parentId: String(r.ParentId || 0) };
    if (o.code) byCode.set(o.code, o);
    if (o.id) byId.set(o.id, o);
  }
  const master = { at: Date.now(), byCode, byId };
  masterCache.set(k, master);
  return master;
}

/** 沿 ParentId（指向父节点 Id）上溯到顶级，返回大类节点 {code, name} */
function rootOf(code, master) {
  let node = master.byCode.get(String(code || ''));
  if (!node) return null;
  let guard = 0;
  while (node && guard++ < 10) {
    const pid = node.parentId;
    if (!pid || pid === '0') return node;
    const p = master.byId.get(pid);
    if (!p) return node;
    node = p;
  }
  return node || null;
}

/** 某门店某区间的中类销售汇总网格 */
async function level2Rows(acct, beginStr, endStr) {
  const k = String(acct.tenantCode) + '|' + beginStr + '|' + endStr;
  const ttl = beginStr === dayStr() ? TODAY_TTL : DAY_TTL;
  const c = gridCache.get(k);
  if (c && Date.now() - c.at < ttl) return c.rows;
  const ts = new TenantSession(acct);
  const g = await safeGrid(ts, 'RptSaleSummaryAnalysis', saleAq(beginStr, endStr), { pageSize: 2000, pageIndex: 1 }, 2);
  const rows = (g && g.rows) || [];
  gridCache.set(k, { at: Date.now(), rows });
  return rows;
}

/**
 * 一次归集该档位 / 门店范围内全部大类的中类明细。
 * 每家门店只请求一次类别主数据 + 一次中类报表，结果按 range|store 缓存并落盘。
 */
async function portalAllSubcatsOf(range, storeCode, rangeOfFn, accountsFn) {
  const store = storeCode || 'all';
  const key = `${range}|${store}`;
  const cached = allCache.get(key);
  const ttl = range === 'today' ? TODAY_TTL : DAY_TTL;
  if (cached && Date.now() - cached.at < ttl) return cached.data;
  if (inflight.has(key)) return inflight.get(key);

  const promise = (async () => {
    const r = rangeOfFn(range);
    const list = (accountsFn() || []).filter(a => a.enabled !== false &&
      (store === 'all' || String(a.tenantCode) === String(store)));
    const byCat = new Map();   // 大类 -> Map(中类名 -> 汇总)
    let okStores = 0;
    await Promise.all(list.map(async (acct) => {
      try {
        const [master, rows] = await Promise.all([
          categoryMaster(acct),
          level2Rows(acct, r.beginStr, r.endStr),
        ]);
        okStores++;
        const sc = String(acct.tenantCode);
        for (const row of rows) {
          const code = String(row.CategoryCode || '');
          const root = rootOf(code, master);
          if (!root || root.code === code) continue;
          const name = String(row.CategoryName || '未分类').trim();
          const amount = Number(row.SaleAmount) || 0;
          const qty = Number(row.SaleQty) || 0;
          const gross = Number(row.SaleGrossProfit) || 0;
          let mid = byCat.get(root.name);
          if (!mid) { mid = new Map(); byCat.set(root.name, mid); }
          let o = mid.get(name);
          if (!o) {
            o = { name, amount: 0, qty: 0, gross: 0, byStore: {} };
            mid.set(name, o);
          }
          o.amount += amount; o.qty += qty; o.gross += gross;
          const s = o.byStore[sc] || { amount: 0, qty: 0, gross: 0 };
          s.amount += amount; s.qty += qty; s.gross += gross;
          o.byStore[sc] = s;
        }
      } catch (e) { /* 单店失败不影响其余门店 */ }
    }));
    const cats = {};
    for (const [rootName, mid] of byCat) {
      cats[rootName] = [...mid.values()].map(o => Object.assign(o, {
        amount: Number(o.amount.toFixed(2)),
        qty: Number(o.qty.toFixed(2)),
        gross: Number(o.gross.toFixed(2)),
        grossRate: o.amount > 0 ? Number((o.gross / o.amount * 100).toFixed(2)) : 0,
      })).sort((a, b) => b.amount - a.amount);
    }
    const data = {
      ok: true, range, store, cats, okStores,
      source: '销售汇总报表 · 中类', updatedAt: Date.now(),
    };
    allCache.set(key, { at: Date.now(), data });
    saveDisk();
    return data;
  })().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/** 单个大类的中类明细：直接复用全量大类归集结果，不再为每类重复请求 */
async function portalSubcatsOf(range, catName, storeCode, rangeOfFn, accountsFn) {
  const all = await portalAllSubcatsOf(range, storeCode, rangeOfFn, accountsFn);
  return Object.assign({}, all, {
    cat: catName,
    subs: (all.cats && all.cats[catName]) || [],
  });
}

module.exports = { portalSubcatsOf, portalAllSubcatsOf };
