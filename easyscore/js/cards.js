// 易积分 · 学生卡片渲染 + 拼音索引条 + 搜索 + 批量多选
import { state } from './state.js';
import { cmpName, pinyinLetterOf, nameInitials, PINYIN_LETTERS } from './pinyin.js';
import { openModal } from './modal.js';
import { toast } from './ui.js';

let cardsContainer, alphaIndex, searchInput, operateBody, sortSwitch;

// 与 state.js 里的 SORT_KEY 保持一致（那边负责首屏读取，这边负责写回）
const SORT_KEY = 'easyscore.sortMode';

// 用户选过的排序方式。和 state.sortMode 分开记：数据还没到位（分组没拉到）
// 时 state.sortMode 会临时落回 'name'，但偏好要留着，绑定到位后能自动回到「按小组」。
let preferredMode = state.sortMode;

export function initCards(refs) {
  cardsContainer = refs.cardsContainer;
  alphaIndex = refs.alphaIndex;
  searchInput = refs.searchInput;
  operateBody = refs.operateBody;
  sortSwitch = refs.sortSwitch || null;
  buildAlphaIndex();
  if (sortSwitch) {
    sortSwitch.addEventListener('click', (e) => {
      const btn = e.target.closest('.sort-btn');
      if (!btn || btn.disabled) return;
      setSortMode(btn.dataset.mode);
    });
  }
  searchInput.addEventListener('input', () => { applyFilter(); updateAlphaIndex(); });
  syncSortUI();
}

/* 排序方式切换：没有分组数据时「按小组」按钮禁用，点也切不过去
   （绑小组包之前切过去只会看到一个和名字模式一模一样的列表）。 */
export function setSortMode(mode) {
  const next = mode === 'group' && state.groups.length ? 'group' : 'name';
  if (preferredMode === next) { syncSortUI(); return; }
  preferredMode = next;
  try { localStorage.setItem(SORT_KEY, next); } catch (e) { /* 隐私模式忽略 */ }
  syncSortUI();
  renderCards();
}

/* 让切换按钮 / 字母索引条与 state 保持一致。
   state.sortMode 由「偏好 + 当前有没有分组数据」共同决定：
   分组没了（解绑、拉取失败）就落回名字排序，但偏好不改写 ——
   重新绑定上之后，上次选的「按小组」自然回来。 */
export function syncSortUI() {
  state.sortMode = (preferredMode === 'group' && state.groups.length) ? 'group' : 'name';
  const bound = state.groups.length > 0;
  if (sortSwitch) {
    [...sortSwitch.querySelectorAll('.sort-btn')].forEach(btn => {
      const isGroup = btn.dataset.mode === 'group';
      btn.classList.toggle('active', btn.dataset.mode === state.sortMode);
      btn.disabled = isGroup && !bound;
      btn.title = isGroup
        ? (bound ? '按小组包分组展示学生' : '请先在 EasyCore 控制台为这张积分表绑定小组包')
        : '按姓名拼音展示学生';
    });
  }
  if (alphaIndex) alphaIndex.style.display = state.sortMode === 'group' ? 'none' : '';
  document.body.classList.toggle('sort-by-group', state.sortMode === 'group');
}

function genderClass(g) {
  return g === 'male' ? 'male' : (g === 'female' ? 'female' : 'neutral');
}

function createCard(b) {
  const card = document.createElement('div');
  card.className = 'student-card';
  card.dataset.itemId = String(b.item_id);
  card.dataset.name = b.name;
  card.dataset.gender = b.gender || '';

  const avatar = document.createElement('div');
  avatar.className = 's-avatar ' + genderClass(b.gender);
  avatar.textContent = (b.name || '?').charAt(0);

  const name = document.createElement('div');
  name.className = 's-name';
  name.textContent = b.name;

  const score = document.createElement('div');
  score.className = 's-score';
  score.innerHTML = scoreMarkup(b);

  card.appendChild(avatar);
  card.appendChild(name);
  card.appendChild(score);

  if (state.selectedItems.has(b.item_id)) card.classList.add('batch-selected');
  card.addEventListener('click', () => onCardClick(b, card));
  return card;
}

/* 卡片右侧分数：
 * - 默认两池分列（+加分 / −扣分）；
 * - 「直接抵消」模式下两池不会同时有值，只显示有值的那个，两边都空则显示 0。 */
