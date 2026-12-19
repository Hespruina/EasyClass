// EasyCounter账户系统集成
let isLoggedIn = false;
let isGuest = false;      // 是否游客账号
let currentUser = null;

// 桌面端（EasyClassDesktop 壳）检测：非桌面环境 ECDesktop 不存在，保持原线上行为
function isDesktopApp() {
    return !!(window.ECDesktop && window.ECDesktop.isDesktop);
}

function isDesktopLocal() {
    return !!(window.ECDesktop && typeof window.ECDesktop.isLocal === 'function' && window.ECDesktop.isLocal());
}

// 获取API基础路径
function getEasyCoreApiPath() {
    const pathname = window.location.pathname;
    const lastSlash = pathname.lastIndexOf('/');
    return pathname.substring(0, lastSlash + 1) + '../easycore/';
}

// 获取用户信息
async function fetchUserInfo() {
    const accountLoading = document.getElementById('accountLoading');
    const accountLoggedIn = document.getElementById('accountLoggedIn');
    const accountLoggedOut = document.getElementById('accountLoggedOut');
    const cloudListSection = document.getElementById('cloudListSection');
    
    if (accountLoading) accountLoading.classList.remove('hidden');
    if (accountLoggedIn) accountLoggedIn.classList.add('hidden');
    if (accountLoggedOut) accountLoggedOut.classList.add('hidden');
    if (cloudListSection) cloudListSection.classList.add('hidden');
    
    try {
        const response = await fetch(getEasyCoreApiPath() + 'api/user/info', {
            method: 'GET',
            credentials: 'include'
        });
        
        if (response.ok) {
            const data = await response.json();
            if (data && data.user) {
                isLoggedIn = true;
                currentUser = data.user;
                isGuest = !!(data.user.is_guest);
                updateAccountUI();
                if (!isDesktopLocal()) fetchAndRenderCloudLists();
            } else {
                isLoggedIn = false;
                isGuest = false;
                currentUser = null;
                updateAccountUI();
            }
        } else {
            isLoggedIn = false;
            isGuest = false;
            currentUser = null;
            updateAccountUI();
        }
    } catch (error) {
        console.error('获取用户信息失败:', error);
        isLoggedIn = false;
        isGuest = false;
        currentUser = null;
        updateAccountUI();
    } finally {
        // 桌面本地模式：名单来自本地数据核，不依赖登录态，始终刷新
        if (isDesktopLocal()) fetchAndRenderCloudLists();
    }
}

// 更新账户UI
function updateAccountUI() {
    const accountLoading = document.getElementById('accountLoading');
    const accountLoggedIn = document.getElementById('accountLoggedIn');
    const accountLoggedOut = document.getElementById('accountLoggedOut');
    const accountAvatar = document.getElementById('accountAvatar');
    const accountName = document.getElementById('accountName');
    const accountEmail = document.getElementById('accountEmail');
    const saveCloudNamesBtn = document.getElementById('saveCloudNamesBtn');
    const accountLogoutBtn = document.getElementById('accountLogoutBtn');
    
    if (accountLoading) accountLoading.classList.add('hidden');
    
    if (isLoggedIn && currentUser) {
        if (accountLoggedIn) accountLoggedIn.classList.remove('hidden');
        if (accountLoggedOut) accountLoggedOut.classList.add('hidden');
        if (saveCloudNamesBtn) saveCloudNamesBtn.classList.remove('hidden');
        
        if (isGuest) {
            // 游客模式：名称/邮箱 + 登录注册引导
            if (accountName) accountName.textContent = '游客';
            if (accountEmail) accountEmail.textContent = '游客模式 · 登录可同步保存数据';
            if (accountLogoutBtn) {
                accountLogoutBtn.textContent = '登录 / 注册';
                accountLogoutBtn.classList.remove('account-logout-btn');
                accountLogoutBtn.classList.add('account-login-btn');
            }
            if (accountAvatar) {
                accountAvatar.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>`;
            }
        } else {
            if (accountName) accountName.textContent = currentUser.name || '-';
            if (accountEmail) accountEmail.textContent = currentUser.email || '-';
            if (accountLogoutBtn) {
                accountLogoutBtn.textContent = '登出';
                accountLogoutBtn.classList.remove('account-login-btn');
                accountLogoutBtn.classList.add('account-logout-btn');
            }
            if (accountAvatar) {
                if (currentUser.avatar_url) {
                    accountAvatar.innerHTML = `<img src="${currentUser.avatar_url}" alt="用户头像" onerror="this.style.display='none'; this.parentElement.innerHTML='<svg viewBox=\\'0 0 24 24\\' fill=\\'currentColor\\' width=\\'32\\' height=\\'32\\'><path d=\\'M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z\\'/></svg>';">`;
                } else {
                    accountAvatar.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>`;
                }
            }
        }
    } else {
        if (accountLoggedIn) accountLoggedIn.classList.add('hidden');
        if (accountLoggedOut) accountLoggedOut.classList.remove('hidden');
        if (saveCloudNamesBtn) saveCloudNamesBtn.classList.add('hidden');
    }
    // 本地桌面模式：保存到本地名单不依赖登录态
    if (isDesktopLocal() && saveCloudNamesBtn) saveCloudNamesBtn.classList.remove('hidden');
}

