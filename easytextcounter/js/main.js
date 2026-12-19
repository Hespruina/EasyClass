/*
 * 易字数主流程：取图 -> 识别 -> 红框 -> 灵敏度重算 -> 历史。
 *
 * 状态只有一份：当前图片 Blob 一直留在内存里，切换灵敏度时复用它重新请求，
 * 不再让用户选一次图；requestSeq 用来丢弃"换一张"之后才返回的旧响应。
 */
(function () {
    'use strict';

    var SENS_META = {
        loose: { label: '宽松', threshold: 0.10 },
        standard: { label: '标准', threshold: 0.25 },
        strict: { label: '严格', threshold: 0.50 }
    };

    var MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
    var MAX_INPUT_BYTES = 30 * 1024 * 1024;
    var SERVER_IMAGE_TYPES = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1 };

    var captureView = document.getElementById('captureView');
    var resultView = document.getElementById('resultView');
    var pickBtn = document.getElementById('pickBtn');
    var fileInput = document.getElementById('fileInput');
    var cameraBtn = document.getElementById('cameraBtn');
    var backBtn = document.getElementById('backBtn');
    var retryBtn = document.getElementById('retryBtn');
    var stageRetryBtn = document.getElementById('stageRetryBtn');
    var fullscreenBtn = document.getElementById('fullscreenBtn');
    var resultStatus = document.getElementById('resultStatus');
    var resultImage = document.getElementById('resultImage');
    var boxCanvas = document.getElementById('boxCanvas');
    var stageLoading = document.getElementById('stageLoading');
    var stageError = document.getElementById('stageError');
    var stageErrorTitle = document.getElementById('stageErrorTitle');
    var stageErrorText = document.getElementById('stageErrorText');
    var countNumber = document.getElementById('countNumber');
    var countMeta = document.getElementById('countMeta');
    var sensitivityHint = document.getElementById('sensitivityHint');
    var saveHint = document.getElementById('saveHint');
    var sensButtons = Array.prototype.slice.call(
        document.querySelectorAll('[data-sensitivity]')
    );
    var toast = document.getElementById('toast');

    var viewerModal = document.getElementById('viewerModal');
    var viewerImage = document.getElementById('viewerImage');
    var viewerCanvas = document.getElementById('viewerCanvas');
    var viewerClose = document.getElementById('viewerClose');

    var overlay = TcOverlay.create(resultImage, boxCanvas);
    var viewerOverlay = TcOverlay.create(viewerImage, viewerCanvas);

    var Desktop = window.TcDesktop || null;
    var isDesktop = !!(Desktop && Desktop.isDesktop);

    var originalTitle = document.title;
    var requestSeq = 0;
    var prepareSeq = 0;
    var toastTimer = 0;
    var toastHideTimer = 0;

    var state = {
        blob: null,
        previewUrl: '',
        sensitivity: 'standard',
        recordId: null,
        lastCloudRecordId: null,
        lastLocalRecordId: null,
        source: 'cloud',
        boxes: [],
        width: 0,
        height: 0,
        count: 0,
        busy: false,
        hasResult: false,
        saved: false
    };

    // ==================== 吐司 ====================

    function showToast(message, kind) {
        if (!toast) {
            return;
        }
        clearTimeout(toastTimer);
        clearTimeout(toastHideTimer);
        toast.textContent = message;
        toast.className = 'toast is-show' + (kind === 'error' ? ' is-error' : '');
        toast.hidden = false;
        void toast.offsetWidth;
        toastTimer = setTimeout(function () {
            toast.classList.remove('is-show');
            toastHideTimer = setTimeout(function () {
                toast.hidden = true;
            }, 220);
        }, 2600);
    }

    window.TcToast = showToast;

    // ==================== 主题 ====================

    function applyTheme() {
        var light = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
        document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark');
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) {
            meta.setAttribute('content', light ? '#f5f5f0' : '#23242a');
        }
    }

    applyTheme();
    if (window.matchMedia) {
        var mq = window.matchMedia('(prefers-color-scheme: light)');
        if (mq.addEventListener) {
            mq.addEventListener('change', applyTheme);
        } else if (mq.addListener) {
            mq.addListener(applyTheme);
        }
    }

    // ==================== 视图切换 ====================

    function setBusy(busy) {
        state.busy = busy;
        sensButtons.forEach(function (button) {
            button.disabled = busy;
        });
        retryBtn.disabled = busy || !state.blob;
        stageRetryBtn.disabled = busy;
        fullscreenBtn.disabled = busy || !state.hasResult;
        resultView.setAttribute('aria-busy', busy ? 'true' : 'false');
    }

    function showLoading(show) {
        stageLoading.hidden = !show;
        if (show) {
            stageError.hidden = true;
        }
    }

    function showError(err) {
        showLoading(false);
        stageError.hidden = false;
        var status = err && err.status;
        var data = (err && err.data) || {};
        // 游客推理额度用尽（后端 429 且带 login_url）：引导登录 / 注册，而不是
        // 笼统地说"服务正忙"——后者会让人一直点重试，永远等不到结果。
        var quota = status === 429 && !!data.login_url;
        stageErrorTitle.textContent = quota ? '游客次数已用完'
            : status === 429 ? '识别服务正忙'
                : status === 503 ? '识别模型未安装'
                    : status === 413 ? '图片太大' : '识别失败';
        if (quota) {
            var loginLink = document.createElement('a');
            loginLink.href = data.login_url;
            loginLink.textContent = '登录 / 注册';
            if (isDesktop) {
                loginLink.addEventListener('click', function (event) {
                    event.preventDefault();
                    Desktop.openAccount();
                });
            }
            stageErrorText.replaceChildren(
                document.createTextNode('游客识别次数已用完，'),
                loginLink,
                document.createTextNode('后可继续使用。'));
        } else {
            stageErrorText.textContent = (err && err.message) || '请检查网络后重试';
        }
        resultStatus.textContent = '识别失败';
        countNumber.textContent = '—';
        countMeta.textContent = '未得到结果，可重试或换一张';
        saveHint.className = 'save-hint';
        saveHint.textContent = '本次结果未保存';
        state.hasResult = false;
        fullscreenBtn.disabled = true;
        overlay.clear();
        document.title = originalTitle;
        stageRetryBtn.focus();
    }

    function syncSensitivity(value) {
        state.sensitivity = value;
        sensButtons.forEach(function (button) {
            var active = button.getAttribute('data-sensitivity') === value;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        var meta = SENS_META[value] || SENS_META.standard;
        sensitivityHint.textContent = meta.label + ' · ' + meta.threshold.toFixed(2);
    }

    function renderSaveHint(saved, recordId, source) {
        var isLocalSource = isDesktop && source === 'local';
        saveHint.replaceChildren();
        if (saved) {
            saveHint.className = 'save-hint is-saved';
            saveHint.textContent = (isLocalSource ? '已保存到本地历史' : '已保存到云端') +
                (recordId ? ' · 记录 #' + recordId : '');
            return;
        }
        if (isLocalSource) {
            saveHint.className = 'save-hint';
            saveHint.textContent = '本次结果未保存到本地历史';
            return;
        }
        saveHint.className = 'save-hint';
        saveHint.appendChild(document.createTextNode('本次结果未保存 · '));
        var link = document.createElement('a');
        link.href = '/easycore/login';
        link.textContent = '登录';
        if (isDesktop) {
            link.addEventListener('click', function (event) {
                event.preventDefault();
                Desktop.openAccount();
            });
        }
        saveHint.appendChild(link);
        saveHint.appendChild(document.createTextNode(' 后可自动保存历史'));
    }

    function applyResult(data, source) {
        source = source === 'local' ? 'local' : 'cloud';
        state.source = source;
        state.count = data.count;
        state.boxes = data.boxes || [];
        state.width = data.width;
        state.height = data.height;
        state.recordId = data.record_id;
        state.saved = !!data.saved || data.record_id != null;
        state.hasResult = true;
        if (source === 'local') {
            state.lastLocalRecordId = data.record_id != null ? data.record_id : null;
        } else {
            state.lastCloudRecordId = data.record_id != null ? data.record_id : null;
        }

        syncSensitivity(data.sensitivity || state.sensitivity);
        sensitivityHint.textContent = (SENS_META[state.sensitivity] || SENS_META.standard).label +
            ' · ' + Number(data.threshold).toFixed(2);

        countNumber.textContent = String(data.count);
        var seconds = Math.max(0, Number(data.elapsed_ms) || 0) / 1000;
        var metaText = data.width + ' × ' + data.height +
            ' · 识别耗时 ' + seconds.toFixed(1) + ' 秒 · ' +
            (SENS_META[state.sensitivity] || SENS_META.standard).label + ' ' +
            Number(data.threshold).toFixed(2);
        if (isDesktop) {
            metaText += source === 'local' ? ' · 本地模型识别' : ' · 云端识别';
        }
        countMeta.textContent = metaText;
        resultStatus.textContent = '识别完成 · 共 ' + data.count + ' 个红框' +
            (isDesktop ? (source === 'local' ? ' · 本地模型' : ' · 云端') : '');
        document.title = data.count + ' 字 · 易字数 EasyTextCounter';

        overlay.setData(state.boxes, state.width, state.height);
        renderSaveHint(state.saved, state.recordId, source);
        fullscreenBtn.disabled = false;
        showLoading(false);
        stageError.hidden = true;
    }

    setBusy(false);

    // ==================== 取图 ====================

    async function loadSource(file) {
        if (window.createImageBitmap) {
            try {
                return await window.createImageBitmap(file, { imageOrientation: 'from-image' });
            } catch (e) {
                // Safari 旧版本 / 不支持 imageOrientation 时退回 <img>
            }
        }
        var url = URL.createObjectURL(file);
        try {
            return await new Promise(function (resolve, reject) {
                var img = new Image();
                img.onload = function () { resolve(img); };
                img.onerror = function () { reject(new Error('图片读取失败')); };
                img.src = url;
            });
        } finally {
            // 图片已解码进内存，可以安全释放 URL
            URL.revokeObjectURL(url);
        }
    }

    function encodeImage(source, maxSide, quality) {
        var width = source.width || source.naturalWidth;
        var height = source.height || source.naturalHeight;
        var scale = Math.min(1, maxSide / Math.max(width, height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        return new Promise(function (resolve) {
            canvas.toBlob(resolve, 'image/jpeg', quality);
        });
    }

    /*
     * 只在「文件超过 8MB」或「不是服务端可直接解码的 JPG/PNG/WebP」时才压缩。
     * 正常的 12MP 手机照片原图约 3–5MB，原样上传能保住字迹细节 —— 实测同一张
     * 样张原图识别 118 字，二次 JPEG 压缩后会变成 98–127 字，不能为了省流量牺牲准确率。
     */
    async function compressToLimit(file) {
        var source = await loadSource(file);
        try {
            var plans = [
                [4032, 0.92],
                [4032, 0.85],
                [3400, 0.85],
                [3000, 0.85],
                [2600, 0.8]
            ];
            for (var i = 0; i < plans.length; i += 1) {
                var blob = await encodeImage(source, plans[i][0], plans[i][1]);
                if (blob && blob.size <= MAX_UPLOAD_BYTES) {
                    return blob;
                }
            }
            throw new Error('图片压缩后仍超过 8MB，请换一张');
        } finally {
            if (source.close) {
                source.close();
            }
        }
    }

    async function handleFile(file) {
        if (!file) {
            return;
        }
        if (file.type && file.type.indexOf('image/') !== 0) {
            showToast('请选择 JPG / PNG / WebP 图片', 'error');
            fileInput.value = '';
            return;
        }
        if (file.size > MAX_INPUT_BYTES) {
            showToast('图片文件过大，请换一张小于 30MB 的图片', 'error');
            fileInput.value = '';
            return;
        }
        pickBtn.disabled = true;
        var seq = ++prepareSeq;
        try {
            var type = (file.type || '').toLowerCase();
            var blob = (file.size <= MAX_UPLOAD_BYTES && SERVER_IMAGE_TYPES[type])
                ? file
                : await compressToLimit(file);
            if (seq !== prepareSeq) {
                return;
            }
            // 本地图片同样先过二次编辑：EXIF 方向不对或拍进多余桌面时可以先裁剪再识别
            pickBtn.disabled = false;
            fileInput.value = '';
            openEditor(blob, 'file');
            return;
        } catch (err) {
            if (seq === prepareSeq) {
                showToast(err.message || '图片处理失败', 'error');
            }
        } finally {
            pickBtn.disabled = false;
            fileInput.value = '';
        }
    }

    function startResult(blob) {
        if (!blob) {
            return;
        }
        if (state.previewUrl) {
            URL.revokeObjectURL(state.previewUrl);
        }
        requestSeq += 1;
        state.blob = blob;
        state.previewUrl = URL.createObjectURL(blob);
        state.recordId = null;
        state.lastCloudRecordId = null;
        state.lastLocalRecordId = null;
        state.source = 'cloud';
        state.boxes = [];
        state.width = 0;
        state.height = 0;
        state.count = 0;
        state.hasResult = false;
        state.saved = false;
        state.sensitivity = 'standard';

        captureView.hidden = true;
        resultView.hidden = false;
        resultImage.src = state.previewUrl;
        resultImage.alt = '待识别的原图';
        overlay.clear();
        syncSensitivity('standard');
        countNumber.textContent = '—';
        countMeta.textContent = '正在识别…（约 10–30 秒）';
        resultStatus.textContent = '正在识别…';
        saveHint.className = 'save-hint';
        saveHint.textContent = '识别完成后自动判断是否保存';
        stageError.hidden = true;
        showLoading(true);
        setBusy(false);
        window.scrollTo({ top: 0, behavior: 'auto' });
        runCount('standard', null);
    }

    // ==================== 识别 ====================

    /*
     * 按推理来源策略发起识别：
     *  - 非桌面端：始终云端，保持原逻辑；
     *  - 桌面端 local_only：只走本地 /local-api；
     *  - 桌面端 cloud_first：先云端，网络异常/超时/502/503/504 时自动改用本地；
     *    429 等云端业务错误原样抛出，不自动回退。
     * 云端与本地记录 id 各自独立，避免把一方的 record_id 传给另一方。
     */
    async function requestCount(sensitivity, recordIdArg, onFallback) {
        if (!isDesktop) {
            return {
                source: 'cloud',
                data: await TcApi.count(state.blob, {
                    sensitivity: sensitivity,
                    recordId: recordIdArg === undefined ? state.recordId : recordIdArg
                })
            };
        }
        if (Desktop.whenReady) {
            try { await Desktop.whenReady(); } catch (e) { /* ignore */ }
        }
        if (Desktop.getMode() === 'local_only') {
            return {
                source: 'local',
                data: await TcApi.count(state.blob, {
                    sensitivity: sensitivity,
                    source: 'local',
                    recordId: state.lastLocalRecordId || null
                })
            };
        }
        var cloudKnownAvailable = typeof Desktop.isCloudAvailable === 'function'
            ? Desktop.isCloudAvailable() !== false
            : true;
        if (!cloudKnownAvailable) {
            if (typeof onFallback === 'function') {
                try { onFallback(); } catch (e) { /* ignore */ }
            }
            return {
                source: 'local',
                data: await TcApi.count(state.blob, {
                    sensitivity: sensitivity,
                    source: 'local',
                    recordId: state.lastLocalRecordId || null
                })
            };
        }
        try {
            return {
                source: 'cloud',
                data: await TcApi.count(state.blob, {
                    sensitivity: sensitivity,
                    source: 'cloud',
                    recordId: state.lastCloudRecordId || null,
                    timeoutMs: 210000
                })
            };
        } catch (err) {
            if (!TcApi.isCloudUnavailable(err)) {
                throw err;
            }
            if (typeof onFallback === 'function') {
                try { onFallback(); } catch (e) { /* ignore */ }
            }
            return {
                source: 'local',
                data: await TcApi.count(state.blob, {
                    sensitivity: sensitivity,
                    source: 'local',
                    recordId: state.lastLocalRecordId || null
                })
            };
        }
    }

    async function runCount(sensitivity, recordId) {
        if (!state.blob || state.busy) {
            return;
        }
        var seq = requestSeq + 1;
        requestSeq = seq;
        setBusy(true);
        showLoading(true);
        stageError.hidden = true;
        overlay.clear();
        countNumber.textContent = '—';
        countMeta.textContent = '正在识别…（约 10–30 秒）';
        resultStatus.textContent = '正在识别…';
        saveHint.className = 'save-hint';
        saveHint.textContent = '识别中，请稍候…';
        syncSensitivity(sensitivity);

        try {
            var result = await requestCount(sensitivity, recordId, function () {
                if (seq !== requestSeq) {
                    return;
                }
                countMeta.textContent = '云端暂不可用，正在切换本地模型识别…';
                resultStatus.textContent = '正在使用本地模型识别…';
            });
            if (seq !== requestSeq) {
                return;
            }
            applyResult(result.data, result.source);
        } catch (err) {
            if (seq !== requestSeq) {
                return;
            }
            showError(err);
        } finally {
            if (seq === requestSeq) {
                setBusy(false);
                showLoading(false);
            }
        }
    }

    function resetAll() {
        requestSeq += 1;
        prepareSeq += 1;
        state.blob = null;
        state.recordId = null;
        state.lastCloudRecordId = null;
        state.lastLocalRecordId = null;
        state.source = 'cloud';
        state.boxes = [];
        state.width = 0;
        state.height = 0;
        state.count = 0;
        state.hasResult = false;
        state.saved = false;
        state.busy = false;
        if (state.previewUrl) {
            URL.revokeObjectURL(state.previewUrl);
            state.previewUrl = '';
        }
        resultImage.removeAttribute('src');
        overlay.clear();
        TcOrient.close();
        resultView.hidden = true;
        captureView.hidden = false;
        stageError.hidden = true;
        showLoading(false);
        fileInput.value = '';
        document.title = originalTitle;
        setBusy(false);
        window.scrollTo({ top: 0, behavior: 'auto' });
        if (pickBtn) {
            pickBtn.focus();
        }
    }

    // ==================== 全屏预览 ====================

    function openViewer() {
        if (!state.previewUrl) {
            return;
        }
        viewerImage.src = state.previewUrl;
        viewerModal.hidden = false;
        document.body.classList.add('modal-open');
        viewerOverlay.setData(state.boxes, state.width, state.height);
        requestAnimationFrame(function () {
            viewerOverlay.redraw();
            if (viewerClose) {
                viewerClose.focus();
            }
        });
    }

    function closeViewer() {
        viewerModal.hidden = true;
        document.body.classList.remove('modal-open');
        if (fullscreenBtn) {
            fullscreenBtn.focus();
        }
    }

    // ==================== 事件 ====================

    pickBtn.addEventListener('click', function () {
        fileInput.value = '';
        fileInput.click();
    });

    fileInput.addEventListener('change', function () {
        handleFile(fileInput.files && fileInput.files[0]);
    });

    /*
     * 二次编辑（方向 + 裁剪）-> 识别。
     *
     * 手机浏览器拍到的帧常常是横的，本地图片也可能带 EXIF 方向或拍进多余的桌面，
     * 所以两条取图路径都先进编辑框：确认方向、需要时裁剪，点「扫描」后才开始识别。
     */
    async function openEditor(blob, source) {
        var outcome;
        try {
            outcome = await TcOrient.confirm(blob, {
                retakeLabel: source === 'file' ? '重新选择' : '重新拍摄'
            });
        } catch (e) {
            showToast('照片处理失败，请重试', 'error');
            return;
        }
        if (!outcome || outcome.action === 'cancel') {
            return;
        }
        if (outcome.action === 'retake') {
            if (source === 'file') {
                fileInput.value = '';
                fileInput.click();
            } else {
                openCamera();
            }
            return;
        }
        if (outcome.action === 'scan' && outcome.blob) {
            startResult(outcome.blob);
        }
    }

    function openCamera() {
        prepareSeq += 1;
        // iOS 13+ 的陀螺仪权限必须在用户手势里申请，放在打开摄像头的点击链路里
        TcOrient.prime();
        TcCamera.open(function (blob) {
            if (blob.size > MAX_UPLOAD_BYTES) {
                showToast('拍到的图片超过 8MB，请重试', 'error');
                return;
            }
            openEditor(blob, 'camera');
        });
    }

    cameraBtn.addEventListener('click', openCamera);

    backBtn.addEventListener('click', resetAll);
    retryBtn.addEventListener('click', function () {
        runCount(state.sensitivity);
    });
    stageRetryBtn.addEventListener('click', function () {
        runCount(state.sensitivity);
    });

    sensButtons.forEach(function (button) {
        button.addEventListener('click', function () {
            var value = button.getAttribute('data-sensitivity');
            if (!value || value === state.sensitivity || state.busy) {
                return;
            }
            syncSensitivity(value);
            runCount(value);
        });
    });

    fullscreenBtn.addEventListener('click', openViewer);

    if (viewerClose) {
        viewerClose.addEventListener('click', closeViewer);
    }
    if (viewerModal) {
        viewerModal.addEventListener('click', function (event) {
            if (event.target === viewerModal) {
                closeViewer();
            }
        });
    }

    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && viewerModal && !viewerModal.hidden) {
            closeViewer();
        }
    });

    document.addEventListener('tc:new-capture', resetAll);

    if (isDesktop && Desktop.onAccountChange) {
        Desktop.onAccountChange(function () {
            if (state.hasResult && !state.saved) {
                renderSaveHint(false, null, state.source);
            }
        });
    }

    window.addEventListener('beforeunload', function () {
        if (state.previewUrl) {
            URL.revokeObjectURL(state.previewUrl);
        }
    });

    window.TcMain = { startCapture: resetAll };
})();