function scoreMarkup(b) {
  const add = b.add_score || 0;
  const deduct = b.deduct_score || 0;
  if (!state.directOffset) {
    return '<span class="pos">+' + add + '</span><span class="neg">−' + deduct + '</span>';
  }
  const net = add - deduct;
  if (net > 0) return '<span class="pos">+' + net + '</span>';
  if (net < 0) return '<span class="neg">−' + (-net) + '</span>';
  return '<span class="zero">0</span>';
}

function onCardClick(b, card) {
  if (state.batchMode) {
    toggleSelect(b, card);
  } else {
    openModal([b]);
  }
}

function toggleSelect(b, card) {
  if (state.selectedItems.has(b.item_id)) {
    state.selectedItems.delete(b.item_id);
    card.classList.remove('batch-selected');
  } else {
    state.selectedItems.add(b.item_id);
    card.classList.add('batch-selected');
  }
  updateBatchCount();
}

export function renderCards() {
  cardsContainer.innerHTML = '';
  if (state.sortMode === 'group' && state.groups.length) renderGrouped();
  else renderAlphabetical();
  applyFilter();
}

/* 默认视图：按拼音首字母分桶（A/B/C…），桶内按拼音姓名排 */
function renderAlphabetical() {
  const sorted = [...state.balances].sort((a, b) => cmpName(a.name, b.name));
  let lastLetter = null;
  sorted.forEach(b => {
    const letter = pinyinLetterOf(b.name) || '#';
    if (letter !== lastLetter) {
      const head = document.createElement('div');
      head.className = 'name-group-head';
      head.dataset.letter = letter;
      head.textContent = letter;
      cardsContainer.appendChild(head);
      lastLetter = letter;
    }
    cardsContainer.appendChild(createCard(b));
  });
}

/* 按小组视图：分组顺序 = 小组包里小组的顺序，组内仍按拼音姓名排；
   不在任何小组里的学生收到末尾的「未分组」，避免有人凭空消失。 */
function renderGrouped() {
  const sorted = [...state.balances].sort((a, b) => cmpName(a.name, b.name));
  const groupOf = new Map();
  state.groups.forEach((g, i) => {
    (g.members || []).forEach(n => { if (!groupOf.has(n)) groupOf.set(n, i); });
  });
  const buckets = state.groups.map(() => []);
  const rest = [];
  sorted.forEach(b => {
    const gi = groupOf.has(b.name) ? groupOf.get(b.name) : -1;
    if (gi >= 0) buckets[gi].push(b);
    else rest.push(b);
  });
  state.groups.forEach((g, i) => {
    if (!buckets[i].length) return;
    cardsContainer.appendChild(createGroupHead(g.name || '未命名小组', buckets[i].length));
    buckets[i].forEach(b => cardsContainer.appendChild(createCard(b)));
  });
  if (rest.length) {
    cardsContainer.appendChild(createGroupHead('未分组', rest.length));
    rest.forEach(b => cardsContainer.appendChild(createCard(b)));
  }
}

function createGroupHead(text, count) {
  const head = document.createElement('div');
  head.className = 'name-group-head group-head';
  const name = document.createElement('span');
  name.className = 'gh-name';
  name.textContent = text;
  const line = document.createElement('span');
  line.className = 'gh-line';
  const countEl = document.createElement('span');
  countEl.className = 'gh-count';
  countEl.textContent = count + ' 人';
  head.appendChild(name);
  head.appendChild(line);
  head.appendChild(countEl);
  return head;
}

function applyFilter() {
  const q = searchInput.value.trim().toLowerCase();
  const qInitials = q.toUpperCase().replace(/[^A-Z]/g, '');
  cardsContainer.querySelectorAll('.student-card').forEach(c => {
    const name = c.dataset.name || '';
    let hit = !q || name.toLowerCase().includes(q);
    if (!hit && qInitials) hit = nameInitials(name).includes(qInitials);
    c.style.display = hit ? '' : 'none';
  });
  refreshGroupHeads();
}

function refreshGroupHeads() {
  cardsContainer.querySelectorAll('.name-group-head').forEach(head => {
    let node = head.nextElementSibling, hasVisible = false;
    while (node && !node.classList.contains('name-group-head')) {
      if (node.classList.contains('student-card') && node.style.display !== 'none') {
        hasVisible = true;
        break;
      }
      node = node.nextElementSibling;
    }
    head.style.display = hasVisible ? '' : 'none';
  });
}

