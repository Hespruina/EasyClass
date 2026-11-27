/* ==========================================================================
 * 易排座 · 导出座位表图片
 *   · 纸张：A4 / A3 / A5 / Letter（150dpi 出图）
 *   · 方向：自动（按座位整体形状判）/ 竖版 / 横版
 *   · 横版且横向尚有余量：座位框拉成横向长方形，姓名能写更大
 * ========================================================================== */

import {
  EXPORT_DPI, EXPORT_FONT, EXPORT_PAPERS, SEAT, chart, clamp, groups, nameBySeatId,
  seatFlying, seats
} from './state.js';
import { toast } from './ui.js';

  /* ==================== 导出参数 ==================== */

  const OPT_KEY = 'easyseats.export.opts';   // 上次选的方向 / 纸张
  const ORIENTS = ['auto', 'portrait', 'landscape'];
  const LANDSCAPE_RATIO = 1.25;   // 自动模式：内容宽度 > 高度的 1.25 倍就用横版
  const MIN_ASPECT = 1.08;        // 横版下座位框「宽 ÷ 高」低于此值就不值得改形状
  const MAX_ASPECT = 3.0;         // 座位框宽高比上限：再窄高的内容也不拉成一条
  const K_MAX_FACTOR = 6;         // 缩放比上限（× base）：防止两三个座位被放大到整页
  const CARD_GAP = 0.028;         // 横向卡片之间的空隙（相对卡宽），铺满时也留一点缝
  const INSET_Y = 12;             // 纵向最小呼吸位（× base），防内容贴住分割线 / 页脚

  // 圆角矩形路径（兼容不支持 ctx.roundRect 的浏览器）
  export function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y,     x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x,     y + h, rr);
    ctx.arcTo(x,     y + h, x,     y,     rr);
    ctx.arcTo(x,     y,     x + w, y,     rr);
    ctx.closePath();
  }

  // 在座位框里绘制姓名
  //   · 单行放得下就单行 —— 四个字的名字不再被拆成 3+1，左右也不会空一大截
  //   · 实在放不下（超过 6 字）才折行，且行内均分（7 字 = 3+2+2，不是 6+1）
  //   · 字号直接由「可用宽 ÷ 字数」和「可用高 ÷ 行数」解出来，不再逐步试缩
  const CHAR_W = 1.04;   // 单个汉字的横向占位（1em + 4% 字距）
  const LINE_H = 1.16;   // 行高 / 字号

  export function drawSeatName(ctx, text, cx, cy, boxW, boxH) {
    const maxW = boxW * 0.94;     // 左右各留 3%，几乎贴边
    const maxH = boxH * 0.88;
    const n = Math.max(1, text.length);

    // 单行方案；字号太小时才考虑折行（阈值：可用高的 20%）
    let lines = [text];
    let fs = Math.min(maxW / (n * CHAR_W), maxH / LINE_H);

    if (fs < Math.max(6, maxH * 0.2)) {
      // 折行：枚举行数，取字号最大的那个；行内长度尽量均分
      let best = null;
      for (let L = 2; L <= n; L++) {
        const perLine = Math.ceil(n / L);
        const f = Math.min(maxW / (perLine * CHAR_W), maxH / (L * LINE_H));
        if (!best || f > best.fs + 0.01) best = { fs: f, perLine };
      }
      fs = Math.max(6, best.fs);

      const rows = Math.ceil(n / best.perLine);
      const shortLen = Math.floor(n / rows);
      const longRows = n - shortLen * rows;   // 前 longRows 行各多一个字
      let idx = 0;
      lines = [];
      for (let r = 0; r < rows; r++) {
        const len = shortLen + (r < longRows ? 1 : 0);
        lines.push(text.slice(idx, idx + len));
        idx += len;
      }
    }

    const lineH = fs * LINE_H;
    const startY = cy - (lines.length * lineH) / 2 + lineH / 2;

    ctx.save();
    ctx.font = '600 ' + fs.toFixed(2) + 'px ' + EXPORT_FONT;
    ctx.fillStyle = '#1b1f24';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((ln, i) => ctx.fillText(ln, cx, startY + i * lineH));
    ctx.restore();
  }

  /* ================================================================
   *  版面规划：纸张 + 方向 → 像素尺寸、缩放比、座位框尺寸
   *  X / Y 用各自的比例（kx / ky）：
   *    · 竖版或不拉伸时 kx === ky，座位仍是正方形；
   *    · 横版且宽度还有富余时 kx > ky，座位天然变成横向长方形 ——
   *      所有坐标在 X 方向等比放大，列间距同步放大，因此绝不会重叠。
   * ================================================================ */
  export function planExport(orient, paperKey) {
    // ---- 座位整体包围盒 ----
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    seats.forEach(s => {
      minX = Math.min(minX, s.x);
      minY = Math.min(minY, s.y);
      maxX = Math.max(maxX, s.x + SEAT);
      maxY = Math.max(maxY, s.y + SEAT);
    });
    if (!isFinite(minX)) { minX = 0; minY = 0; maxX = SEAT; maxY = SEAT; }
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);

    // ---- 方向 ----
    const landscape = orient === 'landscape' ? true
                    : orient === 'portrait'  ? false
                    : bw > bh * LANDSCAPE_RATIO;

    // ---- 纸张 → 像素 ----
    const key = Object.prototype.hasOwnProperty.call(EXPORT_PAPERS, paperKey) ? paperKey : 'A4';
    const paper = EXPORT_PAPERS[key];
    const W = Math.round((landscape ? paper.long  : paper.short) / 25.4 * EXPORT_DPI);
    const H = Math.round((landscape ? paper.short : paper.long ) / 25.4 * EXPORT_DPI);
    const base = Math.min(W, H) / 1240;              // 相对 A4 的尺寸比例（字号 / 间距随之缩放）

    const margin = Math.round(W * 0.055);            // 页面四周留白
    const titleH = Math.round(Math.min(H * 0.11, 150 * base));  // 顶部标题区高度
    const insetY = Math.round(INSET_Y * base);       // 纵向呼吸位（横向直接用页边距，好铺满）

    const contentX = margin;
    const contentY = margin + titleH;
    const contentW = W - margin * 2;
    const contentH = H - contentY - margin;

    // ---- 缩放比 ----
    // 横向不再额外缩进：横版要的是「尽量铺满」，留白交给页边距
    const kxMax = Math.max(0.01, contentW / bw);
    const kyMax = Math.max(0.01, (contentH - insetY * 2) / bh);
    const k = clamp(Math.min(kxMax, kyMax), 0.02, K_MAX_FACTOR * base);

    let kx = k, ky = k;
    if (landscape) {
      // 横版：高度吃满后宽度还有富余，就把余量全部吃掉 → 座位框变横向长方形。
      // 用 kxMax 铺满版心，只用宽高比上限兜底，避免极窄高的内容被拉成一条。
      const wantX = Math.min(kxMax, k * MAX_ASPECT);
      if (wantX >= k * MIN_ASPECT) kx = wantX;
    }

    return {
      orient, paperKey: key, paper, landscape,
      W, H, base, margin, titleH, insetY,
      contentX, contentY, contentW, contentH,
      minX, minY, bw, bh, k, kx, ky,
      stretched: kx > ky * 1.001,
      seatW: SEAT * kx, seatH: SEAT * ky,
      drawW: bw * kx, drawH: bh * ky
    };
  }

  // 把座位表画到一张离屏 canvas 上，返回该 canvas
  export function renderSeatChartCanvas(plan) {
    const P = plan || planExport('auto', 'A4');

    const cv = document.createElement('canvas');
    cv.width = P.W;
    cv.height = P.H;
    const ctx = cv.getContext('2d');

    // 纯白底
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, P.W, P.H);

    // ---- 坐标换算（内容在版心内居中；X / Y 各自的比例） ----
    const originX = P.contentX + (P.contentW - P.drawW) / 2 - P.minX * P.kx;
    const originY = P.contentY + (P.contentH - P.drawH) / 2 - P.minY * P.ky;
    const tx = x => originX + x * P.kx;
    const ty = y => originY + y * P.ky;
    const seatW = P.seatW, seatH = P.seatH;

    // 横向卡片之间的空隙（只在拉伸成宽矩形时开，方形座位仍紧贴）
    const gapX = P.stretched ? seatW * CARD_GAP : 0;
    const cardW = seatW - gapX;
    const padUnit = Math.min(seatW, seatH);

    // ---- 小组虚线框（画在座位下层，浅色不抢眼） ----
    groups.forEach(g => {
      const members = seats.filter(s => s.groupId === g.id);
      if (!members.length) return;

      let gx1 = Infinity, gy1 = Infinity, gx2 = -Infinity, gy2 = -Infinity;
      members.forEach(s => {
        gx1 = Math.min(gx1, tx(s.x));
        gy1 = Math.min(gy1, ty(s.y));
        gx2 = Math.max(gx2, tx(s.x) + seatW);
        gy2 = Math.max(gy2, ty(s.y) + seatH);
      });

      const p = Math.max(5, padUnit * 0.16);
      const x = gx1 - p, y = gy1 - p, w = gx2 - gx1 + p * 2, h = gy2 - gy1 + p * 2;

      ctx.save();
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = g.color;
      ctx.lineWidth = Math.max(1.5, padUnit * 0.028);
      ctx.setLineDash([Math.max(5, padUnit * 0.13), Math.max(4, padUnit * 0.09)]);
      roundRectPath(ctx, x, y, w, h, Math.max(6, padUnit * 0.14));
      ctx.stroke();
      ctx.restore();

      // 组名标签：贴在框的左上角
      const fs = Math.max(10, padUnit * 0.2);
      ctx.save();
      ctx.font = '600 ' + fs.toFixed(2) + 'px ' + EXPORT_FONT;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(g.name).width;
      const lw = tw + fs * 1.3;
      const lh = fs * 1.75;
      ctx.fillStyle = g.color;
      roundRectPath(ctx, x, y - lh / 2, lw, lh, lh / 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(g.name, x + fs * 0.65, y + 1);
      ctx.restore();
    });

    // ---- 座位与姓名 ----
    const radius = Math.max(3, Math.min(cardW, seatH) * 0.12);

    seats.forEach(s => {
      const x = tx(s.x) + gapX / 2;
      const y = ty(s.y);
      const name = nameBySeatId.get(s.id) || '';

      ctx.save();
      roundRectPath(ctx, x, y, cardW, seatH, radius);
      if (name) {
        // 有人的座位：白底 + 实线描边
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = Math.max(1.2, padUnit * 0.028);
        ctx.strokeStyle = '#c3c8d0';
        ctx.stroke();
      } else {
        // 空座：极浅灰底 + 虚线描边
        ctx.fillStyle = '#f6f7f9';
        ctx.fill();
        ctx.lineWidth = Math.max(1, padUnit * 0.022);
        ctx.strokeStyle = '#e4e7ec';
        ctx.setLineDash([Math.max(4, padUnit * 0.08), Math.max(3, padUnit * 0.06)]);
        ctx.stroke();
      }
      ctx.restore();

      if (name) {
        drawSeatName(ctx, name, x + cardW / 2, y + seatH / 2, cardW, seatH);
      } else {
        // 空座中央一条短横线
        const half = cardW * 0.13;
        ctx.save();
        ctx.strokeStyle = '#d8dce2';
        ctx.lineWidth = Math.max(1.4, padUnit * 0.035);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x + cardW / 2 - half, y + seatH / 2);
        ctx.lineTo(x + cardW / 2 + half, y + seatH / 2);
        ctx.stroke();
        ctx.restore();
      }
    });

    // ---- 页眉标题 / 页脚 ----
    const title = (chart && chart.name) ? chart.name : '座位表';
    const now = new Date();
    const arranged = seats.filter(s => nameBySeatId.get(s.id)).length;
    const emptyCount = seats.length - arranged;
    const subtitle = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日'
      + ' · 共 ' + seats.length + ' 个座位 · 已排座 ' + arranged + ' 人'
      + (emptyCount > 0 ? ' · 空座 ' + emptyCount + ' 个' : '');

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const tSize = Math.max(24, Math.min(96, 36 * P.base));
    ctx.fillStyle = '#15181c';
    ctx.font = '600 ' + tSize.toFixed(2) + 'px ' + EXPORT_FONT;
    ctx.fillText(title, P.W / 2, P.margin + tSize * 0.85, P.W - P.margin * 2);

    const sSize = Math.max(14, Math.min(42, 20 * P.base));
    ctx.fillStyle = '#8d939c';
    ctx.font = '400 ' + sSize.toFixed(2) + 'px ' + EXPORT_FONT;
    ctx.fillText(subtitle, P.W / 2, P.margin + tSize * 0.85 + sSize * 2.1, P.W - P.margin * 2);

    // 标题下的细分割线
    ctx.strokeStyle = '#edeff2';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(P.margin, P.contentY - Math.round(16 * P.base));
    ctx.lineTo(P.W - P.margin, P.contentY - Math.round(16 * P.base));
    ctx.stroke();

    // 页脚
    ctx.fillStyle = '#c9ced5';
    ctx.font = '400 ' + Math.max(12, Math.round(16 * P.base)) + 'px ' + EXPORT_FONT;
    ctx.fillText('易排座 · easyclass.zhrhello.top', P.W / 2, P.H - P.margin * 0.55);
    ctx.restore();

    return cv;
  }

  export function safeFileName(name) {
    return String(name).replace(/[\\/:*?"<>|\r\n\t]+/g, '_').slice(0, 80);
  }

  // 真正出图并触发下载；成功返回 true，失败已 toast，返回 false
  export async function exportSeatImage(plan) {
    if (!seats.length) { toast('当前没有座位可以导出', true); return false; }
    if (seatFlying) { toast('正在换座动画中，请稍后再导出', true); return false; }

    try {
      // 等中文字体就绪（最多等 800ms），否则可能用默认字体绘制
      await Promise.race([
        (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve(),
        new Promise(r => setTimeout(r, 800))
      ]);

      const cv = renderSeatChartCanvas(plan);
      const blob = await new Promise(resolve => cv.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('图片生成失败，请重试');

      const dirTag = plan ? (plan.landscape ? '横版' : '竖版') : '';
      const paperTag = plan ? plan.paperKey : '';
      const suffix = (paperTag || dirTag) ? '-' + paperTag + dirTag : '';

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeFileName(((chart && chart.name) ? chart.name : '座位表') + '-座位表' + suffix + '.png');
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      toast(plan ? '已导出 ' + paperTag + ' ' + dirTag + ' 座位表图片' : '已导出座位表图片');
      return true;
    } catch (err) {
      toast((err && err.message) ? err.message : '导出失败，请重试', true);
      return false;
    }
  }

  /* ================================================================
   *  导出选项面板：方向（自动 / 竖版 / 横版）× 纸张（A4 / A3 / A5 / Letter）
   *  单例 DOM，首次点击「导出图片」时创建，之后复用（保留上次选择）。
   * ================================================================ */

  let dlg = null;        // 面板根节点
  let dlgState = null;   // { orient, paper }
  let dlgPlan = null;    // 当前选项对应的版面规划

  function readOpts() {
    const o = { orient: 'auto', paper: 'A4' };
    try {
      const raw = localStorage.getItem(OPT_KEY);
      if (raw) {
        const p = JSON.parse(raw) || {};
        if (ORIENTS.indexOf(p.orient) >= 0) o.orient = p.orient;
        if (Object.prototype.hasOwnProperty.call(EXPORT_PAPERS, p.paper)) o.paper = p.paper;
      }
    } catch (e) { /* 隐私模式 / 存储被禁：用默认值即可 */ }
    return o;
  }

  function writeOpts(o) {
    try { localStorage.setItem(OPT_KEY, JSON.stringify(o)); } catch (e) { /* 忽略 */ }
  }

  function buildDialog() {
    const mask = document.createElement('div');
    mask.className = 'exp-mask';
    mask.innerHTML = ''
      + '<div class="exp-card" role="dialog" aria-modal="true" aria-label="导出座位表图片">'
      +   '<div class="exp-head">'
      +     '<span class="exp-title">导出座位表图片</span>'
      +     '<button class="exp-close" type="button" aria-label="关闭">&times;</button>'
      +   '</div>'
      +   '<div class="exp-row">'
      +     '<span class="exp-k">方向</span>'
      +     '<div class="exp-chips" data-key="orient">'
      +       '<button class="exp-chip" type="button" data-value="auto">自动</button>'
      +       '<button class="exp-chip" type="button" data-value="portrait">竖版</button>'
      +       '<button class="exp-chip" type="button" data-value="landscape">横版</button>'
      +     '</div>'
      +   '</div>'
      +   '<div class="exp-row">'
      +     '<span class="exp-k">纸张</span>'
      +     '<div class="exp-chips" data-key="paper">'
      +       Object.keys(EXPORT_PAPERS).map(k =>
                '<button class="exp-chip" type="button" data-value="' + k + '">'
                + EXPORT_PAPERS[k].label + '</button>').join('')
      +     '</div>'
      +   '</div>'
      +   '<div class="exp-hint"></div>'
      +   '<div class="exp-foot">'
      +     '<button class="exp-btn cancel" type="button">取消</button>'
      +     '<button class="exp-btn primary go" type="button">导出图片</button>'
      +   '</div>'
      + '</div>';

    document.body.appendChild(mask);

    mask.addEventListener('mousedown', e => { if (e.target === mask) closeExportDialog(); });
    mask.querySelector('.exp-close').addEventListener('click', closeExportDialog);
    mask.querySelector('.exp-btn.cancel').addEventListener('click', closeExportDialog);
    mask.querySelector('.exp-btn.go').addEventListener('click', onConfirm);

    mask.querySelectorAll('.exp-chips').forEach(box => {
      box.addEventListener('click', e => {
        const chip = e.target.closest('.exp-chip');
        if (!chip) return;
        dlgState[box.dataset.key] = chip.dataset.value;
        writeOpts(dlgState);
        syncDialog();
      });
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && dlg && dlg.classList.contains('show')) {
        e.preventDefault();
        closeExportDialog();
      }
    });

    return mask;
  }

  // 按当前选项刷新选中态与摘要
  function syncDialog() {
    dlg.querySelectorAll('.exp-chips').forEach(box => {
      const key = box.dataset.key;
      box.querySelectorAll('.exp-chip').forEach(c => {
        c.classList.toggle('on', c.dataset.value === dlgState[key]);
      });
    });

    const plan = planExport(dlgState.orient, dlgState.paper);
    dlgPlan = plan;

    const p = plan.paper;
    const mm = plan.landscape ? p.long + '×' + p.short : p.short + '×' + p.long;
    const dir = plan.landscape ? '横版' : '竖版';
    const shape = plan.stretched
      ? ' · 座位框横向加宽 ' + (plan.kx / plan.ky).toFixed(2) + ' 倍（姓名更大）'
      : ' · 座位框保持方形';

    dlg.querySelector('.exp-hint').textContent =
      plan.paperKey + ' ' + dir + ' · ' + mm + 'mm · ' + plan.W + '×' + plan.H + 'px' + shape;
  }

  async function onConfirm() {
    const goBtn = dlg.querySelector('.exp-btn.go');
    const label = goBtn.textContent;
    goBtn.disabled = true;
    goBtn.textContent = '生成中…';
    try {
      const ok = await exportSeatImage(dlgPlan || planExport(dlgState.orient, dlgState.paper));
      if (ok) closeExportDialog();
    } finally {
      goBtn.disabled = false;
      goBtn.textContent = label;
    }
  }

  export function openExportDialog() {
    if (!seats.length) { toast('当前没有座位可以导出', true); return; }
    if (seatFlying) { toast('正在换座动画中，请稍后再导出', true); return; }

    if (!dlg) dlg = buildDialog();
    dlgState = readOpts();
    syncDialog();
    dlg.classList.add('show');
  }

  export function closeExportDialog() {
    if (dlg) dlg.classList.remove('show');
  }