// 登出（游客登出 = 放弃数据，先确认）
async function handleLogout() {
    if (isGuest && !window.confirm('退出游客模式将删除本机游客数据（名单、前缀等），确定退出吗？')) return;
    try {
        const response = await fetch(getEasyCoreApiPath() + 'api/logout', {
            method: 'POST',
            credentials: 'include'
        });
        
        if (response.ok) {
            isLoggedIn = false;
            isGuest = false;
            currentUser = null;
            updateAccountUI();
            
            const cloudListSection = document.getElementById('cloudListSection');
            if (cloudListSection && !isDesktopLocal()) cloudListSection.classList.add('hidden');
            if (isDesktopLocal()) fetchAndRenderCloudLists();
            
            showCustomAlert('已成功登出', '提示');
        } else {
            showCustomAlert('登出失败，请重试', '错误');
        }
    } catch (error) {
        console.error('登出失败:', error);
        showCustomAlert('登出失败，请重试', '错误');
    }
}

// 登录跳转（游客升级正式账号走 SSO）；桌面端打开账号中心模态，不整页跳转
function handleLogin() {
    if (window.ECDesktop && typeof window.ECDesktop.handleLogin === 'function') {
        window.ECDesktop.handleLogin(getEasyCoreApiPath() + 'login');
        return;
    }
    if (window.ECDesktop && typeof window.ECDesktop.openAccount === 'function') {
        window.ECDesktop.openAccount();
        return;
    }
    window.location.href = getEasyCoreApiPath() + 'login';
}

// 获取云名单列表
async function fetchCloudLists() {
    try {
        const url = getEasyCoreApiPath() + 'api/cloud-lists/list';
        console.log('请求云名单列表:', url);
        
        const response = await fetch(url, {
            method: 'GET',
            credentials: 'include'
        });
        
        console.log('云名单列表响应状态:', response.status);
        
        if (!response.ok) {
            const errorText = await response.text().catch(() => '无法读取错误信息');
            console.error('云名单列表请求失败:', response.status, errorText);
            throw new Error('获取云名单失败 (HTTP ' + response.status + ')');
        }
        
        const contentType = response.headers.get('content-type');
        if (!contentType || !contentType.includes('application/json')) {
            console.error('云名单列表响应不是JSON:', contentType);
            throw new Error('服务器返回非JSON数据');
        }
        
        const data = await response.json();
        console.log('云名单列表数据:', data);
        
        if (!data || typeof data !== 'object') {
            throw new Error('数据格式无效');
        }
        
        return data;
    } catch (error) {
        console.error('获取云名单失败:', error);
        return { success: false, error: error.message };
    }
}

