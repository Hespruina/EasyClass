/*
 * 红框叠加层。
 *
 * 用法：
 *   var overlay = TcOverlay.create(imgEl, canvasEl);
 *   overlay.setData(boxes, naturalWidth, naturalHeight);
 *
 * 关键点：
 * - canvas 的 CSS 尺寸始终等于 img 的实际渲染尺寸，内部按 devicePixelRatio 放大，
 *   这样高清屏上的 2px 红线不会被拉糊；
 * - 图片加载、容器尺寸变化（窗口缩放 / 移动端转屏）、主题切换都会重绘；
 * - 红框颜色从 CSS 令牌 --s-danger 读取，不在 JS 里硬编码。
 */
window.TcOverlay = (function () {
    'use strict';

    function create(img, canvas) {
        var boxes = [];
        var natural = { w: 0, h: 0 };
        var ro = null;
        var raf = 0;

        function color() {
            var value = getComputedStyle(document.documentElement)
                .getPropertyValue('--s-danger').trim();
            return value || '#ff6b6b';
        }

        function redraw() {
            if (raf) {
                cancelAnimationFrame(raf);
                raf = 0;
            }
            if (!img || !img.complete || !img.naturalWidth) {
                return;
            }
            var rect = img.getBoundingClientRect();
            if (rect.width < 1 || rect.height < 1) {
                return;
            }
            var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
            canvas.style.width = rect.width + 'px';
            canvas.style.height = rect.height + 'px';
            canvas.width = Math.round(rect.width * dpr);
            canvas.height = Math.round(rect.height * dpr);

            var ctx = canvas.getContext('2d');
            if (!ctx) {
                return;
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, rect.width, rect.height);
            if (!boxes.length) {
                return;
            }

            var nw = natural.w || img.naturalWidth;
            var nh = natural.h || img.naturalHeight;
            var sx = rect.width / nw;
            var sy = rect.height / nh;

            ctx.strokeStyle = color();
            ctx.lineWidth = boxes.length > 500 ? 1.2 : 1.8;
            for (var i = 0; i < boxes.length; i += 1) {
                var b = boxes[i];
                var x = b.x * sx;
                var y = b.y * sy;
                var w = Math.max(1, b.w * sx);
                var h = Math.max(1, b.h * sy);
                ctx.strokeRect(x + 0.5, y + 0.5, w, h);
            }
        }

        function schedule() {
            if (raf) {
                return;
            }
            raf = requestAnimationFrame(function () {
                raf = 0;
                redraw();
            });
        }

        img.addEventListener('load', redraw);

        if (window.ResizeObserver) {
            ro = new ResizeObserver(schedule);
            ro.observe(img);
        }
        window.addEventListener('resize', schedule);

        if (window.MutationObserver) {
            new MutationObserver(schedule).observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme']
            });
        }

        return {
            setData: function (nextBoxes, width, height) {
                boxes = nextBoxes || [];
                natural = { w: width || 0, h: height || 0 };
                schedule();
            },
            clear: function () {
                boxes = [];
                natural = { w: 0, h: 0 };
                schedule();
            },
            redraw: schedule,
            destroy: function () {
                if (ro) {
                    ro.disconnect();
                    ro = null;
                }
                window.removeEventListener('resize', schedule);
                img.removeEventListener('load', redraw);
            }
        };
    }

    return { create: create };
})();
