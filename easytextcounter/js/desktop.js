/*
 * 易字数桌面端适配层（由 EasyClassDesktop 注入 ECDesktop 时生效）。
 *
 * 职责：
 *  - 推理来源两档设置（inference_mode）：cloud_first / local_only，持久化到设备设置；
 *  - 主页面与设置弹窗的推理来源选择实时同步；
 *  - “帮我决定”：用示例图片测试本地推理速度并给出建议（不自动改设置）；
 *  - 账号登录统一走 ECDesktop.openAccount()，并转发账号变化事件；
 *  - 透传云端可用性（ECDesktop.isCloudAvailable / onCloudStatusChange / refreshCloudStatus），
 *    桌面壳未为易字数启动云端探测，因此这里自行定时刷新状态供历史与识别使用。
 *
 * 非桌面环境 isDesktop 为 false，所有桌面功能不显示、不介入原有逻辑。
 */
window.TcDesktop = (function () {
    'use strict';

    var ec = (window.ECDesktop && window.ECDesktop.isDesktop) ? window.ECDesktop : null;
    var isDesktop = !!ec;

    var MODE_KEY = 'inference_mode';
    var MODE_CLOUD_FIRST = 'cloud_first';
    var MODE_LOCAL_ONLY = 'local_only';
    var MODE_TEXT = {
        cloud_first: '优先云端识别，云端不可用时自动切换到本地模型。',
        local_only: '始终使用本地模型识别，不访问云端，无需登录。'
    };

    var mode = MODE_CLOUD_FIRST;
    var modeListeners = [];
    var accountListeners = [];
    var bench = { running: false, ms: null, error: null };
    var settingsOpen = false;
    var settingsModal = null;

    var readyResolve;
    var readyPromise = new Promise(function (resolve) { readyResolve = resolve; });

    function normalizeMode(value) {
        return value === MODE_LOCAL_ONLY ? MODE_LOCAL_ONLY : MODE_CLOUD_FIRST;
    }

    function all(selector) {
        return Array.prototype.slice.call(document.querySelectorAll(selector));
    }

    function renderMode() {
        document.documentElement.setAttribute('data-inference-source', mode);
        all('button[data-inference-mode]').forEach(function (button) {
            var active = button.getAttribute('data-inference-mode') === mode;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        var desc = MODE_TEXT[mode] || MODE_TEXT.cloud_first;
        all('[data-inference-desc]').forEach(function (el) {
            el.textContent = desc;
        });
    }

    function setMode(next) {
        next = normalizeMode(next);
        if (!isDesktop) {
            return Promise.resolve(mode);
        }
        var changed = next !== mode;
        mode = next;
        renderMode();
        if (!changed) {
            return Promise.resolve(mode);
        }
        var savePromise;
        try {
            savePromise = Promise.resolve(ec.setSetting(MODE_KEY, next));
        } catch (e) {
            savePromise = Promise.resolve();
        }
        if (window.TcToast) {
            savePromise.catch(function () {
                window.TcToast('设置保存失败，请稍后重试', 'error');
            });
        }
        modeListeners.forEach(function (fn) {
            try { fn(mode); } catch (e) { /* ignore */ }
        });
        return savePromise.then(function () { return mode; }).catch(function () { return mode; });
    }

    function getMode() {
        return mode;
    }

    function whenReady() {
        return readyPromise;
    }

    function onModeChange(fn) {
        if (typeof fn === 'function') {
            modeListeners.push(fn);
        }
    }

    function onAccountChange(fn) {
        if (typeof fn === 'function') {
            accountListeners.push(fn);
        }
    }

    // ==================== 云端可用性 ====================

    function isCloudAvailable() {
        if (!isDesktop || !ec || typeof ec.isCloudAvailable !== 'function') {
            return true;
        }
        return ec.isCloudAvailable() !== false;
    }

    function refreshCloudStatus() {
        if (!isDesktop || !ec || typeof ec.refreshCloudStatus !== 'function') {
            return Promise.resolve(isCloudAvailable());
        }
        return Promise.resolve(ec.refreshCloudStatus())
            .then(function () { return isCloudAvailable(); })
            .catch(function () { return isCloudAvailable(); });
    }

    function onCloudStatusChange(fn) {
        if (typeof fn !== 'function' || !isDesktop || !ec || typeof ec.onCloudStatusChange !== 'function') {
            return;
        }
        ec.onCloudStatusChange(function (available) {
            try { fn(available !== false); } catch (e) { /* ignore */ }
        });
    }

    function startCloudProbe() {
        if (!isDesktop || !ec) {
            return;
        }
        refreshCloudStatus();
        setInterval(function () {
            if (document.visibilityState === 'hidden') {
                return;
            }
            refreshCloudStatus();
        }, 20000);
        window.addEventListener('focus', function () { refreshCloudStatus(); });
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') {
                refreshCloudStatus();
            }
        });
    }

    function openAccount() {
        if (isDesktop && ec) {
            return ec.openAccount();
        }
        window.location.href = '/easycore/login';
        return Promise.resolve(null);
    }

    function bindLoginLink(link, href) {
        if (!link || !isDesktop || !ec) {
            return link;
        }
        if (href) {
            link.href = href;
        }
        link.addEventListener('click', function (event) {
            event.preventDefault();
            ec.openAccount();
        });
        return link;
    }

    // ==================== 设置弹窗 ====================

    function openSettings() {
        if (!isDesktop || !settingsModal) {
            return;
        }
        settingsOpen = true;
        settingsModal.hidden = false;
        document.body.classList.add('modal-open');
        var closeBtn = document.getElementById('settingsClose');
        if (closeBtn) {
            closeBtn.focus();
        }
    }

    function closeSettings() {
        if (!settingsOpen || !settingsModal) {
            return;
        }
        settingsOpen = false;
        settingsModal.hidden = true;
        document.body.classList.remove('modal-open');
        var openBtn = document.getElementById('settingsBtn');
        if (openBtn) {
            openBtn.focus();
        }
    }

    // ==================== 帮我决定 ====================

    function benchmarkResult() {
        if (bench.running) {
            return { kind: '', text: '正在测试本地识别速度…' };
        }
        if (bench.error) {
            return { kind: 'error', text: '测试失败：' + bench.error };
        }
        if (bench.ms === null || bench.ms === undefined) {
            return null;
        }
        var ms = bench.ms;
        var seconds = (ms / 1000).toFixed(1);
        var advice;
        var kind;
        if (ms < 20000) {
            advice = '推荐使用本地模型';
            kind = 'local';
        } else if (ms > 30000) {
            advice = '不推荐本地模型，建议优先云端';
            kind = 'cloud';
        } else {
            advice = '速度适中，请自行选择';
            kind = 'neutral';
        }
        return {
            kind: kind,
            text: '本地识别耗时 ' + seconds + ' 秒（' + Math.round(ms) + ' ms）：' + advice
        };
    }

    function renderBenchmark() {
        var result = benchmarkResult();
        all('[data-benchmark-btn]').forEach(function (button) {
            button.disabled = bench.running;
            button.textContent = bench.running ? '测试中…' : '帮我决定';
        });
        all('[data-benchmark-result]').forEach(function (el) {
            if (!result) {
                el.hidden = true;
                el.textContent = '';
                el.removeAttribute('data-kind');
                return;
            }
            el.hidden = false;
            el.textContent = result.text;
            if (result.kind) {
                el.setAttribute('data-kind', result.kind);
            } else {
                el.removeAttribute('data-kind');
            }
        });
    }

    function runBenchmark() {
        if (!isDesktop || bench.running) {
            return;
        }
        bench = { running: true, ms: null, error: null };
        renderBenchmark();
        fetch('/benchmark_sample.jpg', { credentials: 'same-origin' })
            .then(function (res) {
                if (!res.ok) {
                    throw new Error('示例图片加载失败（HTTP ' + res.status + '）');
                }
                return res.blob();
            })
            .then(function (blob) {
                var form = new FormData();
                form.append('image', blob, 'benchmark.jpg');
                form.append('sensitivity', 'standard');
                form.append('ephemeral', '1');
                var startedAt = (window.performance && performance.now)
                    ? performance.now() : Date.now();
                return fetch('/local-api/text-counter/count', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Accept': 'application/json' },
                    body: form
                }).then(function (res) {
                    return res.text().then(function (raw) {
                        var data = null;
                        try {
                            data = raw ? JSON.parse(raw) : null;
                        } catch (e) {
                            data = null;
                        }
                        if (!res.ok) {
                            throw new Error((data && data.error) ||
                                ('本地识别测试失败（HTTP ' + res.status + '）'));
                        }
                        var elapsed = data ? Number(data.elapsed_ms) : NaN;
                        if (typeof elapsed !== 'number' || !isFinite(elapsed) || elapsed < 0) {
                            var now = (window.performance && performance.now)
                                ? performance.now() : Date.now();
                            elapsed = Math.max(0, now - startedAt);
                        }
                        return elapsed;
                    });
                });
            })
            .then(function (ms) {
                bench = { running: false, ms: ms, error: null };
                renderBenchmark();
            })
            .catch(function (err) {
                bench = {
                    running: false,
                    ms: null,
                    error: (err && err.message) || '请稍后重试'
                };
                renderBenchmark();
            });
    }

    // ==================== 初始化 ====================

    function bindDesktopUi() {
        var settingsBtn = document.getElementById('settingsBtn');
        if (settingsBtn) {
            settingsBtn.addEventListener('click', openSettings);
        }
        var modal = document.getElementById('settingsModal');
        if (modal) {
            settingsModal = modal;
            modal.addEventListener('click', function (event) {
                if (event.target === modal) {
                    closeSettings();
                }
            });
        }
        var settingsClose = document.getElementById('settingsClose');
        if (settingsClose) {
            settingsClose.addEventListener('click', closeSettings);
        }
        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && settingsOpen) {
                closeSettings();
            }
        });
        all('button[data-inference-mode]').forEach(function (button) {
            button.addEventListener('click', function () {
                setMode(button.getAttribute('data-inference-mode'));
            });
        });
        all('[data-benchmark-btn]').forEach(function (button) {
            button.addEventListener('click', runBenchmark);
        });
        window.addEventListener('ec-account-changed', function () {
            accountListeners.forEach(function (fn) {
                try { fn(); } catch (e) { /* ignore */ }
            });
        });
    }

    function revealDesktopUi() {
        var inferenceCard = document.getElementById('inferenceCard');
        if (inferenceCard) {
            inferenceCard.hidden = false;
        }
        var settingsBtn = document.getElementById('settingsBtn');
        if (settingsBtn) {
            settingsBtn.hidden = false;
        }
    }

    function init() {
        if (!isDesktop) {
            readyResolve(false);
            return;
        }
        bindDesktopUi();
        renderMode();
        renderBenchmark();
        startCloudProbe();
        var load = Promise.resolve(ec.ready).catch(function () {});
        if (typeof ec.loadPrefs === 'function') {
            load = load.then(function () { return ec.loadPrefs(); });
        }
        load.then(function () {
            var stored = ec.getSetting(MODE_KEY, MODE_CLOUD_FIRST);
            mode = normalizeMode(stored);
        }).catch(function () {
            mode = MODE_CLOUD_FIRST;
        }).then(function () {
            renderMode();
            renderBenchmark();
            revealDesktopUi();
            readyResolve(true);
        });
    }

    init();

    return {
        isDesktop: isDesktop,
        whenReady: whenReady,
        getMode: getMode,
        setMode: setMode,
        onModeChange: onModeChange,
        onAccountChange: onAccountChange,
        onCloudStatusChange: onCloudStatusChange,
        isCloudAvailable: isCloudAvailable,
        refreshCloudStatus: refreshCloudStatus,
        openAccount: openAccount,
        bindLoginLink: bindLoginLink,
        runBenchmark: runBenchmark
    };
})();
