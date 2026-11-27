// 易积分 · 操作模态框（加分/扣分、分值、理由、草稿保留）
import { state } from './state.js';
import { apiPost, apiGet } from './api.js';
import { toast } from './ui.js';

/* 理由历史存浏览器本地（localStorage）：这台设备上上次用过的理由，下次点开
   输入框就能直接点选，不必每次走接口，换网络/断网也不影响。
   存储结构：{ items: [{ text, count, usedAt }], seeded }
   seeded 表示已经决定过数据来源（本地写入过，或已从服务端灌过种子），
   之后不再重复拉服务端，删掉最后一条也不会又冒出来。 */
const REASON_KEY = 'easycore.score.reasons.v1';
const REASON_MAX = 20;

let overlay, modalTitle, kindAdd, kindDeduct, valInput, valMinus, valPlus,
    quickBtns, reasonInput, reasonHistory, modalCancel, modalSave, modalClose;

let currentItems = [];   // [{item_id, name, ...}]
let currentKind = 'add';
let refreshFn = null;
let reasonBlurAt = 0;    // 上一次「点空白收起理由浮窗」的时间戳

export function initModal(refs, refresh) {
  overlay = refs.overlay;
  modalTitle = refs.modalTitle;
  kindAdd = refs.kindAdd;
  kindDeduct = refs.kindDeduct;
  valInput = refs.valInput;
  valMinus = refs.valMinus;
  valPlus = refs.valPlus;
  quickBtns = refs.quickBtns;
  reasonInput = refs.reasonInput;
  reasonHistory = refs.reasonHistory;
  modalCancel = refs.modalCancel;
  modalSave = refs.modalSave;
  modalClose = refs.modalClose;
  refreshFn = refresh;

  // 加分/扣分二选一
  kindAdd.addEventListener('click', () => setKind('add'));
  kindDeduct.addEventListener('click', () => setKind('deduct'));
  // 加减按钮
  valMinus.addEventListener('click', () => stepValue(-1));
  valPlus.addEventListener('click', () => stepValue(1));
  // 1-10 快捷
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'quick-btn';
    b.textContent = String(i);
    b.addEventListener('click', () => { valInput.value = String(i); });
    quickBtns.appendChild(b);
  }

  // 理由历史：点/聚焦就展开，输入时按关键字过滤，点条目填入
  reasonInput.addEventListener('focus', showReasonList);
  reasonInput.addEventListener('click', () => {
    // 已展开时不再重渲染，免得把列表的滚动位置弹回顶部
    if (!reasonHistory.classList.contains('show')) showReasonList();
  });
  reasonInput.addEventListener('input', () => {
    if (reasonHistory.classList.contains('show')) renderReasonList();
  });
  reasonInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && reasonHistory.classList.contains('show')) {
      e.stopPropagation();
      hideReasonList();
    }
  });
  // 点到浮窗与理由输入框之外就收起（mousedown 比 click 早，避免与条目填充抢事件）
  document.addEventListener('mousedown', (e) => {
    if (!reasonHistory.classList.contains('show')) return;
    if (reasonHistory.contains(e.target)) return;
    const field = reasonInput.closest('.m-reason-field');
    if (field && field.contains(e.target)) return;
    hideReasonList();
    reasonBlurAt = Date.now();
  });
  // 窗口尺寸变化时重新贴边，否则侧边窗会飘到视口外
  window.addEventListener('resize', () => {
    if (reasonHistory.classList.contains('show')) positionReasonPop();
  });

  // 首屏就把老数据灌进本地（本地已有内容时内部直接返回）
  seedReasonsFromServer();

  // 关闭
  modalClose.addEventListener('click', () => closeModal(true));
  modalCancel.addEventListener('click', () => closeModal(true));
  overlay.addEventListener('click', (e) => {
    if (e.target !== overlay) return;
    // 这一下如果只是收起了浮窗，就不再连模态框一起关掉
    if (Date.now() - reasonBlurAt < 300) return;
    closeModal(true);
  });
  modalSave.addEventListener('click', save);
}

function setKind(kind) {
  currentKind = kind;
  kindAdd.classList.toggle('on', kind === 'add');
  kindDeduct.classList.toggle('on', kind === 'deduct');
}

function stepValue(delta) {
  let v = parseInt(valInput.value, 10);
  if (isNaN(v)) v = 0;
  v = Math.max(1, v + delta);
  valInput.value = String(v);
}

