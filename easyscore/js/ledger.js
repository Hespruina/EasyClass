// 易积分 · 历史记录页（每条流水可撤回，支持按名字 / 理由 / 分值检索）
import { state } from './state.js';
import { apiGet, apiPost } from './api.js';
import { toast } from './ui.js';

let ledgerList;
let searchInput;
let searchClear;
let hintEl;
let onChanged;   // (table) => void   撤回成功后回传权威余额，由 main 重画卡片

/* 检索词常驻模块作用域：切 tab、实时同步重画、撤回后重拉都沿用同一个条件 */
let query = '';
let reqSeq = 0;        // 请求序号：连续输入时丢弃过期响应，避免旧结果覆盖新结果
let debounceTimer = null;
let composing = false; // 中文输入法组词中不检索（否则会拿拼音串去查）

/* 检索键别名：n/name、r/reason、s/score，分隔符支持冒号与斜杠 */
const FIELD_KEYS = {
  n: 'name', name: 'name',
  r: 'reason', reason: 'reason',
  s: 'score', score: 'score',
};

export function initLedger(refs) {
  ledgerList = refs.ledgerList;
  searchInput = refs.searchInput || null;
  searchClear = refs.searchClear || null;
  hintEl = refs.ledgerHint || null;
  onChanged = refs.onChanged || null;

  if (searchInput) {
    searchInput.addEventListener('compositionstart', () => { composing = true; });
    searchInput.addEventListener('compositionend', () => { composing = false; scheduleSearch(0); });
    searchInput.addEventListener('input', () => { if (!composing) scheduleSearch(220); });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(debounceTimer);
        applySearch();
      } else if (e.key === 'Escape' && !composing && searchInput.value) {
        clearSearch();
      }
    });
  }
  if (searchClear) searchClear.addEventListener('click', clearSearch);
  paintHint([], 0);
}

function scheduleSearch(delay) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(applySearch, delay);
}

function applySearch() {
  query = searchInput.value.trim();
  if (searchClear) searchClear.hidden = !query;
  renderLedger();
}

function clearSearch() {
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }
  query = '';
  if (searchClear) searchClear.hidden = true;
  renderLedger();
}

