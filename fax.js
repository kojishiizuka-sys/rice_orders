/**
 * FAXの写真を読み取った結果（Gemini が文字起こししたもの）を、受注表の注文に直す。
 * 銘柄の読み替え・kg への換算・日付の判定は、ここ（ルール式）で行います。通信はしません。
 *
 * parseRules(rows)            「FAX設定」シートの行 → ルールの配列
 * findRule(rules, sender)     FAXの発注元の名前 → 当てはまるルール（長く一致したものを優先）
 * buildOrders(draft, rule, ctx) → { orders, notes }
 * checkOrder(order, meta, ctx)  → 警告の配列（日付を直したときの再判定にも使う）
 */
(function (root) {
  'use strict';

  const WD = '日月火水木金土';
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');
  const validYmd = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
  const wdOf = (s) => WD[new Date(s + 'T00:00:00Z').getUTCDay()];
  const addDays = (s, n) => { const t = new Date(s + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  const ymd = (s) => String(s).split('-').map(Number);
  const md = (s) => { const [, m, d] = ymd(s); return `${m}/${d}`; };
  const num = (x) => (Number.isInteger(x) ? String(x) : String(Math.round(x * 100) / 100));

  // ---------------------------------------------------------- ルール（FAX設定シート）
  // 列：FAXでの呼び名 / 顧客名 / 楽一コード / 銘柄 / 読み替え / メモ
  function parseRules(rows) {
    return (rows || []).map((r) => {
      const keys = String(r[0] || '').split(/[／/、,\n]/).map(norm).filter(Boolean);
      const pairs = String(r[4] || '').split(/[；;\n]/).map((p) => {
        const m = /^(.*?)\s*(?:＝|=|→|->)\s*(.*)$/.exec(p.trim());
        return m && m[1].trim() ? [norm(m[1]), m[2].trim()] : null;
      }).filter(Boolean).sort((a, b) => b[0].length - a[0].length);
      return { keys, name: String(r[1] || '').trim(), code: String(r[2] || '').trim(), brand: String(r[3] || '').trim(), pairs, memo: String(r[5] || '') };
    }).filter((r) => r.keys.length && r.name);
  }

  function findRule(rules, sender) {
    const s = norm(sender);
    let best = null, len = 0;
    for (const r of rules || []) for (const k of r.keys) if (s.includes(k) && k.length > len) { best = r; len = k.length; }
    return best;
  }

  // 選ばれたルールの呼び名を含む、より長い呼び名のルール（例：どんぐり保育園 → どんぐり保育園ラゴム）。読み間違いの見落とし防止
  function similarRules(rules, rule) {
    if (!rule) return [];
    const mine = rule.keys.reduce((a, k) => (k.length > a.length ? k : a), '');
    return (rules || []).filter((r) => r !== rule && r.keys.some((k) => k.includes(mine) && k.length > mine.length));
  }

  // ---------------------------------------------------------- 数量・銘柄
  function qtyText(line) {
    const n = Number(line.qty);
    if (!isFinite(n) || line.qty === null || line.qty === '') return '';
    const u = norm(line.unit).toLowerCase();
    if (/^(?:kg|キロ|キログラム)$/.test(u)) return num(n) + 'kg';
    if (/^(?:g|グラム)$/.test(u)) return n >= 1000 && n % 1000 === 0 ? num(n / 1000) + 'kg' : num(n) + 'g';
    // 袋・本・個など：品名に「5kg」とあれば、袋数をかけて kg にする（米 5kg × 7袋 → 35kg）
    const m = /(\d+(?:\.\d+)?)(?:kg|キロ)/i.exec(norm(line.item) + ' ' + norm(line.spec));
    if (m) return num(n * Number(m[1])) + 'kg';
    return num(n) + (line.unit || '');
  }

  function brandOf(rule, line) {
    const text = norm(line.item) + norm(line.spec);
    if (rule) {
      for (const [pat, to] of rule.pairs) if (text.includes(pat)) return { brand: to, mapped: true };
      if (rule.brand) return { brand: rule.brand, mapped: true };
    }
    return { brand: String(line.item || '').trim(), mapped: false };
  }

  const srcText = (l) => `${String(l.item || '').trim()}${l.spec ? ' ' + String(l.spec).trim() : ''} ${l.qty == null ? '' : num(Number(l.qty))}${l.unit || ''}`.trim();

  // ---------------------------------------------------------- 日付
  function suggestDates(date, wd) {
    // 紙の曜日に合う候補：前後の月の同じ日、または前後1日
    const [y, m, d] = ymd(date);
    const out = [];
    for (const dm of [-1, 1]) {
      const t = new Date(Date.UTC(y, m - 1 + dm, d));
      if (t.getUTCDate() === d) out.push(iso(t.getUTCFullYear(), t.getUTCMonth() + 1, d));
    }
    out.push(addDays(date, -1), addDays(date, 1));
    return out.filter((c, i) => wdOf(c) === wd && out.indexOf(c) === i);
  }

  function checkOrder(order, meta, ctx) {
    meta = meta || {}; ctx = ctx || {};
    const w = [];
    if (!order.date) { w.push({ code: 'nodate', text: '配達日が書かれていません。日付を入れてください', block: true }); return w; }
    const label = `${md(order.date)}(${wdOf(order.date)})`;
    if (meta.weekday && wdOf(order.date) !== meta.weekday) {
      w.push({ code: 'weekday', text: `紙の曜日は「${meta.weekday}」ですが、${label} は${wdOf(order.date)}曜日です`, fix: suggestDates(order.date, meta.weekday) });
    }
    const closed = ctx.closedName ? ctx.closedName(order.date) : '';
    if (closed) w.push({ code: 'closed', text: `${label} は${closed}です` });
    if (meta.periodFrom && meta.periodTo && (order.date < meta.periodFrom || order.date > meta.periodTo)) {
      w.push({ code: 'period', text: `FAXの期間（${md(meta.periodFrom)}〜${md(meta.periodTo)}）の外です` });
    }
    if (ctx.today && order.date < ctx.today) w.push({ code: 'past', text: '過去の日付です' });
    if (ctx.existing && ctx.existing(order.name, order.date)) w.push({ code: 'exists', text: 'この日のこのお客様の注文が、すでにあります' });
    return w;
  }

  // ---------------------------------------------------------- 本体
  function buildOrders(draft, rule, ctx) {
    ctx = ctx || {};
    const today = ctx.today || new Date().toISOString().slice(0, 10);
    const lines = Array.isArray(draft && draft.lines) ? draft.lines : [];
    const pf = draft.periodFrom || '', pt = draft.periodTo || '';
    const inferYear = (m, d) => { let y = Number(today.slice(0, 4)); if (iso(y, m, d) < addDays(today, -90)) y++; return y; };
    const yearFor = (m, d, given) => {
      if (given) return Number(given);
      if (pf && pt) {
        for (const y of new Set([Number(pf.slice(0, 4)), Number(pt.slice(0, 4))])) {
          if (validYmd(y, m, d) && iso(y, m, d) >= pf && iso(y, m, d) <= pt) return y;
        }
        return Number(pf.slice(0, 4));
      }
      if (draft.yearHint) return Number(draft.yearHint);
      return inferYear(m, d);
    };

    const groups = new Map(); // 日付 → { lines, weekday }
    let prev = null;          // 直前の行の日付（日付が空の行は、これと同じ日とみなす）
    let prevMonth = null;
    for (const l of lines) {
      let date = '';
      let wd = l.weekday ? norm(l.weekday).slice(0, 1) : '';
      if (l.day) {
        const m = Number(l.month) || prevMonth || Number(draft.monthHint) || (pf ? Number(pf.slice(5, 7)) : 0);
        const d = Number(l.day);
        if (m && validYmd(yearFor(m, d, l.year), m, d)) { date = iso(yearFor(m, d, l.year), m, d); prevMonth = m; }
        prev = date || null;
      } else {
        date = prev || '';
        wd = '';
      }
      if (!groups.has(date)) groups.set(date, { lines: [], weekday: '' });
      const g = groups.get(date);
      g.lines.push(l);
      if (wd && !g.weekday) g.weekday = wd;
    }

    const meta = { periodFrom: pf, periodTo: pt };
    const orders = [];
    for (const [date, g] of groups) {
      const parts = g.lines.map((l) => { const b = brandOf(rule, l); return { brand: b.brand, mapped: b.mapped, qty: qtyText(l), src: srcText(l) }; });
      const single = parts.length === 1;
      const o = {
        date, weekday: g.weekday,
        name: rule ? rule.name : String(draft.sender || '').trim(),
        code: rule ? rule.code : '',
        brand: single ? parts[0].brand : parts.map((p) => p.brand + p.qty).join('、'),
        qty: single ? parts[0].qty : '',
        kind: '配達',
        src: parts.map((p) => p.src),
        unmapped: !rule || parts.some((p) => !p.mapped)
      };
      o.warns = checkOrder(o, Object.assign({ weekday: g.weekday }, meta), ctx);
      o.include = o.warns.length === 0;
      orders.push(o);
    }
    orders.sort((a, b) => a.date.localeCompare(b.date));
    return { orders, meta };
  }

  const api = { parseRules, findRule, similarRules, buildOrders, checkOrder, qtyText, suggestDates, wdOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FaxRules = api;
})(typeof window !== 'undefined' ? window : this);
