/*
 * 云端识别历史抽屉。
 *
 * 历史只对正式登录账号开放；未登录 / 游客由后端返回 401，这里展示登录引导，
 * 不创建游客账号。缩略图走独立接口，列表只拿元数据，避免一次拉几十张大图。
 */
window.TcHistory = (function () {
    'use strict';

    var SENS_LABEL = { standard: '标准', strict: '严格', loose: '宽松' };

    var mask = document.getElementById('historyMask');
    var drawer = document.getElementById('historyDrawer');
    var body = document.getElementById('historyBody');
    var foot = document.getElementById('historyFoot');
    var closeBtn = document.getElementById('historyClose');
    var openBtn = document.getElementById('historyBtn');
    var subtitle = document.getElementById('historySubtitle');

    var Desktop = window.TcDesktop || null;
    var isDesktop = !!(Desktop && Desktop.isDesktop);

    var confirmModal = document.getElementById('confirmModal');
    var confirmTitle = document.getElementById('confirmTitle');
    var confirmText = document.getElementById('confirmText');
    var confirmOk = document.getElementById('confirmOk');
    var confirmCancel = document.getElementById('confirmCancel');

    var isOpen = false;
    var closeTimer = 0;
    var loadSeq = 0;
    var lastFocus = null;
    var pendingDelete = null;
    var confirmFocus = null;

    var DEFAULT_FOOT = '历史记录与账号绑定，换设备登录后同样可见。';

    function pad(n) {
        return n < 10 ? '0' + n : '' + n;
    }

    function formatTime(iso) {
        var date = new Date(iso);
        if (isNaN(date.getTime())) {
            return iso || '';
        }
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
            ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function svg(paths) {
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
    }

    function stateBlock(iconPath, titleText, descText, action) {
        var wrap = document.createElement('div');
        wrap.className = 'state-block';
        var icon = document.createElement('div');
        icon.innerHTML = svg(iconPath);
        wrap.appendChild(icon.firstChild);
        var strong = document.createElement('strong');
        strong.textContent = titleText;
        wrap.appendChild(strong);
        if (descText) {
            var p = document.createElement('p');
            p.textContent = descText;
            wrap.appendChild(p);
        }
        if (action) {
            wrap.appendChild(action);
        }
        return wrap;
    }

    function skeleton() {
        body.replaceChildren();
        var wrap = document.createElement('div');
        wrap.className = 'history-skeleton';
        for (var i = 0; i < 3; i += 1) {
            var row = document.createElement('div');
            row.className = 'skeleton-row';
            wrap.appendChild(row);
        }
        body.appendChild(wrap);
    }

    function errorState(message) {
        body.replaceChildren();
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-secondary';
        retry.textContent = '重试';
        retry.addEventListener('click', load);
        body.appendChild(stateBlock(
            '<path d="M12 8v5"></path><path d="M12 17h.01"></path><circle cx="12" cy="12" r="9"></circle>',
            '历史加载失败', message || '请稍后重试', retry
        ));
    }

    function loginState() {
        body.replaceChildren();
        foot.textContent = '登录后识别会自动保存，最多保留 50 条。';
        var link;
        if (isDesktop) {
            link = document.createElement('button');
            link.type = 'button';
            link.className = 'btn btn-primary';
            link.textContent = '去登录';
            link.addEventListener('click', function () {
                if (Desktop && Desktop.openAccount) {
                    Desktop.openAccount();
                }
            });
        } else {
            link = document.createElement('a');
            link.className = 'btn btn-primary';
            link.href = '/easycore/login';
            link.textContent = '去登录';
        }
        body.appendChild(stateBlock(
            '<rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path>',
            '登录后自动保存历史',
            '识别记录与账号绑定，换设备登录后同样可见。',
            link
        ));
    }

    function emptyState() {
        body.replaceChildren();
        foot.textContent = DEFAULT_FOOT;
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-secondary';
        button.textContent = '去拍照';
        button.addEventListener('click', function () {
            close();
            document.dispatchEvent(new CustomEvent('tc:new-capture'));
        });
        body.appendChild(stateBlock(
            '<path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"></path><circle cx="12" cy="13" r="3.4"></circle>',
            '还没有识别记录', '拍一张，字数会自动存到这里。', button
        ));
    }

    function thumbFallback() {
        var div = document.createElement('div');
        div.className = 'history-thumb thumb-fallback';
        div.innerHTML = svg(
            '<rect x="3" y="4" width="18" height="16" rx="2"></rect>' +
            '<circle cx="8.5" cy="9.5" r="1.5"></circle>' +
            '<path d="m21 15-5-5L5 20"></path>'
        );
        return div;
    }

    function recordItem(record, source) {
        source = source === 'local' ? 'local' : 'cloud';
        var li = document.createElement('li');
        li.className = 'history-item';

        var img = document.createElement('img');
        img.className = 'history-thumb';
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.src = TcApi.thumbnailUrl(record.id, source);
        img.addEventListener('error', function () {
            if (img.parentNode) {
                img.parentNode.replaceChild(thumbFallback(), img);
            }
        });
        li.appendChild(img);

        var main = document.createElement('div');
        main.className = 'history-main';
        var count = document.createElement('div');
        count.className = 'history-count';
        count.textContent = String(record.char_count);
        var unit = document.createElement('span');
        unit.textContent = '字';
        count.appendChild(unit);
        main.appendChild(count);

        var meta = document.createElement('div');
        meta.className = 'history-meta';
        var parts = [formatTime(record.created_at), SENS_LABEL[record.sensitivity] || record.sensitivity];
        if (record.source_name) {
            parts.push(record.source_name);
        }
        meta.textContent = parts.filter(Boolean).join(' · ');
        main.appendChild(meta);
        li.appendChild(main);

        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'history-del';
        del.setAttribute('aria-label', '删除 ' + record.char_count + ' 字的记录');
        del.innerHTML = svg('<path d="M4 7h16"></path><path d="M9 7V5h6v2"></path><path d="m6 7 1 13h10l1-13"></path>');
        del.addEventListener('click', function (event) {
            event.stopPropagation();
            askDelete(record, li, del, source);
        });
        li.appendChild(del);

        return li;
    }

    function renderRecords(records) {
        body.replaceChildren();
        foot.textContent = DEFAULT_FOOT;
        if (!records || !records.length) {
            emptyState();
            return;
        }
        var list = document.createElement('ul');
        list.className = 'history-list';
        records.forEach(function (record) {
            list.appendChild(recordItem(record, 'cloud'));
        });
        body.appendChild(list);
    }

    // ==================== 桌面端：云端 / 本地分组历史 ====================

    function skeletonInto(container, rows) {
        container.replaceChildren();
        var wrap = document.createElement('div');
        wrap.className = 'history-skeleton';
        for (var i = 0; i < rows; i += 1) {
            var row = document.createElement('div');
            row.className = 'skeleton-row';
            wrap.appendChild(row);
        }
        container.appendChild(wrap);
    }

    function groupShell(source, title) {
        var group = document.createElement('section');
        group.className = 'history-group';
        group.setAttribute('data-source', source);

        var head = document.createElement('div');
        head.className = 'history-group-head';
        var titleEl = document.createElement('span');
        titleEl.className = 'history-group-title';
        titleEl.textContent = title;
        var badge = document.createElement('span');
        badge.className = 'badge' + (source === 'local' ? ' badge-accent' : '');
        badge.textContent = source === 'local' ? '本地' : '云端';
        head.appendChild(titleEl);
        head.appendChild(badge);

        var groupBody = document.createElement('div');
        groupBody.className = 'history-group-body';

        group.appendChild(head);
        group.appendChild(groupBody);
        return { el: group, body: groupBody };
    }

    function groupEmpty(container, source) {
        container.replaceChildren();
        var div = document.createElement('div');
        div.className = 'history-group-empty';
        div.textContent = source === 'local' ? '还没有本地识别记录' : '还没有云端识别记录';
        container.appendChild(div);
    }

    function groupErrorState(container, message) {
        container.replaceChildren();
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-secondary';
        retry.textContent = '重试';
        retry.addEventListener('click', loadDesktop);
        container.appendChild(stateBlock(
            '<path d="M12 8v5"></path><path d="M12 17h.01"></path><circle cx="12" cy="12" r="9"></circle>',
            '历史加载失败', message || '请稍后重试', retry
        ));
    }

    function groupLoginState(container) {
        container.replaceChildren();
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-primary';
        button.textContent = '去登录';
        button.addEventListener('click', function () {
            if (Desktop && Desktop.openAccount) {
                Desktop.openAccount();
            }
        });
        container.appendChild(stateBlock(
            '<rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path>',
            '登录后自动保存云端历史',
            '云端识别记录与账号绑定，换设备登录后同样可见；本地历史无需登录。',
            button
        ));
    }

    function renderListInto(container, records, source) {
        container.replaceChildren();
        if (!records || !records.length) {
            groupEmpty(container, source);
            return;
        }
        var list = document.createElement('ul');
        list.className = 'history-list';
        records.forEach(function (record) {
            list.appendChild(recordItem(record, source));
        });
        container.appendChild(list);
    }

    function isCloudAvailable() {
        if (!isDesktop || !Desktop || typeof Desktop.isCloudAvailable !== 'function') {
            return true;
        }
        return Desktop.isCloudAvailable() !== false;
    }

    async function loadCloudGroup(container, seq) {
        skeletonInto(container, 2);
        try {
            var data = await TcApi.listRecords('cloud');
            if (seq !== loadSeq) {
                return;
            }
            renderListInto(container, data.records || [], 'cloud');
        } catch (err) {
            if (seq !== loadSeq) {
                return;
            }
            if (err && err.status === 401) {
                groupLoginState(container);
            } else if (TcApi.isCloudUnavailable(err)) {
                // 云端不可用：不展示云端错误块，改为只显示本地历史
                if (!isCloudAvailable()) {
                    if (isOpen) {
                        loadDesktop();
                    }
                } else {
                    groupErrorState(container, err && err.message);
                }
            } else {
                groupErrorState(container, err && err.message);
            }
        }
    }

    async function loadLocalGroup(container, seq) {
        skeletonInto(container, 2);
        try {
            var data = await TcApi.listRecords('local');
            if (seq !== loadSeq) {
                return;
            }
            renderListInto(container, data.records || [], 'local');
        } catch (err) {
            if (seq !== loadSeq) {
                return;
            }
            groupErrorState(container, err && err.message);
        }
    }

    function loadDesktop() {
        var seq = ++loadSeq;
        body.replaceChildren();
        var cloudOn = isCloudAvailable();
        var cloudGroup = null;
        if (cloudOn) {
            cloudGroup = groupShell('cloud', '云端历史');
            body.appendChild(cloudGroup.el);
        }
        var localGroup = groupShell('local', '本地历史');
        body.appendChild(localGroup.el);
        foot.textContent = cloudOn
            ? '云端历史与账号绑定；本地历史仅保存在本机。'
            : '云端暂不可用，仅显示本地历史。';
        if (cloudGroup) {
            loadCloudGroup(cloudGroup.body, seq);
        }
        loadLocalGroup(localGroup.body, seq);
    }

    async function load() {
        if (isDesktop) {
            loadDesktop();
            return;
        }
        var seq = ++loadSeq;
        skeleton();
        foot.textContent = DEFAULT_FOOT;
        try {
            var data = await TcApi.listRecords('cloud');
            if (seq !== loadSeq) {
                return;
            }
            renderRecords(data.records || []);
        } catch (err) {
            if (seq !== loadSeq) {
                return;
            }
            if (err.status === 401) {
                loginState();
            } else {
                errorState(err.message);
            }
        }
    }

    function open() {
        if (isOpen) {
            return;
        }
        isOpen = true;
        lastFocus = document.activeElement;
        clearTimeout(closeTimer);
        if (mask) { mask.hidden = false; }
        if (drawer) {
            drawer.hidden = false;
            drawer.setAttribute('aria-hidden', 'false');
        }
        document.body.classList.add('modal-open');
        if (isDesktop && subtitle) {
            subtitle.textContent = '云端与本地历史同时显示';
        }
        if (isDesktop && Desktop && typeof Desktop.refreshCloudStatus === 'function') {
            try { Desktop.refreshCloudStatus(); } catch (e) { /* ignore */ }
        }
        requestAnimationFrame(function () {
            if (drawer) { drawer.classList.add('is-open'); }
            if (closeBtn) { closeBtn.focus(); }
        });
        load();
    }

    function close() {
        if (!isOpen) {
            return;
        }
        isOpen = false;
        if (drawer) {
            drawer.classList.remove('is-open');
            drawer.setAttribute('aria-hidden', 'true');
        }
        document.body.classList.remove('modal-open');
        closeTimer = setTimeout(function () {
            if (drawer && !isOpen) { drawer.hidden = true; }
            if (mask) { mask.hidden = true; }
        }, 320);
        if (lastFocus && typeof lastFocus.focus === 'function') {
            lastFocus.focus();
        }
        lastFocus = null;
    }

    // ==================== 删除确认 ====================

    function showConfirm(record, li, delButton, source) {
        pendingDelete = {
            record: record,
            li: li,
            button: delButton,
            source: source === 'local' ? 'local' : 'cloud'
        };
        confirmFocus = document.activeElement;
        confirmTitle.textContent = '删除这条记录？';
        confirmText.textContent = '删除后无法恢复。这条记录是 ' + record.char_count + ' 字。';
        confirmOk.disabled = false;
        confirmOk.textContent = '删除';
        confirmModal.hidden = false;
        document.body.classList.add('modal-open');
        confirmCancel.focus();
    }

    function hideConfirm() {
        confirmModal.hidden = true;
        pendingDelete = null;
        if (!isOpen) {
            document.body.classList.remove('modal-open');
        }
        if (confirmFocus && typeof confirmFocus.focus === 'function') {
            confirmFocus.focus();
        }
        confirmFocus = null;
    }

    function askDelete(record, li, delButton, source) {
        showConfirm(record, li, delButton, source);
    }

    async function doDelete() {
        if (!pendingDelete) {
            return;
        }
        var target = pendingDelete;
        var source = target.source === 'local' ? 'local' : 'cloud';
        confirmOk.disabled = true;
        confirmOk.textContent = '删除中…';
        try {
            await TcApi.deleteRecord(target.record.id, source);
            var list = target.li && target.li.parentNode;
            if (target.li && target.li.parentNode) {
                target.li.parentNode.removeChild(target.li);
            }
            hideConfirm();
            if (window.TcToast) {
                TcToast('已删除这条记录');
            }
            if (list && !list.children.length) {
                if (isDesktop) {
                    var groupBody = list.parentNode;
                    if (groupBody) {
                        groupBody.replaceChildren();
                        groupEmpty(groupBody, source);
                    }
                } else {
                    emptyState();
                }
            }
        } catch (err) {
            confirmOk.disabled = false;
            confirmOk.textContent = '删除';
            confirmText.textContent = err.message || '删除失败，请稍后重试。';
        }
    }

    if (openBtn) {
        openBtn.addEventListener('click', open);
    }
    if (closeBtn) {
        closeBtn.addEventListener('click', close);
    }
    if (mask) {
        mask.addEventListener('click', close);
    }
    if (confirmCancel) {
        confirmCancel.addEventListener('click', hideConfirm);
    }
    if (confirmOk) {
        confirmOk.addEventListener('click', doDelete);
    }
    if (confirmModal) {
        confirmModal.addEventListener('click', function (event) {
            if (event.target === confirmModal) {
                hideConfirm();
            }
        });
    }
    if (isDesktop && Desktop && Desktop.onAccountChange) {
        Desktop.onAccountChange(function () {
            if (isOpen) {
                loadDesktop();
            }
        });
    }
    if (isDesktop && Desktop && typeof Desktop.onCloudStatusChange === 'function') {
        Desktop.onCloudStatusChange(function () {
            if (isOpen) {
                loadDesktop();
            }
        });
    }
    document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') {
            return;
        }
        if (confirmModal && !confirmModal.hidden) {
            hideConfirm();
            return;
        }
        if (isOpen) {
            close();
        }
    });

    return {
        open: open,
        close: close,
        reload: load
    };
})();
