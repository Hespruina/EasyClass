/*
 * 二次编辑：拍照 / 选图之后、开始识别之前的确认步骤。
 *
 * 一、方向
 * 手机浏览器把摄像头画面按传感器原始方向交给 canvas，竖着拿手机拍到的帧往往
 * 是横的。这里先判断一次方向：
 *   1. 陀螺仪（deviceorientation）优先 —— 能分清"竖握 / 横握"，方向锁场景也准；
 *   2. 陀螺仪不可用（桌面、老 iOS、权限被拒）时退回视口宽高比；
 *   3. 两者都拿不到就不转，交给用户手动旋转。
 *
 * 二、裁剪
 * 仿 Android / Google 相册的裁剪交互：整图铺满、框外压暗、三分线、四角粗括号，
 * 拖角或拖边改大小、拖框内移动，点「完成」应用、点「取消」还原。
 *
 * 自动转正只是猜测，所以不会直接开始识别：用户确认方向与裁剪范围后点「扫描」，
 * 才把处理后的图片交给识别。什么都没改时直接复用原始 Blob —— 二次 JPEG 编码会
 * 让字数偏移，能省则省。
 */
window.TcOrient = (function () {
    'use strict';

    var view = document.getElementById('orientView');
    var canvas = document.getElementById('orientCanvas');
    var overlay = document.getElementById('cropCanvas');
    var hint = document.getElementById('orientHint');
    var actions = document.getElementById('orientActions');
    var cropActions = document.getElementById('cropActions');
    var rotateLeftBtn = document.getElementById('orientRotateLeft');
    var rotateRightBtn = document.getElementById('orientRotateRight');
    var cropBtn = document.getElementById('orientCrop');
    var retakeBtn = document.getElementById('orientRetake');
    var scanBtn = document.getElementById('orientScan');
    var cropCancelBtn = document.getElementById('cropCancel');
    var cropConfirmBtn = document.getElementById('cropConfirm');
    var captureView = document.getElementById('captureView');

    var PREVIEW_MAX_SIDE = 1440;
    var EXPORT_QUALITY = 0.95;
    var GYRO_FRESH_MS = 8000;
    var MIN_CROP_PX = 48;
    var HANDLE_HIT_PX = 24;

    var gyroBeta = null;
    var gyroGamma = null;
    var gyroAt = 0;
    var listening = false;
    var permission = 'unknown'; // unknown | granted | denied | unsupported

    var source = null;
    var originalBlob = null;
    var rotation = 0;      // 顺时针角度：0 / 90 / 180 / 270
    var autoRotation = 0;
    var appliedCrop = null; // {x, y, w, h} 归一化到"旋转后"的整图
    var draftCrop = null;
    var cropping = false;
    var drag = null;
    var resolveConfirm = null;
    var working = false;
    var retakeLabel = '重新拍摄';

    // ==================== 陀螺仪 ====================

    function onOrientation(event) {
        if (event.beta === null && event.gamma === null) {
            return;
        }
        gyroBeta = event.beta;
        gyroGamma = event.gamma;
        gyroAt = Date.now();
    }

    function startGyro() {
        if (listening) {
            return;
        }
        window.addEventListener('deviceorientation', onOrientation, true);
        listening = true;
    }

    function stopGyro() {
        if (!listening) {
            return;
        }
        window.removeEventListener('deviceorientation', onOrientation, true);
        listening = false;
    }

    /*
     * iOS 13+ 的陀螺仪必须在用户手势里申请权限，所以入口放在「打开摄像头」的
     * 点击里。安卓与桌面没有 requestPermission，直接监听即可。
     */
    function prime() {
        var DOE = window.DeviceOrientationEvent;
        if (!DOE) {
            permission = 'unsupported';
            return Promise.resolve(false);
        }
        if (typeof DOE.requestPermission !== 'function') {
            permission = 'granted';
            startGyro();
            return Promise.resolve(true);
        }
        if (permission === 'granted') {
            startGyro();
            return Promise.resolve(true);
        }
        if (permission === 'denied') {
            return Promise.resolve(false);
        }
        var request;
        try {
            request = DOE.requestPermission();
        } catch (e) {
            permission = 'denied';
            return Promise.resolve(false);
        }
        return Promise.resolve(request).then(function (state) {
            permission = state === 'granted' ? 'granted' : 'denied';
            if (permission === 'granted') {
                startGyro();
            }
            return permission === 'granted';
        }).catch(function () {
            permission = 'denied';
            return false;
        });
    }

    /* 竖握返回 true、横握返回 false、判断不了返回 null（平放桌面等） */
    function devicePortrait() {
        if (gyroBeta === null || gyroGamma === null) {
            return null;
        }
        if (Date.now() - gyroAt > GYRO_FRESH_MS) {
            return null;
        }
        if (Math.abs(gyroGamma) > 45) {
            return false;
        }
        if (Math.abs(gyroBeta) < 20) {
            return null;
        }
        return true;
    }

    /*
     * 屏幕是不是竖的。用视口形状判断而不是 screen.orientation.angle —— 桌面显示器
     * 的 angle 同样是 0，只有宽高比对"横屏电脑"和"竖屏手机"才有区分度。
     */
    function screenPortrait() {
        var vw = window.innerWidth || 0;
        var vh = window.innerHeight || 0;
        if (!vw || !vh) {
            return null;
        }
        return vh > vw;
    }

    /* 返回需要顺时针旋转的角度：0 / 90 */
    function suggestRotation(width, height) {
        var frameLandscape = width >= height;
        var portrait = devicePortrait();
        if (portrait === null) {
            portrait = screenPortrait();
        }
        if (portrait === null) {
            return 0;
        }
        if (frameLandscape && portrait) {
            // 竖握手机却拿到横向帧：帧还是传感器原始方向，顺时针 90° 回正
            return 90;
        }
        return 0;
    }

    // ==================== 图像 ====================

    function widthOf(img) {
        return img.width || img.naturalWidth || 1;
    }

    function heightOf(img) {
        return img.height || img.naturalHeight || 1;
    }

    function loadImage(blob) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(blob);
            var img = new Image();
            img.onload = function () {
                URL.revokeObjectURL(url);
                resolve(img);
            };
            img.onerror = function () {
                URL.revokeObjectURL(url);
                reject(new Error('图片读取失败'));
            };
            img.src = url;
        });
    }

    function loadSource(blob) {
        if (window.createImageBitmap) {
            return window.createImageBitmap(blob, { imageOrientation: 'from-image' })
                .catch(function () { return loadImage(blob); });
        }
        return loadImage(blob);
    }

    function rotatedSize() {
        var w = widthOf(source);
        var h = heightOf(source);
        var swap = rotation % 180 !== 0;
        return { w: swap ? h : w, h: swap ? w : h };
    }

    /* 把原图按当前旋转角画进一张新 canvas；maxSide 为 Infinity 时保持原分辨率 */
    function buildRotated(maxSide) {
        var w = widthOf(source);
        var h = heightOf(source);
        var size = rotatedSize();
        var scale = Math.min(1, maxSide / Math.max(size.w, size.h));
        var out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(size.w * scale));
        out.height = Math.max(1, Math.round(size.h * scale));
        var ctx = out.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.translate(out.width / 2, out.height / 2);
        ctx.rotate(rotation * Math.PI / 180);
        ctx.drawImage(source, -w * scale / 2, -h * scale / 2, w * scale, h * scale);
        return out;
    }

    function cropRegion(rotWidth, rotHeight) {
        var x = Math.round(appliedCrop.x * rotWidth);
        var y = Math.round(appliedCrop.y * rotHeight);
        var w = Math.max(1, Math.round(appliedCrop.w * rotWidth));
        var h = Math.max(1, Math.round(appliedCrop.h * rotHeight));
        return {
            x: x,
            y: y,
            w: Math.min(w, rotWidth - x),
            h: Math.min(h, rotHeight - y)
        };
    }

    function drawPreview() {
        if (!source || !canvas) {
            return;
        }
        var rot = buildRotated(PREVIEW_MAX_SIDE);
        var region = null;
        // 裁剪过程中显示整图，方便把框重新拉大
        if (appliedCrop && !cropping) {
            region = cropRegion(rot.width, rot.height);
        }
        canvas.width = region ? region.w : rot.width;
        canvas.height = region ? region.h : rot.height;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (region) {
            ctx.drawImage(rot, region.x, region.y, region.w, region.h,
                0, 0, region.w, region.h);
        } else {
            ctx.drawImage(rot, 0, 0);
        }
        if (cropping) {
            drawCropOverlay();
        }
    }

    // ==================== 裁剪（Android 风格） ====================

    function cropPixels() {
        var rect = canvas.getBoundingClientRect();
        return {
            rect: rect,
            x: draftCrop.x * rect.width,
            y: draftCrop.y * rect.height,
            w: draftCrop.w * rect.width,
            h: draftCrop.h * rect.height
        };
    }

    function drawCropOverlay() {
        if (!overlay || !draftCrop || !cropping) {
            return;
        }
        var rect = canvas.getBoundingClientRect();
        var width = Math.max(1, rect.width);
        var height = Math.max(1, rect.height);
        var dpr = window.devicePixelRatio || 1;
        overlay.width = Math.max(1, Math.round(width * dpr));
        overlay.height = Math.max(1, Math.round(height * dpr));
        overlay.hidden = false;

        var ctx = overlay.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        var r = {
            x: draftCrop.x * width,
            y: draftCrop.y * height,
            w: draftCrop.w * width,
            h: draftCrop.h * height
        };

        // 框外压暗
        ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.fillRect(0, 0, width, r.y);
        ctx.fillRect(0, r.y + r.h, width, height - r.y - r.h);
        ctx.fillRect(0, r.y, r.x, r.h);
        ctx.fillRect(r.x + r.w, r.y, width - r.x - r.w, r.h);

        // 三分参考线、边框、四角括号都加一层暗投影：纸张是白的，纯白线条在
        // 白纸上会完全看不见
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
        ctx.shadowBlur = 3;

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.lineWidth = 1;
        for (var i = 1; i < 3; i += 1) {
            var gx = Math.round(r.x + r.w * i / 3) + 0.5;
            var gy = Math.round(r.y + r.h * i / 3) + 0.5;
            ctx.beginPath();
            ctx.moveTo(gx, r.y);
            ctx.lineTo(gx, r.y + r.h);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(r.x, gy);
            ctx.lineTo(r.x + r.w, gy);
            ctx.stroke();
        }

        // 细边框
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = 1;
        ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);

        // 四角粗括号（安卓裁剪框的标志）
        var len = Math.max(12, Math.min(26, r.w / 4, r.h / 4));
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3;
        ctx.lineCap = 'square';
        var corners = [
            [r.x, r.y, 1, 1],
            [r.x + r.w, r.y, -1, 1],
            [r.x, r.y + r.h, 1, -1],
            [r.x + r.w, r.y + r.h, -1, -1]
        ];
        corners.forEach(function (corner) {
            ctx.beginPath();
            ctx.moveTo(corner[0] + corner[2] * len, corner[1]);
            ctx.lineTo(corner[0], corner[1]);
            ctx.lineTo(corner[0], corner[1] + corner[3] * len);
            ctx.stroke();
        });
        ctx.restore();
    }

    function hitHandle(px, py) {
        var crop = cropPixels();
        var t = HANDLE_HIT_PX;
        var nearLeft = Math.abs(px - crop.x) <= t;
        var nearRight = Math.abs(px - (crop.x + crop.w)) <= t;
        var nearTop = Math.abs(py - crop.y) <= t;
        var nearBottom = Math.abs(py - (crop.y + crop.h)) <= t;
        var inX = px >= crop.x - t && px <= crop.x + crop.w + t;
        var inY = py >= crop.y - t && py <= crop.y + crop.h + t;
        var horizontal = inY ? (nearLeft ? 'l' : nearRight ? 'r' : '') : '';
        var vertical = inX ? (nearTop ? 't' : nearBottom ? 'b' : '') : '';
        if (horizontal && vertical) {
            return horizontal + vertical;
        }
        if (horizontal) {
            return horizontal;
        }
        if (vertical) {
            return vertical;
        }
        if (px > crop.x && px < crop.x + crop.w && py > crop.y && py < crop.y + crop.h) {
            return 'move';
        }
        return null;
    }

    function clamp(value, lo, hi) {
        return Math.min(hi, Math.max(lo, value));
    }

    function applyDrag(event) {
        var rect = drag.rect;
        var dx = (event.clientX - rect.left - drag.startX) / rect.width;
        var dy = (event.clientY - rect.top - drag.startY) / rect.height;
        var start = drag.crop;
        var minW = Math.min(0.9, MIN_CROP_PX / rect.width);
        var minH = Math.min(0.9, MIN_CROP_PX / rect.height);
        var next = { x: start.x, y: start.y, w: start.w, h: start.h };
        var handle = drag.handle;

        if (handle === 'move') {
            next.x = clamp(start.x + dx, 0, 1 - start.w);
            next.y = clamp(start.y + dy, 0, 1 - start.h);
        } else {
            if (handle.indexOf('l') >= 0) {
                var left = clamp(start.x + dx, 0, start.x + start.w - minW);
                next.w = start.w + (start.x - left);
                next.x = left;
            }
            if (handle.indexOf('r') >= 0) {
                next.w = clamp(start.w + dx, minW, 1 - start.x);
            }
            if (handle.indexOf('t') >= 0) {
                var top = clamp(start.y + dy, 0, start.y + start.h - minH);
                next.h = start.h + (start.y - top);
                next.y = top;
            }
            if (handle.indexOf('b') >= 0) {
                next.h = clamp(start.h + dy, minH, 1 - start.y);
            }
        }
        draftCrop = next;
        drawCropOverlay();
    }

    function cursorFor(handle) {
        if (!handle) {
            return 'default';
        }
        if (handle === 'move') {
            return 'move';
        }
        if (handle === 'lt' || handle === 'rb') {
            return 'nwse-resize';
        }
        if (handle === 'rt' || handle === 'lb') {
            return 'nesw-resize';
        }
        return handle === 'l' || handle === 'r' ? 'ew-resize' : 'ns-resize';
    }

    function onPointerDown(event) {
        if (!cropping || working) {
            return;
        }
        var rect = canvas.getBoundingClientRect();
        var px = event.clientX - rect.left;
        var py = event.clientY - rect.top;
        var handle = hitHandle(px, py);
        if (!handle) {
            return;
        }
        drag = {
            id: event.pointerId,
            handle: handle,
            startX: px,
            startY: py,
            rect: rect,
            crop: { x: draftCrop.x, y: draftCrop.y, w: draftCrop.w, h: draftCrop.h }
        };
        try {
            overlay.setPointerCapture(event.pointerId);
        } catch (e) { /* 忽略 */ }
        event.preventDefault();
    }

    function onPointerMove(event) {
        if (!cropping) {
            return;
        }
        if (!drag) {
            var rect = canvas.getBoundingClientRect();
            var handle = hitHandle(event.clientX - rect.left, event.clientY - rect.top);
            overlay.style.cursor = cursorFor(handle);
            return;
        }
        if (event.pointerId !== drag.id) {
            return;
        }
        applyDrag(event);
        event.preventDefault();
    }

    function onPointerUp(event) {
        if (!drag || event.pointerId !== drag.id) {
            return;
        }
        try {
            overlay.releasePointerCapture(event.pointerId);
        } catch (e) { /* 忽略 */ }
        drag = null;
    }

    function openCrop() {
        if (!source || working || cropping) {
            return;
        }
        draftCrop = appliedCrop
            ? { x: appliedCrop.x, y: appliedCrop.y, w: appliedCrop.w, h: appliedCrop.h }
            : { x: 0, y: 0, w: 1, h: 1 };
        cropping = true;
        if (actions) {
            actions.hidden = true;
        }
        if (cropActions) {
            cropActions.hidden = false;
        }
        drawPreview();
        updateHint();
        if (cropConfirmBtn) {
            cropConfirmBtn.focus();
        }
    }

    function closeCrop(apply) {
        if (!cropping) {
            return;
        }
        if (apply && draftCrop) {
            var c = draftCrop;
            // 几乎没改动就当作没裁，保留原图不重编码
            var full = c.x < 0.005 && c.y < 0.005 && c.w > 0.995 && c.h > 0.995;
            appliedCrop = full ? null : { x: c.x, y: c.y, w: c.w, h: c.h };
        }
        cropping = false;
        drag = null;
        if (overlay) {
            overlay.hidden = true;
            overlay.style.cursor = 'default';
        }
        if (actions) {
            actions.hidden = false;
        }
        if (cropActions) {
            cropActions.hidden = true;
        }
        drawPreview();
        updateHint();
        if (apply && cropBtn) {
            cropBtn.focus();
        }
    }

    // ==================== 提示与状态 ====================

    function updateHint() {
        if (!hint) {
            return;
        }
        if (cropping) {
            hint.textContent = '拖动四角或边框调整裁剪范围，点「完成」应用';
            return;
        }
        var parts = [];
        if (appliedCrop) {
            parts.push('已裁剪');
        }
        if (rotation === autoRotation) {
            parts.push(autoRotation === 0 ? '方向已就绪' : '已按手机方向自动摆正');
        } else {
            var delta = ((rotation - autoRotation) % 360 + 360) % 360;
            parts.push(delta === 270 ? '向左转了 90°'
                : delta === 90 ? '向右转了 90°'
                    : delta === 180 ? '旋转了 180°' : '已调整方向');
        }
        parts.push('请确认文字是正的');
        hint.textContent = parts.join(' · ');
    }

    function toast(message) {
        if (typeof window.TcToast === 'function') {
            window.TcToast(message, 'error');
        }
    }

    function setWorking(busy) {
        working = busy;
        [rotateLeftBtn, rotateRightBtn, cropBtn, retakeBtn, scanBtn,
            cropCancelBtn, cropConfirmBtn].forEach(function (button) {
            if (button) {
                button.disabled = busy;
            }
        });
    }

    function show() {
        if (captureView) {
            captureView.hidden = true;
        }
        if (view) {
            view.hidden = false;
        }
        window.scrollTo({ top: 0, behavior: 'auto' });
    }

    function hide() {
        if (view) {
            view.hidden = true;
        }
        if (captureView) {
            captureView.hidden = false;
        }
    }

    function finish(outcome) {
        stopGyro();
        if (source && typeof source.close === 'function') {
            source.close();
        }
        source = null;
        originalBlob = null;
        rotation = 0;
        autoRotation = 0;
        appliedCrop = null;
        draftCrop = null;
        cropping = false;
        drag = null;
        if (overlay) {
            overlay.hidden = true;
        }
        if (actions) {
            actions.hidden = false;
        }
        if (cropActions) {
            cropActions.hidden = true;
        }
        setWorking(false);
        hide();
        var resolve = resolveConfirm;
        resolveConfirm = null;
        if (resolve) {
            resolve(outcome || { action: 'cancel' });
        }
    }

    // ==================== 输出 ====================

    function exportBlob() {
        if (rotation === 0 && !appliedCrop && originalBlob) {
            // 什么都没改：复用原文件，避免二次 JPEG 压缩影响字数
            return Promise.resolve(originalBlob);
        }
        var rot = buildRotated(Infinity);
        var out = rot;
        if (appliedCrop) {
            var region = cropRegion(rot.width, rot.height);
            var cropped = document.createElement('canvas');
            cropped.width = region.w;
            cropped.height = region.h;
            var ctx = cropped.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, region.w, region.h);
            ctx.drawImage(rot, region.x, region.y, region.w, region.h,
                0, 0, region.w, region.h);
            out = cropped;
        }
        return new Promise(function (resolve) {
            out.toBlob(function (blob) { resolve(blob); }, 'image/jpeg', EXPORT_QUALITY);
        });
    }

    function scan() {
        if (working || !source) {
            return;
        }
        if (cropping) {
            closeCrop(true);
        }
        setWorking(true);
        exportBlob().then(function (blob) {
            if (!blob) {
                toast('图片处理失败，请重试');
                setWorking(false);
                return;
            }
            finish({ action: 'scan', blob: blob });
        }).catch(function () {
            toast('图片处理失败，请重试');
            setWorking(false);
        });
    }

    function rotate(delta) {
        if (working || !source || cropping) {
            return;
        }
        rotation = (rotation + delta + 360) % 360;
        // 旋转后原裁剪框已不对应，直接作废，避免裁到别的位置
        appliedCrop = null;
        drawPreview();
        updateHint();
    }

    /*
     * 打开二次编辑，返回 Promise：
     *   { action: 'scan', blob }  用户确认后点了「扫描」
     *   { action: 'retake' }      用户要求重拍 / 重新选择
     *   { action: 'cancel' }      关闭了编辑（Esc / 流程被重置）
     */
    function confirm(blob, options) {
        // 上一次编辑还没结束就又被打开（例如连续选图）：先把旧的收尾，避免它的
        // Promise 永远悬着
        if (resolveConfirm) {
            finish({ action: 'cancel' });
        }
        return new Promise(function (resolve) {
            resolveConfirm = resolve;
            originalBlob = blob;
            rotation = 0;
            autoRotation = 0;
            appliedCrop = null;
            draftCrop = null;
            cropping = false;
            drag = null;
            retakeLabel = (options && options.retakeLabel) || '重新拍摄';
            if (retakeBtn) {
                retakeBtn.textContent = retakeLabel;
            }
            if (actions) {
                actions.hidden = false;
            }
            if (cropActions) {
                cropActions.hidden = true;
            }
            if (overlay) {
                overlay.hidden = true;
            }
            setWorking(false);
            loadSource(blob).then(function (src) {
                if (!resolveConfirm) {
                    if (src && typeof src.close === 'function') {
                        src.close();
                    }
                    return;
                }
                source = src;
                autoRotation = suggestRotation(widthOf(src), heightOf(src));
                rotation = autoRotation;
                show();
                drawPreview();
                updateHint();
                setWorking(false);
                if (scanBtn) {
                    scanBtn.focus();
                }
            }).catch(function () {
                toast('图片读取失败，请重试');
                finish({ action: 'retake' });
            });
        });
    }

    function close() {
        if (resolveConfirm) {
            finish({ action: 'cancel' });
        }
    }

    // ==================== 事件 ====================

    if (view) {
        if (rotateLeftBtn) {
            rotateLeftBtn.addEventListener('click', function () { rotate(-90); });
        }
        if (rotateRightBtn) {
            rotateRightBtn.addEventListener('click', function () { rotate(90); });
        }
        if (cropBtn) {
            cropBtn.addEventListener('click', openCrop);
        }
        if (retakeBtn) {
            retakeBtn.addEventListener('click', function () {
                if (!working) {
                    if (cropping) {
                        closeCrop(false);
                    }
                    finish({ action: 'retake' });
                }
            });
        }
        if (scanBtn) {
            scanBtn.addEventListener('click', scan);
        }
        if (cropCancelBtn) {
            cropCancelBtn.addEventListener('click', function () {
                if (!working) {
                    closeCrop(false);
                }
            });
        }
        if (cropConfirmBtn) {
            cropConfirmBtn.addEventListener('click', function () {
                if (!working) {
                    closeCrop(true);
                }
            });
        }
        if (overlay) {
            overlay.addEventListener('pointerdown', onPointerDown);
            overlay.addEventListener('pointermove', onPointerMove);
            overlay.addEventListener('pointerup', onPointerUp);
            overlay.addEventListener('pointercancel', onPointerUp);
        }
        window.addEventListener('resize', function () {
            if (cropping) {
                drawCropOverlay();
            }
        });
        document.addEventListener('keydown', function (event) {
            if (event.key !== 'Escape' || !view || view.hidden || working) {
                return;
            }
            if (cropping) {
                closeCrop(false);
            } else {
                finish({ action: 'cancel' });
            }
        });
    }

    return { prime: prime, confirm: confirm, close: close };
})();