export function openModal(items) {
  currentItems = items;
  currentKind = 'add';
  setKind('add');

  if (items.length === 1) {
    const b = items[0];
    modalTitle.textContent = b.name;
    const draft = state.drafts.get(b.item_id);
    if (draft) {
      setKind(draft.kind);
      valInput.value = String(draft.value || 1);
      reasonInput.value = draft.reason || '';
    } else {
      valInput.value = '1';
      reasonInput.value = '';
    }
  } else {
    modalTitle.textContent = '已选 ' + items.length + ' 人';
    valInput.value = '1';
    reasonInput.value = '';
  }
  hideReasonList();
  overlay.classList.add('show');
  setTimeout(() => valInput.focus(), 30);
}

export function closeModal(saveDraft) {
  if (saveDraft && currentItems.length === 1) {
    const itemId = currentItems[0].item_id;
    state.drafts.set(itemId, {
      kind: currentKind,
      value: parseInt(valInput.value, 10) || 1,
      reason: reasonInput.value.trim(),
    });
  }
  overlay.classList.remove('show');
  hideReasonList();
  currentItems = [];
  resetSaveBtn();
}

function resetSaveBtn() {
  modalSave.disabled = false;
  modalSave.textContent = '保存';
}

async function save() {
  const value = parseInt(valInput.value, 10);
  if (isNaN(value) || value < 1) { toast('请输入有效分值', true); return; }
  const reason = reasonInput.value.trim() || null;

  modalSave.disabled = true;
  modalSave.innerHTML = '<span class="spin"></span>保存中…';
  try {
    const body = {
      op: currentKind,
      items: currentItems.map(i => i.item_id),
      value,
      reason,
    };
    if (state.connId) body.conn_id = state.connId;
    await apiPost('/easycore/api/score/tables/' + state.tableId + '/ops', body);
    if (currentItems.length === 1) state.drafts.delete(currentItems[0].item_id);
    // 落库成功才进历史，写失败的理由不该出现在快速选择里
    if (reason) rememberReason(reason);
    closeModal(false);
    if (refreshFn) await refreshFn();
  } catch (e) {
    toast(e.message, true);
    resetSaveBtn();
  }
}

/* ---------- 理由历史（本地） ---------- */

function readReasonStore() {
  try {
    const raw = localStorage.getItem(REASON_KEY);
    if (!raw) return { items: [], seeded: false };
    const data = JSON.parse(raw);
    const raw_items = Array.isArray(data) ? data : (data && data.items);
    const items = (Array.isArray(raw_items) ? raw_items : [])
      .filter(r => r && typeof r.text === 'string' && r.text.trim())
      .map(r => ({
        text: String(r.text).trim(),
        count: Number(r.count) || 0,
        usedAt: Number(r.usedAt) || 0,
      }))
      .sort((a, b) => b.usedAt - a.usedAt)
      .slice(0, REASON_MAX);
    return { items, seeded: !!(data && data.seeded) };
  } catch (e) {
    // 隐私模式禁用 localStorage、或历史格式被改坏：退回空列表，不影响记分
    return { items: [], seeded: false };
  }
}

function writeReasonStore(store) {
  try {
    localStorage.setItem(REASON_KEY, JSON.stringify(store));
  } catch (e) {
    /* 存储不可用（隐私模式 / 配额满）：本次静默降级为内存内使用 */
  }
}

/* 记一条理由：存在则计数 +1 并顶到最前，不存在则插入 */
function rememberReason(text) {
  const t = String(text || '').trim();
  if (!t) return;
  const store = readReasonStore();
  const now = Date.now();
  const hit = store.items.find(r => r.text === t);
  if (hit) {
    hit.count += 1;
    hit.usedAt = now;
  } else {
    store.items.push({ text: t, count: 1, usedAt: now });
  }
  store.items.sort((a, b) => b.usedAt - a.usedAt);
  store.items = store.items.slice(0, REASON_MAX);
  store.seeded = true;
  writeReasonStore(store);
  renderReasonList();
}

function dropReason(text) {
  const store = readReasonStore();
  store.items = store.items.filter(r => r.text !== text);
  store.seeded = true;
  writeReasonStore(store);
  renderReasonList();
  // 删掉一条后窗高变化，贴着视口底部时要重新贴一次
  if (reasonHistory.classList.contains('show')) positionReasonPop();
}

function showReasonList() {
  renderReasonList();
  reasonHistory.classList.add('show');
  positionReasonPop();
}

function hideReasonList() {
  reasonHistory.classList.remove('show');
  overlay.classList.remove('has-reason-pop');
  overlay.style.removeProperty('--reason-pop-h');
}

/* 把悬浮窗放到模态框外侧：优先右侧，其次左侧；两边都放不下（窄屏）时
   退化为贴视口底部的面板，并把模态框整体上移让出位置，避免压住底部按钮。 */
