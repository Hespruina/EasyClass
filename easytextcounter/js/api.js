/*
 * 易字数 API 封装。
 *
 * 云端根地址按当前页面位置推导，而不是写死 /easycore：
 *   https://host/easytextcounter/  -> https://host/easycore/api/text-counter/
 * 这样 nginx 前缀部署（/foo/easytextcounter/）也能落到 /foo/easycore/。
 *
 * 桌面端按记录来源显式走对应入口（本地与云端数据并存）：
 *   本地 /local-api/text-counter/
 *   云端 /cloud-api/text-counter/
 * 通过桌面适配层 fetchSource 发起请求，云端可用性由适配层统一维护。
 * 非桌面端只使用云端，行为与原线上页面一致。
 */
window.TcApi = (function () {
    'use strict';

    var EC = (window.ECDesktop && window.ECDesktop.isDesktop) ? window.ECDesktop : null;

    function apiBase() {
        var pathname = window.location.pathname;
        var dir = pathname.substring(0, pathname.lastIndexOf('/') + 1);
        return new URL(dir + '../easycore/', window.location.origin);
    }

    var CLOUD_ROOT = EC
        ? new URL('/cloud-api/text-counter/', window.location.origin).href
        : new URL('api/text-counter/', apiBase()).href;
    var LOCAL_ROOT = new URL('/local-api/text-counter/', window.location.origin).href;

    function rootFor(source) {
        return source === 'local' ? LOCAL_ROOT : CLOUD_ROOT;
    }

    function requestUrl(source, path) {
        return rootFor(source) + path;
    }

    function apiError(message, status, data) {
        var err = new Error(message);
        err.status = status || 0;
        err.data = data || null;
        if (!status) {
            err.network = true;
        }
        return err;
    }

    async function request(path, options) {
        var opts = options || {};
        var source = opts.source === 'local' ? 'local' : 'cloud';
        var init = {
            method: opts.method || 'GET',
            credentials: 'include',
            headers: { 'Accept': 'application/json' }
        };
        if (opts.body !== undefined) {
            init.body = opts.body;
        }
        var timer = 0;
        var controller = null;
        if (opts.timeoutMs > 0 && window.AbortController) {
            controller = new AbortController();
            init.signal = controller.signal;
            timer = setTimeout(function () {
                try { controller.abort(); } catch (e) { /* ignore */ }
            }, opts.timeoutMs);
        }
        var res;
        try {
            if (EC && typeof EC.fetchSource === 'function') {
                res = await EC.fetchSource(source, 'text-counter/' + path, init);
            } else {
                res = await fetch(requestUrl(source, path), init);
            }
        } catch (e) {
            if (e && e.name === 'AbortError') {
                var timeoutErr = apiError('网络连接超时，请检查网络后重试', 0, null);
                timeoutErr.timeout = true;
                throw timeoutErr;
            }
            throw apiError('网络连接失败，请检查网络后重试', 0, null);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
        var data = null;
        var contentType = res.headers.get('Content-Type') || '';
        if (contentType.indexOf('application/json') !== -1) {
            data = await res.json().catch(function () { return null; });
        }
        if (!res.ok) {
            var message = (data && data.error) || ('请求失败（' + res.status + '）');
            throw apiError(message, res.status, data);
        }
        return data || {};
    }

    /*
     * 云端不可用判定：网络异常 / 超时（status 0）或网关 502/503/504。
     * 429（游客额度）、4xx 等业务错误不在其中，仍按原逻辑提示。
     */
    function isCloudUnavailable(err) {
        if (!err) {
            return false;
        }
        if (err.network || err.status === 0) {
            return true;
        }
        return err.status === 502 || err.status === 503 || err.status === 504;
    }

    function count(blob, options) {
        var opts = options || {};
        var source = opts.source === 'local' ? 'local' : 'cloud';
        var form = new FormData();
        form.append('image', blob, opts.filename || 'page.jpg');
        form.append('sensitivity', opts.sensitivity || 'standard');
        if (opts.recordId) {
            form.append('record_id', String(opts.recordId));
        }
        if (source === 'local' && opts.ephemeral) {
            form.append('ephemeral', '1');
        }
        var requestOpts = { method: 'POST', body: form, source: source };
        if (opts.timeoutMs) {
            requestOpts.timeoutMs = opts.timeoutMs;
        }
        return request('count', requestOpts);
    }

    function listRecords(source) {
        return request('records', { source: source });
    }

    function deleteRecord(recordId, source) {
        return request('records/' + encodeURIComponent(recordId), {
            method: 'DELETE',
            source: source
        });
    }

    function thumbnailUrl(recordId, source) {
        return requestUrl(source, 'records/' + encodeURIComponent(recordId) + '/thumbnail');
    }

    return {
        count: count,
        listRecords: listRecords,
        deleteRecord: deleteRecord,
        thumbnailUrl: thumbnailUrl,
        isCloudUnavailable: isCloudUnavailable
    };
})();