// 获取并渲染云名单
async function fetchAndRenderCloudLists() {
    const container = document.getElementById('cloudListContainer');
    const emptyState = document.getElementById('cloudListEmpty');
    const cloudListSection = document.getElementById('cloudListSection');
    
    console.log('fetchAndRenderCloudLists 被调用');
    console.log('container:', container);
    console.log('emptyState:', emptyState);
    console.log('cloudListSection:', cloudListSection);
    
    if (!container || !emptyState || !cloudListSection) {
        console.error('fetchAndRenderCloudLists: 找不到必要的 DOM 元素');
        return;
    }
    
    // 重置 UI 状态
    cloudListSection.classList.remove('hidden');
    emptyState.classList.add('hidden');
    container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--text-dim);">加载中...</div>';
    
    try {
        console.log('开始获取云名单列表...');
        const result = await fetchCloudLists();
        console.log('云名单API返回:', result);
        
        // 检查返回结果是否有效
        if (!result) {
            container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--minus-btn-color);">加载失败：无返回数据</div>';
            return;
        }
        
        // 如果API明确返回了success: false
        if (result.success === false) {
            const errorMsg = result.error || '加载失败';
            container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--minus-btn-color);">加载失败：' + escapeHtml(errorMsg) + '</div>';
            return;
        }
        
        // 获取名单列表（兼容不同的返回格式）
        const lists = result.lists || result.data || [];
        console.log('提取的名单列表:', lists);
        
        if (!Array.isArray(lists)) {
            console.error('lists 不是数组:', lists);
            container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--minus-btn-color);">数据格式错误</div>';
            return;
        }
        
        renderCloudLists(lists);
    } catch (error) {
        console.error('获取并渲染云名单失败:', error);
        container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--minus-btn-color);">加载异常：' + escapeHtml(error.message) + '</div>';
    }
}

// 渲染云名单列表
function renderCloudLists(lists) {
    const container = document.getElementById('cloudListContainer');
    const emptyState = document.getElementById('cloudListEmpty');
    
    console.log('renderCloudLists 被调用, lists:', lists);
    
    if (!container || !emptyState) {
        console.error('renderCloudLists: 找不到 container 或 emptyState 元素');
        return;
    }
    
    if (!lists || lists.length === 0) {
        console.log('renderCloudLists: 显示空状态');
        container.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }
    
    emptyState.classList.add('hidden');
    
    try {
        const html = lists.map(list => `
            <div class="cloud-list-item" data-list-id="${escapeHtml(list.list_id)}">
                <div class="cloud-list-name">${escapeHtml(list.name)}</div>
                <div class="cloud-list-info">
                    <span>${escapeHtml(list.item_count || 0)}人</span>
                </div>
                <button class="cloud-list-select-btn" onclick="selectCloudList('${escapeHtml(list.list_id)}', this)">导入</button>
            </div>
        `).join('');
        
        console.log('renderCloudLists: 生成HTML长度:', html.length);
        console.log('renderCloudLists: 设置innerHTML前 container.innerHTML:', container.innerHTML.substring(0, 50));
        
        container.innerHTML = html;
        
        console.log('renderCloudLists: 设置innerHTML后 container.innerHTML:', container.innerHTML.substring(0, 50));
        console.log('renderCloudLists: container内子元素数量:', container.children.length);
        console.log('renderCloudLists: 成功渲染', lists.length, '个云名单');
    } catch (error) {
        console.error('renderCloudLists 渲染失败:', error);
        container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--minus-btn-color);">渲染失败：' + escapeHtml(error.message) + '</div>';
    }
}

