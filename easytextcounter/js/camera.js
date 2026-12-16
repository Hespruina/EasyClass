/*
 * 网页摄像头拍照。
 *
 * 只在用户点击「打开摄像头」后才申请权限；关闭、拍照完成、页面切走时都会
 * 停止所有 MediaStreamTrack（摄像头指示灯必须熄灭）。
 * 非 HTTPS / 浏览器不支持 / 权限被拒 / 设备被占用都给中文提示，引导改用拍照上传。
 */
window.TcCamera = (function () {
    'use strict';

    var modal = document.getElementById('cameraModal');
    var video = document.getElementById('cameraVideo');
    var placeholder = document.getElementById('cameraPlaceholder');
    var placeholderSpinner = placeholder ? placeholder.querySelector('.spinner') : null;
    var placeholderText = placeholder ? placeholder.querySelector('span') : null;
    var hint = document.getElementById('cameraHint');
    var shutter = document.getElementById('cameraShutter');
    var switchBtn = document.getElementById('cameraSwitch');
    var closeBtn = document.getElementById('cameraClose');
    var cancelBtn = document.getElementById('cameraCancel');

    var stream = null;
    var facing = 'environment';
    var onCapture = null;
    var lastFocus = null;
    var capturing = false;
    var openSeq = 0;

    function secureContext() {
        return window.isSecureContext ||
            window.location.hostname === 'localhost' ||
            window.location.hostname === '127.0.0.1';
    }

    function supported() {
        return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    function stopTracks() {
        if (stream) {
            stream.getTracks().forEach(function (track) {
                try { track.stop(); } catch (e) { /* 忽略 */ }
            });
            stream = null;
        }
        if (video) {
            video.srcObject = null;
        }
    }

    function errorText(err) {
        var code = (err && err.code) || '';
        var name = (err && err.name) || '';
        if (code === 'insecure') {
            return '当前页面不是 HTTPS，浏览器不允许使用摄像头。请改用「拍照 / 上传」。';
        }
        if (code === 'unsupported') {
            return '当前浏览器不支持摄像头，请改用「拍照 / 上传」。';
        }
        if (name === 'NotAllowedError' || name === 'SecurityError') {
            return '摄像头权限被拒绝。请在浏览器设置中允许后重试，或改用「拍照 / 上传」。';
        }
        if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
            return '没有找到可用的摄像头，请改用「拍照 / 上传」。';
        }
        if (name === 'NotReadableError' || name === 'TrackStartError') {
            return '摄像头被其他程序占用，请关闭后重试。';
        }
        return '无法打开摄像头，请改用「拍照 / 上传」。';
    }

    function showError(message) {
        stopTracks();
        shutter.disabled = true;
        if (placeholder) {
            placeholder.hidden = false;
        }
        if (placeholderSpinner) {
            placeholderSpinner.hidden = true;
        }
        if (placeholderText) {
            placeholderText.textContent = '摄像头不可用';
        }
        if (hint) {
            hint.textContent = message;
            hint.hidden = false;
        }
    }

    function showStarting() {
        shutter.disabled = true;
        if (placeholder) {
            placeholder.hidden = false;
        }
        if (placeholderSpinner) {
            placeholderSpinner.hidden = false;
        }
        if (placeholderText) {
            placeholderText.textContent = '正在打开摄像头…';
        }
        if (hint) {
            hint.hidden = true;
            hint.textContent = '';
        }
    }

    async function start() {
        var seq = ++openSeq;
        stopTracks();
        showStarting();
        if (!secureContext()) {
            if (seq === openSeq) { showError(errorText({ code: 'insecure' })); }
            return;
        }
        if (!supported()) {
            if (seq === openSeq) { showError(errorText({ code: 'unsupported' })); }
            return;
        }
        try {
            var nextStream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                    facingMode: { ideal: facing },
                    // 页面铺满取景框时，2K 能让单字保留约 40–60px，比 1080p 更利于检测
                    width: { ideal: 2560 },
                    height: { ideal: 1440 }
                }
            });
            // 权限弹窗期间用户可能已经关掉模态：新流必须立刻停掉，不能留下亮着的摄像头
            if (seq !== openSeq || !modal || modal.hidden) {
                nextStream.getTracks().forEach(function (track) {
                    try { track.stop(); } catch (e) { /* 忽略 */ }
                });
                return;
            }
            stream = nextStream;
            video.srcObject = stream;
            await video.play();
            if (placeholder) {
                placeholder.hidden = true;
            }
            if (hint) {
                hint.hidden = true;
            }
            shutter.disabled = false;
        } catch (err) {
            if (seq === openSeq) {
                showError(errorText(err));
            }
        }
    }

    function close() {
        openSeq += 1;
        stopTracks();
        capturing = false;
        if (modal) {
            modal.hidden = true;
        }
        document.body.classList.remove('modal-open');
        if (lastFocus && typeof lastFocus.focus === 'function') {
            lastFocus.focus();
        }
        lastFocus = null;
    }

    async function open(callback) {
        onCapture = callback;
        lastFocus = document.activeElement;
        facing = 'environment';
        capturing = false;
        if (modal) {
            modal.hidden = false;
        }
        document.body.classList.add('modal-open');
        await start();
        if (shutter && !shutter.disabled) {
            shutter.focus();
        } else if (closeBtn) {
            closeBtn.focus();
        }
    }

    function capture() {
        if (capturing || !stream || !video || !video.videoWidth) {
            return;
        }
        capturing = true;
        shutter.disabled = true;
        var maxSide = 3000;
        var scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        var ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function (blob) {
            capturing = false;
            if (!blob) {
                if (shutter) {
                    shutter.disabled = false;
                }
                showError('拍照失败，请重试或改用「拍照 / 上传」。');
                return;
            }
            var cb = onCapture;
            close();
            if (cb) {
                cb(blob);
            }
        }, 'image/jpeg', 0.92);
    }

    function switchCamera() {
        if (capturing) {
            return;
        }
        facing = facing === 'environment' ? 'user' : 'environment';
        start();
    }

    if (closeBtn) { closeBtn.addEventListener('click', close); }
    if (cancelBtn) { cancelBtn.addEventListener('click', close); }
    if (switchBtn) { switchBtn.addEventListener('click', switchCamera); }
    if (shutter) { shutter.addEventListener('click', capture); }
    if (modal) {
        modal.addEventListener('click', function (event) {
            if (event.target === modal) {
                close();
            }
        });
    }
    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && modal && !modal.hidden) {
            close();
        }
    });

    return { open: open, close: close };
})();