function buildAlphaIndex() {
  PINYIN_LETTERS.split('').forEach(letter => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'alpha-letter';
    btn.textContent = letter;
    btn.dataset.letter = letter;
    btn.addEventListener('click', () => scrollToLetter(letter));
    alphaIndex.appendChild(btn);
  });
  initDock();
}

function updateAlphaIndex() {
  if (state.sortMode === 'group') return;   // 分组视图下字母条整体隐藏
  const present = new Set();
  cardsContainer.querySelectorAll('.student-card').forEach(c => {
    if (c.style.display === 'none') return;
    const letter = pinyinLetterOf(c.dataset.name);
    if (letter) present.add(letter);
  });
  const searching = !!searchInput.value.trim();
  alphaIndex.querySelectorAll('.alpha-letter').forEach(btn => {
    btn.disabled = searching || !present.has(btn.dataset.letter);
  });
}

let highlightTimer = null;
function scrollToLetter(letter) {
  const matches = [...cardsContainer.querySelectorAll('.student-card')]
    .filter(c => c.style.display !== 'none' && pinyinLetterOf(c.dataset.name) === letter);
  if (!matches.length) return;
  highlightCards(matches);
  operateBody.scrollTo({
    top: operateBody.scrollTop + matches[0].getBoundingClientRect().top
         - operateBody.getBoundingClientRect().top - 14,
    behavior: 'smooth',
  });
}

function highlightCards(cards) {
  cardsContainer.querySelectorAll('.student-card.letter-highlight')
    .forEach(c => c.classList.remove('letter-highlight'));
  if (highlightTimer) clearTimeout(highlightTimer);
  cards.forEach(c => c.classList.add('letter-highlight'));
  highlightTimer = setTimeout(() => {
    cards.forEach(c => c.classList.remove('letter-highlight'));
    highlightTimer = null;
  }, 1500);
}

/* 字母条 Dock 放大（复刻云名单编辑器） */
const DOCK = { max: 1.85, radius: 120 };
const dockReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function initDock() {
  if (dockReducedMotion) return;
  alphaIndex.addEventListener('mousemove', (e) => magnifyDock(e));
  alphaIndex.addEventListener('mouseleave', () => {
    alphaIndex.classList.remove('is-magnifying');
    [...alphaIndex.children].forEach(l => (l.style.transform = ''));
  });
}
function magnifyDock(event) {
  if (dockReducedMotion) return;
  const letters = [...alphaIndex.children];
  if (!letters.length) return;
  const pointerY = event.clientY - alphaIndex.getBoundingClientRect().top;
  const centers = letters.map(n => n.offsetTop + n.offsetHeight / 2);
  const heights = letters.map(n => n.offsetHeight);
  const gap = centers.length > 1 ? centers[1] - centers[0] - (heights[0] + heights[1]) / 2 : 0;
  const scales = centers.map(center => {
    const d = Math.abs(pointerY - center);
    if (d >= DOCK.radius) return 1;
    const f = 1 - d / DOCK.radius;
    return 1 + (DOCK.max - 1) * f * f;
  });
  const raw = [];
  let cursor = 0;
  for (let i = 0; i < letters.length; i++) {
    const size = heights[i] * scales[i];
    raw.push(cursor + size / 2);
    cursor += size + gap;
  }
  let ws = 0, weighted = 0;
  scales.forEach((s, i) => { const w = (s - 1) ** 2; ws += w; weighted += w * raw[i]; });
  const offset = ws > 1e-6 ? pointerY - weighted / ws : 0;
  alphaIndex.classList.add('is-magnifying');
  letters.forEach((n, i) => {
    const shift = raw[i] + offset - centers[i];
    n.style.transform = 'translateY(' + shift.toFixed(2) + 'px) scale(' + scales[i].toFixed(3) + ')';
  });
}

/* ============ 批量多选 ============ */
export function setBatchMode(on) {
  state.batchMode = on;
  if (!on) {
    state.selectedItems.clear();
    cardsContainer.querySelectorAll('.student-card').forEach(c => c.classList.remove('batch-selected'));
  }
  document.body.classList.toggle('batch-mode', on);
  updateBatchCount();
}

export function getSelectedItemIds() {
  return [...state.selectedItems];
}

function updateBatchCount() {
  const el = document.getElementById('btCount');
  if (el) el.textContent = '已选 ' + state.selectedItems.size + ' 人';
}
