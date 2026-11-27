// 易积分 · 历史记录页（每条流水可撤回）
import { state } from './state.js';
import { apiGet, apiPost } from './api.js';
import { toast } from './ui.js';

let ledgerList;
let onChanged;   // (table) => void   撤回成功后回传权威余额，由 main 重画卡片

export function initLedger(refs) {
  ledgerList = refs.ledgerList;
  onChanged = refs.onChanged || null;
}

export function renderLedger() {
  apiGet('/easycore/api/score/tables/' + state.tableId + '/ledger?limit=1000')
    .then(data => draw(data.ledger))
    .catch(e => toast(e.message, true));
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
    ledgerList.innerHTML = '<div class="empty-tip">暂无历史记录</div>';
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