/* 把检索串拆成词：空白分隔，英文引号（含中文引号）内不拆，便于搜「上课 说话」这类多词理由 */
function tokenize(text) {
  const tokens = [];
  let buf = '';
  let quote = false;
  for (const ch of text) {
    if (ch === '"' || ch === '\u201c' || ch === '\u201d') { quote = !quote; continue; }
    if (!quote && /\s/.test(ch)) {
      if (buf) { tokens.push(buf); buf = ''; }
      continue;
    }
    buf += ch;
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/* `n:张三` / `name/张三` -> {name:'张三'}；无前缀的词进 keywords（姓名或理由任一命中即可）。
   同一个键写多次以最后一次为准。 */
function parseQuery(text) {
  const out = { name: '', reason: '', score: '', keywords: [] };
  tokenize(text || '').forEach((tok) => {
    const m = /^([a-zA-Z]+)[:/]([\s\S]*)$/.exec(tok);
    const field = m ? FIELD_KEYS[m[1].toLowerCase()] : null;
    if (field) {
      if (m[2]) out[field] = m[2];
    } else {
      out.keywords.push(tok);
    }
  });
  return out;
}

function ledgerUrl() {
  const p = new URLSearchParams();
  p.set('limit', '1000');
  const q = parseQuery(query);
  if (q.name) p.set('name', q.name);
  if (q.reason) p.set('reason', q.reason);
  if (q.score) p.set('score', q.score);
  q.keywords.forEach((k) => p.append('q', k));
  return '/easycore/api/score/tables/' + state.tableId + '/ledger?' + p.toString();
}

export function renderLedger() {
  const mine = ++reqSeq;
  apiGet(ledgerUrl())
    .then((data) => {
      if (mine !== reqSeq) return;   // 已经有更新的检索了，丢弃这次结果
      const rows = data.ledger || [];
      draw(rows);
      paintHint(rows, typeof data.count === 'number' ? data.count : rows.length);
    })
    .catch((e) => { if (mine === reqSeq) toast(e.message, true); });
}

function paintHint(rows, count) {
  if (!hintEl) return;
  const q = parseQuery(query);
  const active = !!(q.name || q.reason || q.score || q.keywords.length);
  if (!active) {
    hintEl.textContent = count ? ('共 ' + count + ' 条') : '';
    return;
  }
  const parts = [];
  if (q.name) parts.push('姓名含「' + q.name + '」');
  if (q.reason) parts.push('理由含「' + q.reason + '」');
  if (q.score) parts.push('分值 ' + q.score);
  q.keywords.forEach((k) => parts.push('含「' + k + '」'));
  hintEl.textContent = parts.join(' · ') + ' · 命中 ' + count + ' 条';
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function draw(ledger) {
  ledgerList.innerHTML = '';
  if (!ledger || !ledger.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-tip';
    empty.textContent = query ? '没有匹配的记录' : '暂无历史记录';
    ledgerList.appendChild(empty);
    return;
  }
  ledger.forEach(l => {
    const item = document.createElement('div');
    item.className = 'ledger-item' + (l.is_revoked ? ' revoked' : '');

    const badge = document.createElement('div');
    badge.className = 'lg-badge ' + l.kind;
    badge.textContent = l.kind === 'add' ? '+' : (l.kind === 'deduct' ? '−' : '抵');

    const body = document.createElement('div');
    body.className = 'lg-body';
    const name = document.createElement('div');
    name.className = 'lg-name';
    name.textContent = l.name || ('学生#' + l.item_id);
    body.appendChild(name);
    const reason = document.createElement('div');
    reason.className = 'lg-reason';
    reason.textContent = reasonText(l);
    body.appendChild(reason);

    const value = document.createElement('div');
    value.className = 'lg-value ' + (l.kind === 'add' ? 'pos' : (l.kind === 'deduct' ? 'neg' : 'off'));
    value.textContent = l.kind === 'add' ? ('+' + l.value) : (l.kind === 'deduct' ? ('−' + l.value) : ('抵' + l.value));

    const side = document.createElement('div');
    side.className = 'lg-side';
    const time = document.createElement('div');
    time.className = 'lg-time';
    time.textContent = fmtTime(l.created_at);
    side.appendChild(time);

    if (l.is_revoked) {
      const tag = document.createElement('span');
      tag.className = 'lg-tag';
      tag.textContent = '已撤回';
      side.appendChild(tag);
    } else if (l.kind !== 'offset') {
      // 抵扣行是系统派生的对冲记录，没有「撤回」语义：要撤销就撤回触发它的那条记录
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lg-revoke';
      btn.textContent = '撤回';
      btn.title = '撤回这条记录（它触发的自动抵扣会一并失效）';
      btn.addEventListener('click', () => revoke(l, btn));
      side.appendChild(btn);
    }

    item.appendChild(badge);
    item.appendChild(body);
    item.appendChild(value);
    item.appendChild(side);
    ledgerList.appendChild(item);
  });
}

/* 撤回：服务端按剩余流水重放，与这条记录相关的自动抵扣会一并失效
   （余额等价于「这条记录从未发生」）。前端只需在确认提示里讲清楚，避免老师
   以为只退了一边。 */
async function revoke(l, btn) {
  const who = l.name || ('学生#' + l.item_id);
  const what = l.kind === 'add' ? ('加分 +' + l.value) : ('扣分 −' + l.value);
  let msg = '撤回这条记录？\n\n' + who + ' · ' + what
    + (l.reason ? '（' + l.reason + '）' : '') + '\n';
  if (l.offset) {
    msg += '\n这条记录触发过自动抵扣（抵 ' + l.offset.add + ' 分加分、'
      + l.offset.deduct + ' 分扣分），撤回时会先撤销这笔抵扣。\n';
  }
  msg += '\n撤回后该学生的分数会同步回退，记录保留并标记为「已撤回」。';
  if (!window.confirm(msg)) return;

  btn.disabled = true;
  btn.textContent = '撤回中…';
  try {
    const body = state.connId ? { conn_id: state.connId } : {};
    const data = await apiPost('/easycore/api/score/tables/' + state.tableId
      + '/ledger/' + l.id + '/revoke', body);
    toast('已撤回');
    if (onChanged && data && data.table) onChanged(data.table);
    else renderLedger();
  } catch (e) {
    toast(e.message, true);
    btn.disabled = false;
    btn.textContent = '撤回';
  }
}

function reasonText(l) {
  if (l.kind === 'offset') {
    const add = (l.extra && l.extra.add) || l.value;
    const ded = (l.extra && l.extra.deduct) || l.value;
    return '加分抵扣：' + add + ' 分加分抵消 ' + ded + ' 分扣分';
  }
  return l.reason || '（无理由）';
}