// HTML转义
function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/&/g, '&amp;')
                         .replace(/</g, '&lt;')
                         .replace(/>/g, '&gt;')
                         .replace(/"/g, '&quot;')
                         .replace(/'/g, '&#039;');
}

// 选择云名单并导入
async function selectCloudList(listId, button) {
    console.log('selectCloudList 被调用, listId:', listId, 'button:', button);
    
    if (!listId || !button) {
        console.error('selectCloudList: 缺少 listId 或 button');
        return;
    }
    
    setButtonBusy(button, true, '导入中…');
    
    const listItem = button.closest('.cloud-list-item');
    if (listItem) {
        listItem.classList.add('loading');
    }
    
    console.log('开始导入云名单, listId:', listId);
    
    try {
        const pickUrl = getEasyCoreApiPath() + 'api/cloud-lists/pick?list_id=' + encodeURIComponent(listId);
        console.log('请求pick API:', pickUrl);
        
        const response = await fetch(pickUrl, {
            method: 'GET',
            credentials: 'include'
        });
        
        console.log('pick API响应状态:', response.status);
        
        if (!response.ok) {
            throw new Error('选择名单失败 (HTTP ' + response.status + ')');
        }
        
        const data = await response.json();
        console.log('pick API返回数据:', data);
        
        if (!data.token) {
            throw new Error('未获取到token');
        }
        
        console.log('开始通过token导入, token:', data.token);
        await importCloudListByToken(data.token);
        
        console.log('导入成功，关闭设置面板');
        closeSettings();
    } catch (error) {
        console.error('选择名单失败:', error);
        showCustomAlert('导入失败：' + error.message);
        
        // 恢复按钮状态
        setButtonBusy(button, false);
        if (listItem) {
            listItem.classList.remove('loading');
        }
    }
}

// 通过token导入云名单
async function importCloudListByToken(token) {
    try {
        const response = await fetch(getEasyCoreApiPath() + 'api/cloud-lists/get_names?token=' + token, {
            method: 'GET',
            credentials: 'include'
        });
        
        if (!response.ok) {
            throw new Error('获取名单失败');
        }
        
        const data = await response.json();
        
        if (!data.names || !Array.isArray(data.names)) {
            throw new Error('数据格式错误');
        }
        
        if (data.names.length === 0) {
            throw new Error('名单为空');
        }
        
        // 名单输入页已改成「新建计票」弹窗：把名单填进弹窗并打开它
        if (typeof openCreateTaskModal === 'function') {
            openCreateTaskModal(data.names);
        }
        const nameInputEl = document.getElementById('createTaskNames');
        if (nameInputEl) {
            nameInputEl.value = data.names.join('\n');
        }
        if (typeof switchCreateSource === 'function') switchCreateSource('manual');

        console.log('成功导入云名单，数量:', data.names.length);

        // 清除URL中的token
        const newUrl = window.location.origin + window.location.pathname;
        window.history.replaceState({}, document.title, newUrl);

        showCustomAlert('成功导入 ' + data.names.length + ' 人，请确认后创建计票', '提示');

        return true;
    } catch (error) {
        console.error('导入名单失败:', error);
        throw error;
    }
}

// 云名单入口：直接打开「开始计票」弹窗并切到云名单来源
function importFromCloudList() {
    if (typeof openCreateTaskModal === 'function') openCreateTaskModal();
    if (typeof switchCreateSource === 'function') switchCreateSource('cloud');
}

// 切换到账户标签页
function switchToAccountTab() {
    const tabs = document.querySelectorAll('.settings-tab');
    const tabContents = document.querySelectorAll('.settings-tab-content');
    
    tabs.forEach(tab => tab.classList.remove('active'));
    tabContents.forEach(content => content.classList.remove('active'));
    
    const accountTab = document.querySelector('[data-tab="account"]');
    const accountContent = document.getElementById('accountTab');
    
    if (accountTab) accountTab.classList.add('active');
    if (accountContent) accountContent.classList.add('active');
}

// 初始化标签页切换
function initTabs() {
    const tabs = document.querySelectorAll('.settings-tab');
    const tabContents = document.querySelectorAll('.settings-tab-content');
    
    tabs.forEach(tab => {
        tab.addEventListener('click', function() {
            const tabName = this.getAttribute('data-tab');
            
            tabs.forEach(t => t.classList.remove('active'));
            tabContents.forEach(c => c.classList.remove('active'));
            
            this.classList.add('active');
            const targetContent = document.getElementById(tabName + 'Tab');
            if (targetContent) {
                targetContent.classList.add('active');
            }
        });
    });
}

// ==================== 桌面端（EasyClassDesktop）适配 ====================

// 本地名单模态选中后：刷新设置页本地名单；若新建计票弹窗开着，切到名单来源并选中该名单
function handleDesktopLocalListSelected(list) {
    if (!isDesktopLocal()) return;
    fetchAndRenderCloudLists();
    const modal = document.getElementById('createTaskModal');
    if (modal && modal.classList.contains('show')) {
        if (typeof switchCreateSource === 'function') switchCreateSource('cloud');
        if (typeof loadCloudListsForCreate === 'function') {
            loadCloudListsForCreate(list && list.id != null ? list.id : null);
        }
    }
}

// 本地名单内容变化（例如在编辑名单里保存到本地名单）后刷新相关下拉与列表
function refreshDesktopLocalLists() {
    if (!isDesktopLocal()) return;
    fetchAndRenderCloudLists();
    const modal = document.getElementById('createTaskModal');
    if (modal && modal.classList.contains('show')) {
        const select = document.getElementById('createTaskCloudList');
        const current = select && select.value ? select.value : null;
        if (typeof loadCloudListsForCreate === 'function') loadCloudListsForCreate(current);
    }
}

// 桌面模式初始化：在 ECDesktop.ready 完成后调用（见 events.js）
function initDesktopIntegration() {
    if (!isDesktopApp() || window.__ecDesktopIntegrationBound) return;
    window.__ecDesktopIntegrationBound = true;

    // 账号中心关闭后刷新用户信息与名单列表
    window.addEventListener('ec-account-changed', function () {
        fetchUserInfo();
    });

    // 本地名单模态选中名单（desktop.js 派发）
    window.addEventListener('ec-local-list-selected', function (ev) {
        handleDesktopLocalListSelected(ev ? ev.detail : null);
    });

    // 桌面端暂不支持从易点名网页导入（需要跳出到云端站点）
    const randamerBtn = document.getElementById('createRandamerImportBtn');
    if (randamerBtn) randamerBtn.classList.add('hidden');

    if (!isDesktopLocal()) return;

    const openLocalLists = function () {
        if (window.ECDesktop && typeof window.ECDesktop.openLocalLists === 'function') {
            window.ECDesktop.openLocalLists();
        }
    };

    const manageBtn = document.getElementById('manageLocalListsBtn');
    if (manageBtn) {
        manageBtn.classList.remove('hidden');
        manageBtn.addEventListener('click', openLocalLists);
    }
    const manageCreateBtn = document.getElementById('manageLocalListsFromCreateBtn');
    if (manageCreateBtn) {
        manageCreateBtn.classList.remove('hidden');
        manageCreateBtn.addEventListener('click', openLocalLists);
    }

    const setText = function (id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    };
    setText('cloudListTitle', '本地名单');
    setText('cloudListEmptyTitle', '暂无本地名单');
    setText('cloudListEmptyDesc', '点击「管理本地名单」创建');
    setText('createSourceCloud', '选择本地名单');
    setText('createCloudListHint', '本地名单保存在本机，可在「管理本地名单」中维护。绑定名单后，名单增删人会同步到本次计票，票数按姓名保留。');

    const outSpan = document.querySelector('#accountLoggedOut .account-logged-out-text span');
    if (outSpan) outSpan.textContent = '本地模式无需登录，可直接使用下方本地名单';
    const saveNamesBtn = document.getElementById('saveCloudNamesBtn');
    if (saveNamesBtn) saveNamesBtn.classList.remove('hidden');
    const saveBtnSpan = document.querySelector('#saveCloudNamesBtn span');
    if (saveBtnSpan) saveBtnSpan.textContent = '保存到本地名单';
    const saveModalTitle = document.querySelector('#saveCloudNamesModal .prompt-title');
    if (saveModalTitle) saveModalTitle.textContent = '保存到本地名单';
    const createDesc = document.querySelector('#createNewListOption .save-cloud-option-desc');
    if (createDesc) createDesc.textContent = '创建新的本地名单';
    const overwriteDesc = document.querySelector('#overwriteListOption .save-cloud-option-desc');
    if (overwriteDesc) overwriteDesc.textContent = '选择一个已有的本地名单覆盖';
}

// 初始化账户系统集成
function initAccountSystem() {
    initTabs();
    
    const accountLoginBtn = document.getElementById('accountLoginBtn');
    const accountLogoutBtn = document.getElementById('accountLogoutBtn');
    
    if (accountLoginBtn) {
        accountLoginBtn.addEventListener('click', handleLogin);
    }
    
    if (accountLogoutBtn) {
        accountLogoutBtn.addEventListener('click', () => {
            if (isGuest) handleLogin();      // 游客 -> 登录/注册正式账号
            else handleLogout();
        });
    }
    
    // 不在这里取用户信息：/api/user/info 与 /api/counter/tasks 都会在「无会话」时
    // 自动开游客账号，两个请求并发会各建一个游客、后写的 Cookie 覆盖先写的，
    // 表现为「刚建的计票任务凭空消失」。改由 bootstrapTasks() 在首个云端请求
    // 拿到 Cookie 之后再串行调用（见 tasks.js）。
}

// 在页面加载完成后初始化
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAccountSystem);
} else {
    initAccountSystem();
}