function positionReasonPop() {
  const pop = reasonHistory;
  const rect = reasonInput.getBoundingClientRect();
  const modalEl = document.querySelector('.score-modal');
  const mrect = modalEl ? modalEl.getBoundingClientRect() : rect;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const GAP = 12;    // 与模态框之间的间距
  const EDGE = 10;   // 与视口边缘的最小留白
  const POP_W = 240;

  // 量尺寸时先藏起来，免得在旧位置闪一帧
  pop.style.visibility = 'hidden';
  pop.style.maxHeight = '';
  pop.style.width = POP_W + 'px';
  pop.style.left = '-9999px';
  pop.style.top = '-9999px';

  const roomRight = vw - mrect.right - GAP - EDGE;
  const roomLeft = mrect.left - GAP - EDGE;

  let side, left, top;
  if (roomRight >= POP_W) {
    side = 'right';
    left = mrect.right + GAP;
  } else if (roomLeft >= POP_W) {
    side = 'left';
    left = mrect.left - GAP - POP_W;
  } else {
    side = 'sheet';
    left = Math.max(EDGE, (vw - POP_W) / 2);
  }

  let ph = pop.offsetHeight;

  if (side === 'sheet') {
    pop.style.maxHeight = Math.max(120, Math.round(vh * 0.45)) + 'px';
    ph = pop.offsetHeight;
    top = vh - EDGE - ph;
    overlay.classList.add('has-reason-pop');
    overlay.style.setProperty('--reason-pop-h', (ph + EDGE * 2) + 'px');
  } else {
    overlay.classList.remove('has-reason-pop');
    overlay.style.removeProperty('--reason-pop-h');
    top = rect.top;   // 与理由输入框顶部对齐
    if (top + ph > vh - EDGE) top = vh - EDGE - ph;
    if (top < EDGE) top = EDGE;
  }

  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
  pop.style.visibility = '';
}

function renderReasonList() {
  const store = readReasonStore();
  const kw = reasonInput.value.trim().toLowerCase();
  const list = kw
    ? store.items.filter(r => r.text.toLowerCase().includes(kw))
    : store.items;

  reasonHistory.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'reason-head';
  const title = document.createElement('b');
  title.textContent = '历史理由';
  const tip = document.createElement('span');
  tip.textContent = '点击填入 · × 删除';
  head.appendChild(title);
  head.appendChild(tip);
  reasonHistory.appendChild(head);

  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'reason-item empty';
    empty.textContent = kw ? '没有匹配的历史理由' : '暂无历史理由，保存后自动记住';
    reasonHistory.appendChild(empty);
    return;
  }

  list.forEach(r => {
    const item = document.createElement('div');
    item.className = 'reason-item';

    const txt = document.createElement('span');
    txt.className = 'ri-text';
    txt.textContent = r.text;
    txt.title = r.text;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ri-del';
    del.title = '从历史中删除';
    del.textContent = '×';

    /* 用 mousedown + preventDefault：点击条目时输入框不失焦，
       也就不会因重新聚焦把列表又弹回来 */
    item.addEventListener('mousedown', (e) => {
      if (e.target === del) return;
      e.preventDefault();
      reasonInput.value = r.text;
      hideReasonList();
    });
    del.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropReason(r.text);
    });

    item.appendChild(txt);
    item.appendChild(del);
    reasonHistory.appendChild(item);
  });
}

/* 首次使用（本地还没存过）时，把服务端已有的账号级理由灌成本地种子，
   避免老用户升级后历史全丢；之后一律以本地为准，不再请求。 */
async function seedReasonsFromServer() {
  const store = readReasonStore();
  if (store.seeded || store.items.length) return;
  try {
    const data = await apiGet('/easycore/api/score/reasons');
    const list = data.reasons || [];
    // 请求期间用户可能已经自己保存过理由，再灌种子会覆盖本地，重读一次确认
    const cur = readReasonStore();
    if (cur.seeded || cur.items.length) return;
    const now = Date.now();
    const items = list
      .filter(r => r && typeof r.text === 'string' && r.text.trim())
      .map((r, i) => ({
        text: String(r.text).trim(),
        count: Number(r.use_count) || 0,
        usedAt: now - i,   // 保持服务端返回的先后顺序
      }))
      .slice(0, REASON_MAX);
    writeReasonStore({ items, seeded: true });
    if (reasonHistory.classList.contains('show')) renderReasonList();
  } catch (e) {
    /* 拉不到种子（未登录 / 离线）就只用本地，无需提示 */
  }
}
