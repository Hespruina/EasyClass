/*
 * 易字数 API 封装。
 *
 * API 根地址按当前页面位置推导，而不是写死 /easycore：
 *   https://host/easytextcounter/  -> https://host/easycore/api/text-counter/
 * 这样 nginx 前缀部署（/foo/easytextcounter/）也能落到 /foo/easycore/。
 */
window.TcApi = (function () {
    'use strict';

    function apiBase() {
        var pathname = window.location.pathname;
        var dir = pathname.substring(0, pathname.lastIndexOf('/') + 1);
        return new URL(dir + '../easycore/', window.location.origin);
    }

    var ROOT = new URL('api/text-counter/', apiBase()).href;

    function apiError(message, status, data) {
        var err = new Error(message);
        err.status = status || 0;
        err.data = data || null;
        return err;
    }

    async function request(path, options) {
        var opts = options || {};
        var init = {
            method: opts.method || 'GET',
            credentials: 'include',
            headers: { 'Accept': 'application/json' }
        };
        if (opts.body !== undefined) {
            init.body = opts.body;
        }
        var res;
        try {
            res = await fetch(ROOT + path, init);
        } catch (e) {
            throw apiError('网络连接失败，请检查网络后重试', 0, null);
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

    function count(blob, options) {
        var opts = options || {};
        var form = new FormData();
        form.append('image', blob, 'page.jpg');
        form.append('sensitivity', opts.sensitivity || 'standard');
        if (opts.recordId) {
            form.append('record_id', String(opts.recordId));
        }
        return request('count', { method: 'POST', body: form });
    }

    function listRecords() {
        return request('records');
    }

    function deleteRecord(recordId) {
        return request('records/' + encodeURIComponent(recordId), { method: 'DELETE' });
    }

    function thumbnailUrl(recordId) {
        return ROOT + 'records/' + encodeURIComponent(recordId) + '/thumbnail';
    }

    return {
        count: count,
        listRecords: listRecords,
        deleteRecord: deleteRecord,
        thumbnailUrl: thumbnailUrl
    };
})();
