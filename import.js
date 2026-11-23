/**
 * 餅販売管理（Access）から出力した一覧（Excel / CSV）を、受注表の注文に変換する。
 * 通信はしません。ファイルは端末の中だけで読みます（外部ライブラリなし）。
 *
 * OrderImport.readFile(file)            → 表（行の配列）
 * OrderImport.buildOrders(table, opts)  → { orders, problems }
 */
(function (root) {
  'use strict';

  const JOIN = '、';                 // 複数商品のつなぎ文字
  const HOME_PLACES = ['文京区'];    // 地域では省略する地名（お店のある区）

  // ---------------------------------------------------------- Excel(xlsx) を読む（zip + XML）
  async function inflate(data) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function unzip(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    let e = u8.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('Excelファイルとして読めません');
    const n = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const dec = new TextDecoder('utf-8');
    const files = {};
    for (let i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      files[name] = { method, csize, lho };
      p += 46 + nlen + elen + clen;
    }
    const read = async (name) => {
      const f = files[name];
      if (!f) return null;
      const start = f.lho + 30 + dv.getUint16(f.lho + 26, true) + dv.getUint16(f.lho + 28, true);
      const data = u8.subarray(start, start + f.csize);
      return dec.decode(f.method === 0 ? data : await inflate(data));
    };
    return { names: Object.keys(files), read };
  }

  const colIndex = (ref) => {
    let n = 0;
    for (const c of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + c.charCodeAt(0) - 64;
    return n - 1;
  };

  async function readXlsx(buf) {
    const zip = await unzip(buf);
    const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
    const texts = (el) => [...el.getElementsByTagName('t')].filter((t) => !t.closest('rPh')).map((t) => t.textContent).join('');
    const ssXml = await zip.read('xl/sharedStrings.xml');
    const shared = ssXml ? [...xml(ssXml).getElementsByTagName('si')].map(texts) : [];
    const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => parseInt(a.match(/(\d+)\.xml/)[1], 10) - parseInt(b.match(/(\d+)\.xml/)[1], 10));
    if (!sheets.length) throw new Error('シートが見つかりません');
    const doc = xml(await zip.read(sheets[0]));
    const table = [];
    for (const row of doc.getElementsByTagName('row')) {
      const r = [];
      for (const c of row.getElementsByTagName('c')) {
        const t = c.getAttribute('t'), v = c.getElementsByTagName('v')[0];
        let val = '';
        if (t === 'inlineStr') val = texts(c);
        else if (v) {
          const s = v.textContent;
          val = t === 's' ? (shared[Number(s)] || '') : t === 'b' ? s === '1' : (t === 'str' || t === 'e' || t === 'd') ? s : Number(s);
        }
        r[colIndex(c.getAttribute('r'))] = val;
      }
      table.push(r);
    }
    return table;
  }

  // ---------------------------------------------------------- CSV を読む
  function parseCsv(text) {
    const rows = [];
    let row = [], cur = '', q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); rows.push(row); row = []; cur = '';
      } else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  async function readFile(file) {
    const buf = await file.arrayBuffer();
    if (/\.xlsx$/i.test(file.name) || new Uint8Array(buf.slice(0, 2)).join() === '80,75') return readXlsx(buf);
    if (/\.xls$/i.test(file.name)) throw new Error('古い形式（.xls）は読めません。Excelで「.xlsx」として保存し直してください');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { text = new TextDecoder('shift_jis').decode(buf); }
    return parseCsv(text);
  }

  // ---------------------------------------------------------- 注文に変換する
  const pad = (n) => String(n).padStart(2, '0');

  function toDate(v) {
    if (typeof v === 'number' && v > 20000 && v < 80000) { // Excel の日付（1900年からの日数）
      const d = new Date(Math.round((v - 25569) * 86400000));
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    }
    const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(String(v || '').normalize('NFKC').trim());
    return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : '';
  }

  // 住所 → 地域（番地以降は省く）。例：東京都文京区向丘2－27－11 → 向丘2丁目
  function areaOf(addr) {
    let s = String(addr || '').normalize('NFKC').replace(/\s+/g, '');
    s = s.replace(/^(?:東京都|北海道|(?:京都|大阪)府|.{2,3}県)/, '');
    for (const h of HOME_PLACES) if (s.startsWith(h)) s = s.slice(h.length);
    const m = /^(\D+?)(\d+)/.exec(s);
    return m ? `${m[1]}${m[2]}丁目` : s;
  }

  const truthy = (v) => v === true || v === 1 || v === -1 || /^(?:true|yes|はい|○|レ|-1|1)$/i.test(String(v == null ? '' : v).trim());
  const str = (v) => (v == null ? '' : typeof v === 'number' ? String(v) : String(v).trim());

  function buildOrders(table, opts) {
    opts = opts || {};
    const problems = [];
    const hi = table.findIndex((r) => r && r.includes('日付') && r.includes('得意先名'));
    if (hi < 0) return { orders: [], problems: ['見出しの行（日付・得意先名…）が見つかりません。餅販売管理から出力したファイルか確認してください'] };
    const col = {};
    table[hi].forEach((h, i) => { if (h != null) col[String(h).trim()] = i; });
    for (const need of ['日付', '得意先名', '商品名']) {
      if (col[need] == null) return { orders: [], problems: [`「${need}」の列が見つかりません`] };
    }
    const get = (r, k) => (col[k] == null ? '' : r[col[k]]);

    const byKey = new Map();
    for (let i = hi + 1; i < table.length; i++) {
      const r = table[i] || [];
      if (!r.some((v) => v !== '' && v != null)) continue;
      const line = i + 1;
      const name = str(get(r, '得意先名')), date = toDate(get(r, '日付'));
      if (!name || !date) { problems.push(`${line}行目：${!name ? 'お名前' : '日付'}が読めないため、取り込みません`); continue; }
      let code = str(get(r, '得意先コード'));
      if (/^\d+\.0+$/.test(code)) code = code.replace(/\.0+$/, '');
      const key = date + '|' + (code || name);
      let o = byKey.get(key);
      if (!o) {
        o = { id: ('mochi-' + date + '-' + (code || name)).slice(0, 64), date, name, code, area: areaOf(get(r, '住所')), notes: [], items: [], paid: true, lines: [] };
        byKey.set(key, o);
      }
      const goods = str(get(r, '商品名')), qty = str(get(r, '個数'));
      if (goods) o.items.push(qty ? `${goods} ×${qty}` : goods);
      const note = str(get(r, '備考'));
      if (note && !o.notes.includes(note)) o.notes.push(note);
      if (!truthy(get(r, '領収'))) o.paid = false;
      o.lines.push(line);
    }
    const orders = [...byKey.values()].map((o) => ({
      id: o.id, date: o.date, name: o.name, code: o.code, area: o.area,
      other: o.items.join(JOIN), note: o.notes.join('　'), paid: o.paid, kind: '配達', lines: o.lines
    }));
    orders.sort((a, b) => a.date.localeCompare(b.date)); // 同じ日の中は、ファイルの順のまま
    return { orders, problems };
  }

  const api = { readFile, readXlsx, parseCsv, buildOrders, areaOf, toDate, JOIN };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OrderImport = api;
})(typeof window !== 'undefined' ? window : this);
