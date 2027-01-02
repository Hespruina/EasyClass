let shifouzaiyunxing = false;
let dingshiqiID;
let yuanchengma;
let xingming = [];
let nameGenders = Object.create(null); // 姓名 → 'male'（男）/ 'female'（女）；未设置的名字不在此表中
let drawGenderFilter = 'all';          // 抽选性别筛选：'all'（不限制）/ 'male'（只抽男生）/ 'female'（只抽女生）

// ===== 名单来源状态（本地 / 云名单） =====
// 'local'：名单来自手机上传、手机扫码、一次性 token 导入或本地编辑；
// 'cloud'：名单来自云名单，且会在每次启动时按上次选中的云名单重新拉取。
let listSourceMode = 'local';
let currentCloudList = null;   // 当前云名单 { list_id, name }
// 当前分组依据（小组包）：
// { kind: 'manual' | 'auto', package_id, seat_chart_id, list_id, name,
//   groups: [{ id, name, members: [姓名] }] }
// manual = 控制台里手工维护的小组包；auto = 由座位表实时派生的只读包。
let currentGroupPackage = null;
// 从本地存储恢复、待联网补全详情的包标识 { kind, package_id, seat_chart_id, name }
let pendingGroupPackage = null;
// 按组抽选：enabled=false 或 groupIds 为空 = 不挑小组（等同不过滤）
let drawGroupFilter = { enabled: false, groupIds: [] };
let groupMemberCache = null;   // 已选小组成员集合的缓存，选组/换名单时置空
let cloudListsCache = [];      // 云名单面板最近一次拉到的名单
let cloudGroupPackagesCache = []; // 第二步拉到的小组包（手动包 + 座位表派生的自动包）
let dangqianshixian = 0;
let paichuleibiao = [];
let availableNamesCache = []; // 可用名单缓存（已排除保护池），点名定时器只从此数组取值
let protectionPoolSize = 5;

// ===== 洗牌随机源（详见 makeShuffleRng / prefetchCloudSeed） =====
// 每次点名开始前洗一次牌，洗牌的随机源优先用 EasyCore 下发的 128 位种子。
// 预取而不是"开点前现取"：现取要等一次网络往返，老师按下开始时就会卡顿。
// pendingCloudSeed 是已经拿到、尚未消费的种子；consumed 用来避免同一个种子被用两次。
let pendingCloudSeed = '';
let pendingCloudSeedAt = 0;
let cloudSeedInFlight = false;
let lastCloudSeedSource = 'local';
// 上一次真正消费掉的种子：新一轮开始时如果新种子还没回来，用它兜底
// （用户明确要求"没来得及就使用旧的"）。本地熵始终参与混合，复用不会退化。
let lastUsedCloudSeed = '';
// 本轮点名使用的种子与耗时 —— 停表后的二次抽取要用它们再算一次新种子
let activeDrawSeed = '';
let drawStartedAt = 0;
let drawElapsedMs = 0;
const CLOUD_SEED_TIMEOUT_MS = 4000;
// 种子超过这个时间就不再使用：它是一次一发的随机凭证，放太久既没必要也不干净。
const CLOUD_SEED_MAX_AGE_MS = 10 * 60 * 1000;
// 停表后二次抽取的窗口占剩余候选人的比例（2/3）。
// 例：剩 31 人 → ceil(31×2/3)=21 → 取中奖者前 10 + 自己 + 后 10，共 21 人。
const FINAL_WINDOW_RATIO = 2 / 3;
let isNamesLoaded = false;  // 标记是否已从手机端获取名单
let localStorageEnabled = true; // 本地保存数据开关状态
let isLoggedIn = false; // 用户登录状态
let isGuest = false;    // 是否游客账号
let currentUser = null; // 当前用户信息 {user_id, name, email, avatar_url}
let broadcastEnabled = false;          // 自定义播报消息开关
let broadcastPrefixes = [];            // 播报可用前缀文本列表（含 {name} 占位符）
let isBroadcastOverlayVisible = false; // 点名播报遮罩显示状态

// 名单限制（与云端 EasyCore 保持一致）
const MAX_NAMES_COUNT = 1000; // 名单人数上限
const MIN_NAME_LENGTH = 1;    // 单个名字最少字数
const MAX_NAME_LENGTH = 5;    // 单个名字最多字数

// 校验单个名字长度是否符合要求（按 Unicode 字符数计算）
function isValidNameLength(name) {
    const len = [...name].length;
    return len >= MIN_NAME_LENGTH && len <= MAX_NAME_LENGTH;
}

/* ==================== 性别相关工具 ==================== */
// 内部取值统一为 'male' / 'female' / null（未设置）
const GENDER_SYMBOLS = { male: '♂', female: '♀' };
const GENDER_TEXTS = { male: '男', female: '女' };
const GENDER_LABEL_MAP = {
    '男': 'male', '男生': 'male', '男同学': 'male', '♂': 'male', 'm': 'male', 'male': 'male',
    '女': 'female', '女生': 'female', '女同学': 'female', '♀': 'female', 'f': 'female', 'female': 'female'
};
const GENDER_FILTER_TEXT = { all: '不限制', male: '只抽男生', female: '只抽女生' };

function normalizeGender(value) {
    return (value === 'male' || value === 'female') ? value : null;
}

// 未设置 → 男 → 女 → 未设置 的三态循环
function nextGender(gender) {
    const g = normalizeGender(gender);
    if (g === null) return 'male';
    if (g === 'male') return 'female';
    return null;
}

function applyGenderButtonStyle(btn, gender) {
    const g = normalizeGender(gender);
    btn.classList.remove('gender-male', 'gender-female');
    if (g === 'male') btn.classList.add('gender-male');
    else if (g === 'female') btn.classList.add('gender-female');
    btn.textContent = g ? GENDER_SYMBOLS[g] : '－';
    btn.title = '性别：' + (g ? GENDER_TEXTS[g] : '未设置') + '（点击切换）';
    btn.setAttribute('aria-label', btn.title);
}

// 性别的人类可读描述，如「♂ 男」「未设置」
function genderLabel(gender) {
    const g = normalizeGender(gender);
    return g ? GENDER_SYMBOLS[g] + ' ' + GENDER_TEXTS[g] : '未设置';
}

// 解析单行「张三 男」「张三，女」「张三,男」「张三♂」等写法
// 返回 { name, gender }；gender 为 null 表示该行没识别到性别标签
function parseNameWithGender(line) {
    const raw = (line || '').trim();
    if (!raw) return { name: '', gender: null };

    // 1) 空格 / 逗号 / 顿号 / 制表符 分隔的性别标签
    const m = raw.match(/^(.*?)[\s,，、\t]+([^\s,，、\t]+)$/);
    if (m) {
        const label = m[2].trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(GENDER_LABEL_MAP, label)) {
            return { name: m[1].trim(), gender: GENDER_LABEL_MAP[label] };
        }
    }

    // 2) 性别符号紧贴名字，如「张三♂」
    const last = raw.slice(-1).toLowerCase();
    if (last === '♂' || last === '♀') {
        return { name: raw.slice(0, -1).trim(), gender: GENDER_LABEL_MAP[last] };
    }

    return { name: raw, gender: null };
}

// 用平行性别数组重建「姓名 → 性别」表；长度不足/非法值按未设置处理
function setGendersFromArray(names, genders) {
    const map = Object.create(null);
    const list = Array.isArray(genders) ? genders : [];
    (names || []).forEach((name, i) => {
        const g = normalizeGender(list[i]);
        if (g) map[name] = g;
    });
    nameGenders = map;
}

// 清空全部性别记录
function clearGenders() {
    nameGenders = Object.create(null);
}

// 把「姓名 → 性别」表导出成与 names 下标对齐的数组
function buildGendersArray(names) {
    return (names || []).map(name => nameGenders[name] || null);
}

// 按当前抽选性别过滤，判断某个名字是否可被抽中
function matchesGenderFilter(name) {
    if (drawGenderFilter === 'all') return true;
    return nameGenders[name] === drawGenderFilter;
}

// WebSocket连接相关变量
let socket;
let savedCode = ''; // 保存的code，用于重连
let isConnecting = false; // 防止重复连接的标志
let reconnectTimer = null; // 重连定时器
let codeTimeoutTimer = null; // 获取code超时定时器
let reconnectFailCount = 0; // 重连失败计数器
const MAX_RECONNECT_FAILS = 3; // 最大重连失败次数，超过则判定code过期
const CODE_TIMEOUT = 3300; // 3.3秒超时时间
let isCodeRefreshing = false; // 防止重复点击刷新

// 断线重连节奏（与易积分 / 易排座 / 易计票 / 易任务一致）：
// 第 1 次立刻重连，之后 1s 起翻倍封顶 2s，连续失败超 10 次则固定每 1s 试一次
const RETRY_BURST = 10;
const RETRY_STEP = 1000;
const RETRY_CAP = 2000;
const RETRY_STEADY = 1000;
let dropFails = 0; // 连续失败次数，连上即清零

/* 第 n 次重试前该等多久：首次 0ms（掉线立刻重连） */
function nextRetryDelay() {
    dropFails += 1;
    if (dropFails === 1) return 0;
    if (dropFails > RETRY_BURST) return RETRY_STEADY;
    return Math.min(RETRY_STEP * Math.pow(2, dropFails - 2), RETRY_CAP);
}

// 是否运行在 EasyClassDesktop 客户端环境（由桌面端服务注入标记）
function isDesktopApp() {
    return !!(window.__EASYCLASS_DESKTOP__ || window.__EASYCLASS_APP__);
}

function getCloudWsBase() {
    if (window.__EASYCLASS_CLOUD_WS_BASE__) return String(window.__EASYCLASS_CLOUD_WS_BASE__).replace(/\/$/, '');
    const bases = window.__EASYCLASS_CLOUD_WS_BASES__ || [];
    if (bases.length) return String(bases[0]).replace(/\/$/, '');
    return '';
}

function getPhonePageOrigin() {
    if (isDesktopApp() && window.__EASYCLASS_CLOUD_ORIGIN__) {
        return String(window.__EASYCLASS_CLOUD_ORIGIN__).replace(/\/$/, '');
    }
    return window.location.origin;
}

function buildPhoneQrImageUrl(code) {
    const target = getPhonePageOrigin() + '/randamer/phone/index.html?code=' + encodeURIComponent(code || '');
    return 'https://api.pwmqr.com/qrcode/create/?url=' + encodeURIComponent(target);
}

function showRemoteQr(code) {
    const container = document.querySelector('.erweimacontaner');
    const codeEl = document.getElementById('yuanchengma');
    const img = document.getElementById('erweimaimage');
    if (!code) {
        hideRemoteQr();
        return;
    }
    if (codeEl) codeEl.textContent = `遥控码：${code}`;
    if (img) img.src = buildPhoneQrImageUrl(code);
    if (container) container.classList.remove('hidden');
}

function hideRemoteQr() {
    const container = document.querySelector('.erweimacontaner');
    const codeEl = document.getElementById('yuanchengma');
    if (container) container.classList.add('hidden');
    if (codeEl) codeEl.textContent = '';
}

// 客户端模式下启动加载文案改为「正在加载...」，并隐藏返回首页按钮
if (isDesktopApp()) {
    const loadingTextEl = document.querySelector('.loading-text');
    if (loadingTextEl) loadingTextEl.textContent = '正在加载...';
    const homeBtnContainer = document.querySelector('.home-button-container');
    if (homeBtnContainer) {
        homeBtnContainer.style.display = 'none';
        // 隐藏「返回首页」后左下角会空出一档，把后面的按钮（背景音乐）左移补位，保持 50px 间距
        const musicDockContainer = document.querySelector('.music-dock-container');
        if (musicDockContainer) musicDockContainer.style.left = '120px';
    }
}

// 构造原生 WebSocket URL（支持查询参数）
function getWsUrl(params = {}) {
    if (isDesktopApp()) {
        // 优先连接本地 EasyCore 常驻中继（复用云端长连接，遥控码即时返回）
        if (window.__EASYCLASS_LOCAL_WS_URL__) {
            let localUrl = String(window.__EASYCLASS_LOCAL_WS_URL__);
            const localQuery = new URLSearchParams(params).toString();
            if (localQuery) localUrl += '?' + localQuery;
            return localUrl;
        }
        const cloudBase = getCloudWsBase();
        if (cloudBase) {
            let url = cloudBase + '/api/randamer/ws';
            const query = new URLSearchParams(params).toString();
            if (query) url += '?' + query;
            return url;
        }
    }
    const basePath = getApiBasePath();
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let url = protocol + '//' + window.location.host + basePath + 'api/randamer/ws';
    const query = new URLSearchParams(params).toString();
    if (query) url += '?' + query;
    return url;
}

// 安全发送 JSON 消息（内部检查连接状态）
function wsSend(data) {
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(data));
        return true;
    }
    return false;
}

// 安全关闭 WebSocket（先清除回调再关闭，避免触发重连）
function wsSafeClose() {
    if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try { socket.close(); } catch(e) {}
        socket = null;
    }
}

// 处理待处理的 token 请求
function handlePendingToken() {
    if (window.pendingToken) {
        console.log('处理待处理的 token 请求:', window.pendingToken);
        requestNamesFromEasyCore(window.pendingToken);
        window.pendingToken = null;
    }
}

// 遥控码刷新动画函数

// 通用弹窗函数
function showCustomAlert(message, title = '提示') {
    const modal = document.getElementById('customAlertModal');
    const titleEl = document.getElementById('customAlertTitle');
    const textEl = document.getElementById('customAlertText');
    
    titleEl.textContent = title;
    textEl.textContent = message;
    modal.classList.add('show');
}

function closeCustomAlert() {
    const modal = document.getElementById('customAlertModal');
    const promptPanel = modal.querySelector('.prompt-panel');
    
    promptPanel.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    setTimeout(() => {
        modal.classList.remove('show');
        modal.classList.remove('hiding');
        promptPanel.style.animation = '';
    }, 300);
}

// 通用确认弹窗函数
let customConfirmCallback = null;

function showCustomConfirm(message, callback, title = '确认') {
    const modal = document.getElementById('customConfirmModal');
    const titleEl = document.getElementById('customConfirmTitle');
    const textEl = document.getElementById('customConfirmText');
    
    titleEl.textContent = title;
    textEl.innerHTML = message;
    customConfirmCallback = callback;
    modal.classList.add('show');
}

function closeCustomConfirm() {
    const modal = document.getElementById('customConfirmModal');
    const promptPanel = modal.querySelector('.prompt-panel');
    
    promptPanel.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    setTimeout(() => {
        modal.classList.remove('show');
        modal.classList.remove('hiding');
        promptPanel.style.animation = '';
    }, 300);
}

function handleCustomConfirmOk() {
    closeCustomConfirm();
    if (customConfirmCallback) {
        customConfirmCallback(true);
        customConfirmCallback = null;
    }
}

function handleCustomConfirmCancel() {
    closeCustomConfirm();
    if (customConfirmCallback) {
        customConfirmCallback(false);
        customConfirmCallback = null;
    }
}

// showCustomConfirm 的 Promise 版本，便于在 async 流程里等待用户选择
function askConfirm(message, title = '确认') {
    return new Promise((resolve) => {
        showCustomConfirm(message, (confirmed) => resolve(!!confirmed), title);
    });
}

// 检查本地保存开关状态
function checkLocalStorageEnabled() {
    const saved = localStorage.getItem('localStorageEnabled');
    if (saved === null) {
        // 首次访问，默认开启
        localStorageEnabled = true;
        localStorage.setItem('localStorageEnabled', 'true');
    } else {
        localStorageEnabled = saved === 'true';
    }
    return localStorageEnabled;
}

// 保存数据到本地存储
function saveToLocalStorage() {
    if (!localStorageEnabled) {
        // 如果关闭本地保存，只保存开关状态为false
        localStorage.setItem('localStorageEnabled', 'false');
        // 清除其他数据
        localStorage.removeItem('xingming');
        localStorage.removeItem('xingmingGenders');
        localStorage.removeItem('drawGenderFilter');
        localStorage.removeItem('protectionPoolSize');
        localStorage.removeItem('isNamesLoaded');
        localStorage.removeItem('customBroadcastEnabled');
        // 云名单状态同样不保留：关掉本地保存就没法记住"上次用的是哪份云名单"
        localStorage.removeItem('listSourceMode');
        localStorage.removeItem('currentCloudList');
        localStorage.removeItem('currentGroupPackage');
        localStorage.removeItem('drawGroupFilter');
        return;
    }
    // 开启状态下保存所有数据
    localStorage.setItem('localStorageEnabled', 'true');
    localStorage.setItem('xingming', JSON.stringify(xingming));
    localStorage.setItem('xingmingGenders', JSON.stringify(nameGenders));
    localStorage.setItem('drawGenderFilter', drawGenderFilter);
    localStorage.setItem('protectionPoolSize', protectionPoolSize.toString());
    localStorage.setItem('isNamesLoaded', isNamesLoaded.toString());
    // 云名单状态：模式 + 上次选中的云名单 + 分组依据（小组包）+ 按组抽选
    localStorage.setItem('listSourceMode', listSourceMode);
    localStorage.setItem('currentCloudList', currentCloudList ? JSON.stringify(currentCloudList) : '');
    localStorage.setItem('currentGroupPackage', currentGroupPackage ? JSON.stringify({
        kind: currentGroupPackage.kind,
        package_id: currentGroupPackage.package_id,
        seat_chart_id: currentGroupPackage.seat_chart_id,
        name: currentGroupPackage.name || '',
    }) : '');
    localStorage.setItem('drawGroupFilter', JSON.stringify({
        enabled: !!drawGroupFilter.enabled,
        groupIds: (drawGroupFilter.groupIds || []).slice(),
    }));
}

// 从本地存储加载数据
function loadFromLocalStorage() {
    // 先检查开关状态
    const enabled = localStorage.getItem('localStorageEnabled');
    if (enabled === 'false') {
        localStorageEnabled = false;
        return false; // 表示没有加载数据
    }
    
    localStorageEnabled = true;
    
    const savedXingming = localStorage.getItem('xingming');
    const savedGenders = localStorage.getItem('xingmingGenders');
    const savedGenderFilter = localStorage.getItem('drawGenderFilter');
    const savedPoolSize = localStorage.getItem('protectionPoolSize');
    const savedIsNamesLoaded = localStorage.getItem('isNamesLoaded');
    
    let hasData = false;
    
    if (savedXingming) {
        try {
            xingming = JSON.parse(savedXingming);
            hasData = true;
        } catch (e) {
            console.error('解析保存的名单失败:', e);
        }
    }
    
    if (savedGenders) {
        try {
            const parsed = JSON.parse(savedGenders);
            // 用无原型对象兜底，避免姓名恰好叫 constructor 之类的键名踩到 Object 原型
            nameGenders = Object.assign(Object.create(null), parsed && typeof parsed === 'object' ? parsed : {});
            // 名单已被替换时，抹掉不属于当前名单的性别记录
            const currentSet = new Set(xingming || []);
            Object.keys(nameGenders).forEach(name => {
                if (!currentSet.has(name) || !normalizeGender(nameGenders[name])) delete nameGenders[name];
            });
        } catch (e) {
            console.error('解析保存的性别数据失败:', e);
            clearGenders();
        }
    }
    
    if (savedGenderFilter === 'male' || savedGenderFilter === 'female' || savedGenderFilter === 'all') {
        drawGenderFilter = savedGenderFilter;
    }
    
    if (savedPoolSize) {
        protectionPoolSize = parseInt(savedPoolSize, 10);
        hasData = true;
    }
    
    if (savedIsNamesLoaded === 'true') {
        isNamesLoaded = true;
        hasData = true;
    }

    // 名单来源（本地 / 云名单）相关状态
    restoreListSourceStateFromLocal();

    updateGenderFilterUI();
    updateGroupFilterUI();
    return hasData;
}

// 从本地存储恢复「名单来源」状态：模式 + 上次选中的云名单 + 分组依据 + 按组抽选
// 只恢复标识信息，分组明细要等联网后由 syncCurrentGroupPackage() 补全
function restoreListSourceStateFromLocal() {
    listSourceMode = (localStorage.getItem('listSourceMode') === 'cloud') ? 'cloud' : 'local';

    currentCloudList = null;
    const savedCloudList = localStorage.getItem('currentCloudList');
    if (savedCloudList) {
        try {
            const parsed = JSON.parse(savedCloudList);
            if (parsed && parsed.list_id !== undefined && parsed.list_id !== null && parsed.list_id !== '') {
                currentCloudList = { list_id: parsed.list_id, name: String(parsed.name || '') };
            }
        } catch (e) {
            console.warn('解析保存的云名单信息失败:', e);
        }
    }
    // 只有模式没有名单：退回本地，免得启动时无目标可拉
    if (listSourceMode === 'cloud' && !currentCloudList) {
        listSourceMode = 'local';
    }

    currentGroupPackage = null;
    pendingGroupPackage = null;
    // 旧版本把「座位表」当分组依据保存过，键名不同且语义已变，直接丢弃
    localStorage.removeItem('currentSeatChart');
    if (listSourceMode === 'cloud') {
        const savedPackage = localStorage.getItem('currentGroupPackage');
        if (savedPackage) {
            try {
                const parsed = JSON.parse(savedPackage);
                const toPos = v => {
                    const n = Number(v);
                    return (Number.isFinite(n) && n > 0) ? n : null;
                };
                const kind = parsed && (parsed.kind === 'manual' || parsed.kind === 'auto') ? parsed.kind : '';
                const packageId = parsed ? toPos(parsed.package_id) : null;
                const chartId = parsed ? toPos(parsed.seat_chart_id) : null;
                if ((kind === 'manual' && packageId) || (kind === 'auto' && chartId)) {
                    pendingGroupPackage = {
                        kind: kind,
                        package_id: kind === 'manual' ? packageId : null,
                        seat_chart_id: kind === 'auto' ? chartId : null,
                        name: String(parsed.name || ''),
                    };
                    currentGroupPackage = {
                        kind: pendingGroupPackage.kind,
                        package_id: pendingGroupPackage.package_id,
                        seat_chart_id: pendingGroupPackage.seat_chart_id,
                        list_id: null,
                        name: pendingGroupPackage.name,
                        groups: [],
                    };
                }
            } catch (e) {
                console.warn('解析保存的分组依据失败:', e);
            }
        }
    }

    drawGroupFilter = { enabled: false, groupIds: [] };
    const savedGroupFilter = localStorage.getItem('drawGroupFilter');
    if (savedGroupFilter) {
        try {
            const parsed = JSON.parse(savedGroupFilter);
            if (parsed && Array.isArray(parsed.groupIds)) {
                const ids = parsed.groupIds.map(Number).filter(n => Number.isFinite(n));
                drawGroupFilter = { enabled: !!parsed.enabled && ids.length > 0, groupIds: ids };
            }
        } catch (e) {
            console.warn('解析保存的按组抽选状态失败:', e);
        }
    }
    groupMemberCache = null;
}

// 更新防重复保护池显示
function updateProtectionPoolDisplay() {
    const protectionPoolList = document.getElementById('protectionPoolList');
    const protectionPoolCount = document.getElementById('protectionPoolCount');
    const protectionPoolPanel = document.getElementById('protectionPoolPanel');

    if (!protectionPoolList || !protectionPoolCount || !protectionPoolPanel) return;

    const currentItems = Array.from(protectionPoolList.querySelectorAll('.protection-pool-item'));

    // 计算面板的目标高度
    const calculatePanelHeight = (itemCount) => {
        const panelPadding = 40;      // 上下padding 20+20
        const headerHeight = 46;      // 标题高度 (约36px) + margin-bottom 15 - 重叠部分
        const countHeight = 26;       // 计数区域高度 (约16px) + margin-top 10
        const itemHeight = 42;        // 列表项实际高度 (padding 10+10 + 内容约22)
        const gapHeight = 8;          // 列表项间距
        const emptyStateHeight = 58;  // 空状态提示高度 (padding 20+20 + 内容约18)

        if (itemCount === 0) {
            return panelPadding + headerHeight + emptyStateHeight + countHeight;
        }

        const listHeight = itemCount * itemHeight + (itemCount - 1) * gapHeight;
        const maxListHeight = 300;
        const actualListHeight = Math.min(listHeight, maxListHeight);
        return panelPadding + headerHeight + actualListHeight + countHeight;
    };

    if (paichuleibiao.length === 0) {
        if (currentItems.length > 0) {
            currentItems.forEach(item => {
                item.style.opacity = '0';
                item.style.transform = 'translateX(-10px)';
            });
            setTimeout(() => {
                protectionPoolList.innerHTML = '<div class="protection-pool-empty">暂无已点名单</div>';
                protectionPoolList.style.maxHeight = '50px';
                // 更新面板高度
                protectionPoolPanel.style.height = `${calculatePanelHeight(0)}px`;
            }, 300);
        } else {
            protectionPoolList.innerHTML = '<div class="protection-pool-empty">暂无已点名单</div>';
            protectionPoolList.style.maxHeight = '50px';
            // 更新面板高度
            protectionPoolPanel.style.height = `${calculatePanelHeight(0)}px`;
        }
    } else {
        const emptyDiv = protectionPoolList.querySelector('.protection-pool-empty');
        if (emptyDiv) {
            emptyDiv.remove();
        }

        // 获取当前DOM中的名字列表
        const currentNames = currentItems.map(item => item.textContent);

        // 找出需要移除的名字（不在新列表中的）
        const namesToRemove = currentNames.filter(name => !paichuleibiao.includes(name));

        // 找出需要添加的名字（不在当前DOM中的）
        const namesToAdd = paichuleibiao.filter(name => !currentNames.includes(name));

        // 同时进行移除和添加动画

        // 移除旧元素（带动画）
        currentItems.forEach(item => {
            if (namesToRemove.includes(item.textContent)) {
                item.style.opacity = '0';
                item.style.transform = 'translateX(-10px)';
                setTimeout(() => {
                    item.remove();
                }, 300);
            }
        });

        // 立即添加新元素（同时进行动画）
        namesToAdd.forEach((name) => {
            const item = document.createElement('div');
            item.className = 'protection-pool-item';
            item.textContent = name;
            item.style.opacity = '0';
            item.style.transform = 'translateX(-10px)';
            protectionPoolList.appendChild(item);

            // 强制重排后添加动画
            item.offsetHeight;
            item.style.opacity = '1';
            item.style.transform = 'translateX(0)';
        });

        const itemHeight = 42;
        const gapHeight = 8;
        const totalHeight = paichuleibiao.length * itemHeight + (paichuleibiao.length - 1) * gapHeight;
        const maxHeight = Math.min(totalHeight, 300);

        protectionPoolList.style.transition = 'max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1)';
        protectionPoolList.style.maxHeight = `${maxHeight}px`;

        // 更新面板高度
        protectionPoolPanel.style.height = `${calculatePanelHeight(paichuleibiao.length)}px`;

        // 滚动到底部
        setTimeout(() => {
            protectionPoolList.scrollTop = protectionPoolList.scrollHeight;
        }, 50);
    }

    protectionPoolCount.textContent = `${paichuleibiao.length} / ${protectionPoolSize}`;
}

// 更新按钮状态（未获取名单时禁用）
function updateButtonState() {
    const kaishianniu = document.getElementById('kaishianniu');
    const tingzhianniu = document.getElementById('tingzhianniu');
    const xingmingxianshi = document.getElementById('xingmingxianshi');
    const erweimaContainer = document.querySelector('.erweimacontaner');
    const inputNameListBtn = document.getElementById('inputNameListBtn');

    if (!isNamesLoaded) {
        // 未获取名单，禁用按钮
        if (kaishianniu) {
            kaishianniu.disabled = true;
            kaishianniu.textContent = '请扫码上传名单';
            kaishianniu.style.opacity = '0.6';
            kaishianniu.style.cursor = 'not-allowed';
        }
        if (tingzhianniu) {
            tingzhianniu.disabled = true;
        }
        if (xingmingxianshi) {
            xingmingxianshi.textContent = '等待名单上传...';
        }
        // 添加二维码水波纹效果
        if (erweimaContainer) {
            erweimaContainer.classList.add('ripple-effect');
        }
        // 为名单编辑按钮添加水波纹效果
        if (inputNameListBtn) {
            inputNameListBtn.classList.add('ripple-effect');
        }
    } else {
        // 已获取名单，启用按钮
        if (kaishianniu) {
            kaishianniu.disabled = false;
            kaishianniu.textContent = '开始';
            kaishianniu.style.opacity = '1';
            kaishianniu.style.cursor = 'pointer';
        }
        if (tingzhianniu) {
            tingzhianniu.disabled = false;
        }
        // 移除二维码水波纹效果
        if (erweimaContainer) {
            erweimaContainer.classList.remove('ripple-effect');
        }
        // 移除名单编辑按钮水波纹效果
        if (inputNameListBtn) {
            inputNameListBtn.classList.remove('ripple-effect');
        }
        // 隐藏气泡提示框
        hideTooltips();
    }
}

// 隐藏所有气泡提示框
function hideTooltips() {
    const tooltips = document.querySelectorAll('.tooltip-bubble');
    tooltips.forEach(tooltip => {
        tooltip.style.opacity = '0';
        tooltip.style.visibility = 'hidden';
    });
}

// 从 names.txt 文件中读取姓名（已禁用，等待手机端上传）
async function duquXingming() {
    // 不再从文件读取，等待手机端上传名单
    console.log('等待手机端上传名单...');
    updateButtonState();
}

// 从手机端接收名单
function setNamesFromPhone(names, genders) {
    if (names && names.length > 0) {
        xingming = names;
        setGendersFromArray(names, genders);
        isNamesLoaded = true;
        console.log('从手机端接收名单:', xingming);

        // 手机上传属于"本地来源"，清掉云名单状态
        applyLocalListMode();

        // 保存到本地存储
        saveToLocalStorage();

        // 更新滑块的最大值为总人数
        updateSliderMax();

        // 名单已更新，重新缓存可用名单（点名运行中也能立即生效）
        rebuildAvailableNamesCache();

        // 更新显示
        const xingmingxianshi = document.getElementById('xingmingxianshi');
        if (xingmingxianshi && xingming.length > 0) {
            xingmingxianshi.textContent = '名单已就绪';
        }

        // 更新按钮状态（启用按钮）
        updateButtonState();

        // 通知服务端名单已获取
        if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
            wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
        }
    }
}

// 显示名单选择弹窗
function showNameSelectModal() {
    const modal = document.getElementById('nameSelectModal');
    
    modal.style.display = 'block';
    modal.offsetHeight;
    modal.classList.add('show');
}

// 隐藏名单选择弹窗
function hideNameSelectModal() {
    const modal = document.getElementById('nameSelectModal');
    const nameSelectContent = modal.querySelector('.name-select-content');
    nameSelectContent.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('hiding');
        nameSelectContent.style.animation = '';
    }, 300);
}

// 显示放大版二维码弹窗
function showQrModal() {
    const modal = document.getElementById('qrModal');
    const qrImage = document.getElementById('uploadQrCode');
    const erweimaContainer = document.querySelector('.erweimacontaner');

    // 没有拿到 code 或服务器断开时不展示二维码
    if (!yuanchengma || !erweimaContainer || erweimaContainer.classList.contains('hidden')) {
        showCustomAlert('当前未获取到遥控码，请等待服务器连接后再试。');
        return;
    }

    // 设置二维码图片为当前的二维码
    const erweimaimage = document.getElementById('erweimaimage');
    if (erweimaimage) {
        qrImage.src = erweimaimage.src;
    }
    
    modal.style.display = 'block';
    modal.offsetHeight;
    modal.classList.add('show');
}

// 隐藏放大版二维码弹窗
function hideQrModal() {
    const modal = document.getElementById('qrModal');
    const qrContent = modal.querySelector('.qr-content');
    qrContent.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('hiding');
        qrContent.style.animation = '';
    }, 300);
}

// 从本地输入的名单设置
function setNamesFromLocal(names, genders) {
    if (names && names.length > 0) {
        xingming = names;
        setGendersFromArray(names, genders);
        isNamesLoaded = true;
        console.log('从本地输入接收名单:', xingming);

        // 保存到本地存储
        saveToLocalStorage();

        // 更新滑块的最大值为总人数
        updateSliderMax();

        // 名单已更新，重新缓存可用名单（点名运行中也能立即生效）
        rebuildAvailableNamesCache();

        // 更新显示
        const xingmingxianshi = document.getElementById('xingmingxianshi');
        if (xingmingxianshi && xingming.length > 0) {
            xingmingxianshi.textContent = '名单已就绪';
        }

        // 更新按钮状态（启用按钮）
        updateButtonState();

        // 通知服务端名单已获取
        if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
            wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
        }
    }
}

// 更新滑块的最大值
function updateSliderMax() {
    const totalCount = xingming.length;
    const protectionPoolSizeInput = document.getElementById('protection-pool-size');
    const totalCountElement = document.getElementById('total-count');

    if (protectionPoolSizeInput && totalCountElement) {
        // 保护池最大值为总人数的 4/5，至少为 1
        const maxPoolSize = Math.max(1, Math.floor(totalCount * 0.8));
        protectionPoolSizeInput.max = maxPoolSize;
        totalCountElement.textContent = totalCount;

        // 确保保护池大小不超过最大限制
        if (protectionPoolSize > maxPoolSize) {
            protectionPoolSize = maxPoolSize;
        }

        // 确保保护池大小至少为1
        if (protectionPoolSize < 1) {
            protectionPoolSize = 1;
        }

        // 更新滑块值和显示值
        protectionPoolSizeInput.value = protectionPoolSize;
        document.getElementById('pool-size-value').textContent = protectionPoolSize;

        // 更新滑块背景
        updateSliderBackground(protectionPoolSizeInput);
    }
}

// 为"开始"按钮添加点击事件监听器
document.getElementById('kaishianniu').addEventListener('click', () => {
    kaishiSuijiDianming();
});

// 为"停止"按钮添加点击事件监听器
document.getElementById('tingzhianniu').addEventListener('click', () => {
    tingzhiSuijiDianming();
});

// 重建可用名单缓存：一次性计算未被保护池排除、且同时符合「抽选性别 + 按组抽选」的名单
// 点名定时器只从缓存取值，避免每次 tick 都重复过滤
function rebuildAvailableNamesCache() {
    const excluded = new Set(paichuleibiao);
    availableNamesCache = xingming.filter(
        name => !excluded.has(name) && matchesGenderFilter(name) && matchesGroupFilter(name)
    );
    return availableNamesCache;
}

// 当前抽选性别下符合条件的人数（用于判断筛选是否把所有人都排除了）
function countNamesMatchingGenderFilter() {
    if (drawGenderFilter === 'all') return xingming.length;
    return xingming.filter(name => matchesGenderFilter(name)).length;
}

// ===== 按组抽选（依赖云名单 + 小组包，两个筛选是「与」关系） =====

// 按组抽选是否真的在生效（未选组 / 空选 = 不挑小组）
// 注意：分组明细还没拉回来（groups 为空）时一律视为未生效，
// 否则启动瞬间"选了组但组内成员未知"会把可用名单清空，点名直接报错。
function isGroupFilterActive() {
    return !!drawGroupFilter.enabled
        && drawGroupFilter.groupIds.length > 0
        && !!(currentGroupPackage && (currentGroupPackage.groups || []).length > 0);
}

// 已选小组的成员集合（结果缓存，选组/换名单/重新拉取时置空）
function getSelectedGroupMembers() {
    if (groupMemberCache) return groupMemberCache;
    const set = new Set();
    if (isGroupFilterActive()) {
        const groups = (currentGroupPackage && currentGroupPackage.groups) || [];
        groups.forEach(g => {
            if (drawGroupFilter.groupIds.indexOf(g.id) !== -1) {
                (g.members || []).forEach(n => set.add(n));
            }
        });
    }
    groupMemberCache = set;
    return set;
}

// 姓名是否符合按组抽选（只认「当前云名单 ∩ 所选小组」里的人）
function matchesGroupFilter(name) {
    if (!isGroupFilterActive()) return true;
    return getSelectedGroupMembers().has(name);
}

// 所选小组里有多少人落在当前名单上（用于判断筛选是否把所有人都排除了）
function countNamesMatchingGroupFilter() {
    if (!isGroupFilterActive()) return xingming.length;
    const members = getSelectedGroupMembers();
    return xingming.filter(name => members.has(name)).length;
}

// 刷新「抽选性别」三个按钮的选中态
function updateGenderFilterUI() {
    document.querySelectorAll('.gender-filter-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.gender === drawGenderFilter);
    });
}

// 切换抽选性别：重建缓存，运行中也能立即生效
function setDrawGenderFilter(value) {
    const next = (value === 'male' || value === 'female') ? value : 'all';
    if (next === drawGenderFilter) return;

    const matched = (next === 'all')
        ? xingming.length
        : xingming.filter(name => nameGenders[name] === next).length;

    drawGenderFilter = next;
    updateGenderFilterUI();
    rebuildAvailableNamesCache();
    saveToLocalStorage();

    // 名单尚未就绪时不必打扰用户
    if (!isNamesLoaded || xingming.length === 0) return;
    if (matched === 0) {
        showCustomAlert('当前名单里没有「' + GENDER_FILTER_TEXT[next] + '」的人，点名将无法进行。\n请先在名单里设置性别，或切回「不限制」。', '提示');
    }
}

// 开始随机点名的函数
function kaishiSuijiDianming() {
    // 若播报遮罩仍显示，先关闭（防残留）
    if (isBroadcastOverlayVisible) {
        hideBroadcastOverlay();
    }
    if (shifouzaiyunxing) return; // 如果已经在运行，则不执行

    // 检查是否已获取名单
    if (!isNamesLoaded || xingming.length === 0) {
        console.log('名单尚未获取，无法开始');
        return;
    }

    const kaishianniu = document.getElementById('kaishianniu');
    const tingzhianniu = document.getElementById('tingzhianniu');
    const dianmingkuang = document.querySelector('.dianmingkuang');
    const xingmingxianshi = document.getElementById('xingmingxianshi');

    // ===== 开奖前先洗牌 =====
    // 抽取的中奖者就是"停止那一刻翻到的名字"，所以顺序必须在开奖**之前**定下来。
    // 随机源优先用 EasyCore 下发的 128 位种子；新种子由上一轮结束后立即预取，
    // 万一还没回来就沿用上一颗（takeCloudSeed 负责兜底），绝不会因此卡住点名。
    const cloudSeed = takeCloudSeed();
    const shuffleRng = makeShuffleRng(cloudSeed);
    xingming = fisherYatesShuffle(xingming, shuffleRng);

    // 记下本轮种子与起始时刻：停表后二次抽取要用「种子 + 耗时」再算一次随机数
    activeDrawSeed = cloudSeed || '';
    drawStartedAt = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();

    // 一次性计算可用名单缓存（保护池 + 筛选），后续定时器只从缓存取值
    rebuildAvailableNamesCache();
    if (availableNamesCache.length === 0) {
        // 洗牌不改变集合，这里仍然可能是"被保护池占满"或"筛选条件没人可选"
        const filterPool = xingming.filter(
            name => matchesGenderFilter(name) && matchesGroupFilter(name)
        );
        if (filterPool.length === 0) {
            if (isGroupFilterActive() && countNamesMatchingGroupFilter() === 0) {
                showCustomAlert('所选的小组里没有当前名单上的学生，无法点名。\n请重新「挑选小组」，或清空小组选择。', '提示');
            } else if (countNamesMatchingGenderFilter() === 0) {
                showCustomAlert('当前名单里没有「' + GENDER_FILTER_TEXT[drawGenderFilter] + '」的人，无法点名。\n请先在名单里设置性别，或切回「不限制」。', '提示');
            } else {
                showCustomAlert('「抽选性别 + 按组抽选」组合起来没有任何可点名的人，请放宽其中一个条件。', '提示');
            }
            return;
        }
        // 筛选本身有人可选，是保护池把人都占了：清空最早的一个保护池名字
        if (paichuleibiao.length > 0) {
            paichuleibiao.shift();
            rebuildAvailableNamesCache(); // 保护池更新，重新缓存
            updateProtectionPoolDisplay();
        }
        return;
    }

    shifouzaiyunxing = true;

    // 背景音乐：起抽时把音量平滑抬高（未开启音乐时是空转，见 js/music.js）
    if (window.RandamerMusic) { window.RandamerMusic.onDrawStart(); }

    // 隐藏"开始"按钮，显示"停止"按钮
    kaishianniu.classList.add('yincang');
    kaishianniu.classList.remove('chuxian');
    setTimeout(() => {
        tingzhianniu.classList.remove('yincang');
        tingzhianniu.classList.add('chuxian');
    }, 300);

    // 先移除慢速动画类，再添加快速动画类
    dianmingkuang.classList.remove('mansuxianshi');
    dianmingkuang.classList.add('kuaisuxianshi');

    // 添加姓名显示框的呼吸效果
    xingmingxianshi.classList.add('huxi');

    // 清除之前的定时器
    clearInterval(dingshiqiID);

    // 翻牌起点按随机源重置（此时缓存已经就绪，能取到真正的候选人数）。
    // 这一步是公平性的关键：dangqianshixian 原本是跨轮次单调累加的全局计数器，
    // 起点不动的话"第几个开始翻"会继承上一轮的落点，手感稳定时整节课会退化成
    // 等差数列式的固定几个位置（详见 2026-12-01 的公平性分析）。
    const cacheSize = availableNamesCache.length;
    dangqianshixian = Math.floor(shuffleRng() * cacheSize) % cacheSize;

    // 每 1 毫秒按顺序显示下一个姓名（只从缓存数组取值，不重复过滤）
    dingshiqiID = setInterval(() => {
        if (availableNamesCache.length > 0) {
            xingmingxianshi.textContent = availableNamesCache[dangqianshixian % availableNamesCache.length];
            dangqianshixian = (dangqianshixian + 1) % availableNamesCache.length;
        }
    }, 1);
}

// 停止随机点名的函数
function tingzhiSuijiDianming() {
    if (!shifouzaiyunxing) return; // 如果没有在运行，则不执行
    shifouzaiyunxing = false;

    // 背景音乐：抽选结束后平滑还原到"未抽选"的较低音量
    if (window.RandamerMusic) { window.RandamerMusic.onDrawEnd(); }

    const kaishianniu = document.getElementById('kaishianniu');
    const tingzhianniu = document.getElementById('tingzhianniu');
    const dianmingkuang = document.querySelector('.dianmingkuang');
    const xingmingxianshi = document.getElementById('xingmingxianshi');

    // 隐藏"停止"按钮，显示"开始"按钮
    tingzhianniu.classList.add('yincang');
    tingzhianniu.classList.remove('chuxian');
    setTimeout(() => {
        kaishianniu.classList.remove('yincang');
        kaishianniu.classList.add('chuxian');
    }, 300);

    // 停止动画效果
    dianmingkuang.classList.remove('kuaisuxianshi');
    dianmingkuang.classList.add('mansuxianshi');

    // 移除姓名显示框的呼吸效果
    xingmingxianshi.classList.remove('huxi');

    // 清除定时器
    clearInterval(dingshiqiID);

    // ===== 第一层：停表落点 =====
    const chuxuanzhong = xingmingxianshi.textContent;
    // 本次抽选耗时（毫秒），作为第二层随机源的输入之一
    const stopAt = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();
    drawElapsedMs = Math.max(0, stopAt - drawStartedAt);

    // ===== 第二层：在落点附近的窗口里再随机一次 =====
    // 候选池用本轮正在翻的那份（已排除保护池），"剩余候选人"就是它的长度。
    // 返回的可能是 chuxuanzhong 本身（候选 ≤1 人或窗口只有自己时），也可能是邻居。
    const zuizhongxuanzhong = pickFinalInWindow(chuxuanzhong, availableNamesCache);

    // 显示最终结果。停表瞬间屏幕上是第一层落点，这里改成第二层的最终人选，
    // 视觉上就是"停住之后又跳了一下"——这正是"抽中后也不直接停"要的效果。
    xingmingxianshi.textContent = zuizhongxuanzhong;

    // 更新排除列表（**用最终结果**，不是第一层落点：进保护池的必须是真正被点到的人）
    paichuleibiao.push(zuizhongxuanzhong);
    if (paichuleibiao.length > protectionPoolSize) {
        paichuleibiao.shift();
    }

    // 保护池已更新，重新缓存可用名单（下次点名直接使用）
    rebuildAvailableNamesCache();

    // 更新防重复保护池显示
    updateProtectionPoolDisplay();

    // 洗牌**不在这里做**：它已经挪到 kaishiSuijiDianming 的开头（开奖之前）。
    // 原来的顺序是"先开奖、再打乱给下一轮用"，效果上等价，但会让"下一次的名单顺序"
    // 依赖上一轮的中奖结果；改成开奖前洗牌后，每一轮的顺序都与上一轮结果无关。

    // 每次抽完立即请求一个新种子（后台跑，不阻塞播报和下一轮开始）。
    // 下一轮开始时若新种子还没回来，takeCloudSeed 会自动沿用上一颗，
    // 不会因为网络慢而卡住点名。
    prefetchCloudSeed(true);

    // 点名播报：全屏展示随机前缀消息（同样用最终结果）
    showBroadcastOverlay(zuizhongxuanzhong);
}

// ==================== 洗牌随机源 ====================
//
// 为什么需要这一层：抽取的中奖者原本就是"停止那一刻屏幕上显示的名字"，
// 洗牌是唯一能引入随机性的环节，而 `Math.random()` 是 V8 的 xorshift128+，
// 同一进程内的输出序列可以由观察者反推。因此优先使用 EasyCore 下发的 128 位种子
// （`GET api/random/seed`，见 EasyCore 的 services/random_seed_manager.py），
// 拿不到再退化为纯本地熵 —— 两种情况都不会阻断点名。

// FNV-1a 32 位哈希：把种子字符串折叠成 PRNG 的初始状态
function fnv1a32(text, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
}

// sfc32：128 位状态的快速 PRNG（四次 32 位运算一个周期，比 LCG/Mersenne 更适合
// 这种"用完即弃"的场景）。返回 [0,1) 均匀分布。
function sfc32(a, b, c, d) {
    return function () {
        a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
        let t = (a + b) | 0;
        a = b ^ (b >>> 9);
        b = (c + (c << 3)) | 0;
        c = (c << 21) | (c >>> 11);
        d = (d + 1) | 0;
        t = (t + d) | 0;
        c = (c + t) | 0;
        return (t >>> 0) / 4294967296;
    };
}

// 构造一次洗牌用的随机函数。
// **本地熵始终参与混合**：云端种子只是"加入"随机源而不是替代它，
// 这样即使种子在传输途中被看到，也无法反推出这次洗牌落到了谁身上。
function makeShuffleRng(cloudSeed) {
    const now = Date.now();
    const local = [
        (now ^ (now / 1000)) >>> 0,
        (performance.now() * 1000) >>> 0,
        (Math.random() * 0x100000000) >>> 0,
        (Math.random() * 0x100000000) >>> 0,
    ];
    const seedText = String(cloudSeed || '');
    const a = (fnv1a32(seedText, 0x811c9dc5) ^ local[0]) >>> 0;
    const b = (fnv1a32(seedText, 0x9e3779b9) ^ local[1]) >>> 0;
    const c = (fnv1a32(seedText, 0x85ebca6b) ^ local[2]) >>> 0;
    const d = (fnv1a32(seedText, 0xc2b2ae35) ^ local[3]) >>> 0;
    const rnd = sfc32(a, b, c, d);
    // 预热若干次，避免首个输出与初始状态强相关
    for (let i = 0; i < 8; i++) { rnd(); }
    return rnd;
}

// 云端种子接口地址（手机端与 PC 端共用同一个 getApiBasePath）
function apiRandomSeedUrl() {
    return `${getApiBasePath()}api/random/seed`;
}

// 预取一个云端种子到本地。**失败一律静默降级**：点名是课堂现场操作，
// 不能因为一次网络抖动就卡住或弹窗。
//
// `force=true` 用于"每次抽完立即要一个新种子"：即使手上还有一个没用的，
// 也照样发一次请求，拿到就替换。请求在后台跑，不阻塞任何交互。
async function prefetchCloudSeed(force) {
    if (cloudSeedInFlight) return;
    if (!force && pendingCloudSeed && (Date.now() - pendingCloudSeedAt) < CLOUD_SEED_MAX_AGE_MS) return;

    cloudSeedInFlight = true;
    const controller = (typeof AbortController === 'function') ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), CLOUD_SEED_TIMEOUT_MS) : null;

    try {
        const res = await fetch(apiRandomSeedUrl(), {
            method: 'GET',
            credentials: 'include',
            cache: 'no-store',
            headers: { 'Accept': 'application/json' },
            signal: controller ? controller.signal : undefined,
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const seed = (data && typeof data.seed === 'string') ? data.seed : '';
        if (!seed || seed.length < 16) throw new Error('种子格式异常');
        pendingCloudSeed = seed;
        pendingCloudSeedAt = Date.now();
        lastCloudSeedSource = (data && data.source) ? String(data.source) : 'cloud';
        console.log(`云端随机种子已就绪（${seed.length} 位，来源 ${lastCloudSeedSource}）`);
    } catch (err) {
        lastCloudSeedSource = 'local';
        console.warn('获取云端随机种子失败，本次洗牌仅使用本地随机源：',
            err && err.message ? err.message : err);
    } finally {
        if (timer) clearTimeout(timer);
        cloudSeedInFlight = false;
    }
}

// 取走待用的云端种子（一次一发）。
//
// 拿不到新种子时不返回空串，而是**沿用上一次用掉的种子** —— 按用户要求，
// "没来得及就使用旧的"。复用同一个种子不会让结果可预测：洗牌随机源里
// 本地熵（时间、performance.now、Math.random）始终参与混合，种子只是其中一路。
// **这里不预取**：新种子统一由 tingzhiSuijiDianming 在"每次抽完"时请求，
// 一轮只发一次请求，不会重复。
function takeCloudSeed() {
    let seed = pendingCloudSeed;
    if (seed) {
        pendingCloudSeed = '';
        pendingCloudSeedAt = 0;
    } else {
        seed = lastUsedCloudSeed;
    }
    if (seed) lastUsedCloudSeed = seed;
    return seed || '';
}

// Fisher-Yates 洗牌算法（原地洗牌并返回同一数组）
// rng 省略时退回 Math.random，保证所有既有调用点行为不变。
function fisherYatesShuffle(array, rng) {
    const random = (typeof rng === 'function') ? rng : Math.random;
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

// 停表之后的第二次抽取：在"第一层落点"附近的一个窗口里随机再挑一次。
//
// 为什么还要这一层：停表抽取的本质是"谁赶上那一帧就是谁"，即便开了随机起点，
// 命中位置仍与老师的反应快慢强相关（手快的人总落在名单前半段、手慢的总落在后半段）。
// 第二层把"落在哪一段"和"这一段里具体是谁"彻底拆开：段由停表决定，
// 具体是谁由「种子 + 本轮耗时」重新算出的随机数决定，手速不再能指向某个人。
//
// 窗口大小按剩余候选人数的 2/3 取并凑成奇数，例如剩 31 人 → 21 人
// （中奖者前 10 + 自己 + 后 10）。
function pickFinalInWindow(initialName, pool) {
    const list = Array.isArray(pool) ? pool : [];
    const n = list.length;
    if (n <= 1) return initialName;

    const startIndex = list.indexOf(initialName);
    if (startIndex < 0) return initialName; // 缓存刚好变过，退回第一层结果

    const target = Math.ceil(n * FINAL_WINDOW_RATIO);
    let half = Math.max(0, Math.floor((target - 1) / 2));
    // 至少取到左右各一个邻居：小班（剩余 2~4 人）时上面的公式会算出 0，
    // 那样第二层等于没做，结果仍然完全由停表决定。
    if (half < 1 && n > 1) half = 1;
    const width = Math.min(n, half * 2 + 1);

    // 新种子 = 本轮云端种子 + 本次抽选耗时(ms) + 第一层落点名字。
    // 耗时是这里最关键的一路输入：它把"这一枪到底按了多久"这个连续量
    // 带进了随机源，而不再是直接决定结果。
    const mixedSeed = `${activeDrawSeed}|${Math.round(drawElapsedMs)}|${initialName}`;
    const rng = makeShuffleRng(mixedSeed);
    const offset = Math.floor(rng() * width) % width;

    // 从 startIndex-half 开始循环取 width 个，落在 [0,width) 内即最终选择
    const finalIndex = (((startIndex - half + offset) % n) + n) % n;
    return list[finalIndex];
}

// 遥控码刷新动画函数
function playCodeRefreshAnimation(newCode) {
    const yuanchengmaEl = document.getElementById('yuanchengma');
    
    // 动画1: 淡出隐藏
    yuanchengmaEl.classList.add('code-refresh-fadeout');
    
    setTimeout(() => {
        // 动画2: 显示旋转动画
        yuanchengmaEl.classList.remove('code-refresh-fadeout');
        yuanchengmaEl.classList.add('code-refresh-spinning');
        yuanchengmaEl.textContent = '刷新中...';
        
        setTimeout(() => {
            // 动画3: 显示新code，黄色闪烁
            yuanchengmaEl.classList.remove('code-refresh-spinning');
            
            // 更新数据
            savedCode = newCode;
            yuanchengma = newCode;
            reconnectFailCount = 0;
            
            // 更新显示
            showRemoteQr(yuanchengma);
            yuanchengmaEl.classList.add('code-refresh-flash');
            
            // 闪烁结束后恢复正常颜色
            setTimeout(() => {
                yuanchengmaEl.classList.remove('code-refresh-flash');
            }, 1200);
            
            // 报告名单获取状态
            if (isNamesLoaded) {
                wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
            }
            
            // 处理待处理的 token 请求
            handlePendingToken();
        }, 500);
    }, 300);
}

// 点击遥控码立即重置WebSocket（获取新code）
function initRemoteCodeClickHandler() {
    const yuanchengmaEl = document.getElementById('yuanchengma');
    if (!yuanchengmaEl) return;
    
    yuanchengmaEl.addEventListener('click', () => {
        // 防止重复点击
        if (isCodeRefreshing) {
            console.log('遥控码刷新中，忽略重复点击');
            return;
        }
        
        isCodeRefreshing = true;
        console.log('点击遥控码，立即重置WebSocket获取新code');
        
        // 先清除重连定时器
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        
        // 关闭旧连接
        wsSafeClose();
        
        // 清除旧code
        const oldCode = savedCode;
        savedCode = '';
        isConnecting = false;
        
        // 初始化新连接（原生 WebSocket）
        socket = new WebSocket(getWsUrl());
        let refreshConnected = false;
        
        socket.onopen = function() {
            refreshConnected = true;
            dropFails = 0;
            console.log('重置后的WebSocket 连接已打开');
            updateConnectionStatus(true);
            isConnecting = false;
            // 立即请求新code
            wsSend({ type: 'get_code' });
        };
        
        socket.onmessage = function(event) {
            try {
                const data = JSON.parse(event.data);
                // 服务端 5s 一次的心跳，立即回 pong（旧版协议消息一个字节没改）
                if (data.type === 'ping') { wsSend({ type: 'pong', ts: data.ts }); return; }
                if (data.type === 'set_code' && data.code) {
                    // 获取到新code，播放动画
                    clearCodeTimeout();
                    console.log(`获取到新code: ${data.code}`);
                    playCodeRefreshAnimation(data.code);
                    isCodeRefreshing = false;
                    
                    // 重置消息处理，恢复正常的消息处理
                    resetSocketMessageHandlers();
                } else if (data.type === 'refuse_bcs_no_code_can_give') {
                    console.log('服务器无可分配的遥控码');
                    isCodeRefreshing = false;
                    showCustomAlert('服务器当前无可分配的遥控码，请稍后再试。');
                    // 恢复连接
                    wsSafeClose();
                    initWebSocket();
                }
            } catch (error) {
                console.error('解析WebSocket消息失败:', error);
            }
        };
        
        socket.onerror = function(error) {
            console.error('重置连接错误:', error);
            isCodeRefreshing = false;
            isConnecting = false;
        };
        
        socket.onclose = function(event) {
            console.log('重置连接已关闭，代码:', event.code);
            if (!refreshConnected) {
                // 连接未成功建立，恢复连接
                isCodeRefreshing = false;
                isConnecting = false;
                initWebSocket();
            }
        };
        
        // 启动超时定时器
        startCodeTimeout();
    });
}

// 恢复正常的WebSocket消息处理（重置后）
function resetSocketMessageHandlers() {
    if (!socket) return;
    
    socket.onmessage = function(event) {
        try {
            const data = JSON.parse(event.data);
            // 服务端 5s 一次的心跳，立即回 pong
            if (data.type === 'ping') { wsSend({ type: 'pong', ts: data.ts }); return; }
            if (data.type === 'set_code' && data.code) {
                // 首次获取code
                clearCodeTimeout();
                reconnectFailCount = 0;
                savedCode = data.code;
                yuanchengma = data.code;
                showRemoteQr(yuanchengma);
                console.log('收到遥控码:', yuanchengma);
                showLoadingOverlay(false);
                if (isNamesLoaded) {
                    wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
                } else {
                    setTimeout(() => showNameSelectModal(), 300);
                }
                handlePendingToken();
            } else if (data.type === 'reconnect_success' && data.code) {
                // 重连成功
                reconnectFailCount = 0;
                clearCodeTimeout();
                savedCode = data.code;
                yuanchengma = data.code;
                showRemoteQr(yuanchengma);
                console.log('重连成功，code:', yuanchengma);
                showLoadingOverlay(false);
                if (isNamesLoaded) {
                    wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
                } else {
                    setTimeout(() => showNameSelectModal(), 300);
                }
                handlePendingToken();
            } else if (data.type === 'reconnect_failed') {
                // 重连失败，无可用的code
                console.log('重连失败，无可用的code，原因:', data.reason);
                savedCode = '';
                reconnectFailCount = 0;
                yuanchengma = '';
                hideRemoteQr();
                showCustomAlert('遥控码不可用，请刷新页面重新获取。');
            } else if (data.type === 'code_refreshed') {
                // code过期，服务器下发新code
                const oldCode = data.old_code;
                const newCode = data.new_code;
                console.log(`code已刷新: ${oldCode} -> ${newCode}`);
                playCodeRefreshAnimation(newCode);
            } else if (data.type === 'refuse_bcs_no_code_can_give') {
                // 服务器无可分配的code
                console.log('服务器无可分配的遥控码');
                savedCode = '';
                yuanchengma = '';
                hideRemoteQr();
            } else if (data.type === 'ask_has_names') {
                // 服务端主动询问本机是否已拥有名单，如实应答
                console.log('收到服务端对本机名单状态的询问');
                if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
                    wsSend({
                        type: 'have_names',
                        code: yuanchengma,
                        has_names: !!(isNamesLoaded && xingming && xingming.length > 0)
                    });
                }
            } else if (data.type === 'get_names') {
                // 手机端请求获取PC端名单
                console.log('收到get_names请求，发送当前名单');
                if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
                    wsSend({
                        type: 'return_names',
                        code: yuanchengma,
                        names: xingming || [],
                        genders: buildGendersArray(xingming || [])
                    });
                }
            } else if (data.type === 'this_is_list' && data.names) {
                // 接收到手机端发送的名单
                console.log('接收到手机端发送的名单');
                
                const qrModal = document.getElementById('qrModal');
                if (qrModal && qrModal.classList.contains('show')) {
                    hideQrModal();
                }
                
                setNamesFromPhone(data.names, data.genders);
            } else if (data.type === 'easycore_names' && data.names) {
                // 接收到从 EasyCore 获取的名单
                console.log('接收到从 EasyCore 获取的名单');
                handleNamesFromEasyCore(data.names, data.genders);
            } else if (data.type === 'easycore_names_error') {
                // 从 EasyCore 获取名单失败
                console.error('从 EasyCore 获取名单失败:', data.message);
                showCustomAlert('获取名单失败：' + data.message);
            } else if (data.type === 'clicked_1') {
                // 接收到手机端点击消息
                console.log('收到手机端点击消息');
                if (isBroadcastOverlayVisible) {
                    // 播报遮罩显示时：优先关闭遮罩，不切换点名状态
                    hideBroadcastOverlay();
                } else if (shifouzaiyunxing) {
                    tingzhiSuijiDianming();
                } else {
                    kaishiSuijiDianming();
                }
            } else if (data.status === 'error') {
                // 错误消息
                console.error('错误:', data.message);
            }
        } catch (error) {
            console.error('解析WebSocket消息失败:', error);
        }
    };
    
    // 重新设置 onclose 和 onerror handlers
    socket.onclose = function(event) {
        console.log('WebSocket连接已关闭，代码:', event.code, '原因:', event.reason);
        updateConnectionStatus(false);
        isConnecting = false;
        clearCodeTimeout();
        
        reconnectTimer = setTimeout(() => {
            if (savedCode) {
                console.log('尝试使用保存的code重连:', savedCode);
                initWebSocket(savedCode);
            } else {
                initWebSocket();
            }
        }, nextRetryDelay());
    };
    
    socket.onerror = function(error) {
        console.error('WebSocket错误:', error);
        isConnecting = false;
        updateConnectionStatus(false);
        clearCodeTimeout();
    };
}

// 获取当前路径前缀（用于反向代理子目录支持）
function getBasePath() {
    const pathname = window.location.pathname;
    // 如果路径以 /phone/ 结尾，说明当前在 phone 子目录
    if (pathname.includes('/phone/') || pathname.endsWith('/phone')) {
        return pathname.substring(0, pathname.indexOf('/phone/')) || '/';
    }
    // 否则取目录部分
    const lastSlash = pathname.lastIndexOf('/');
    return pathname.substring(0, lastSlash + 1);
}

// 获取 API 基础路径（用于连接到 EasyCore）
// 假设部署结构为：
//   /randamer/ -> 静态文件
//   /easycore/api/randamer/ -> EasyCore API
// 通过计算相对路径来定位 API
function getApiBasePath() {
    const pathname = window.location.pathname;
    
    // 如果当前在 /randamer/ 目录下
    if (pathname.includes('/randamer/')) {
        // 从 /randamer/ 到根目录，再到 /easycore/
        const randamerIndex = pathname.indexOf('/randamer/');
        const basePath = pathname.substring(0, randamerIndex);
        return basePath + '/easycore/';
    }
    
    // 如果当前在 /phone/ 子目录
    if (pathname.includes('/randamer') && pathname.includes('/phone/')) {
        const randamerIndex = pathname.indexOf('/randamer');
        const basePath = pathname.substring(0, randamerIndex);
        return basePath + '/easycore/';
    }
    
    // 默认情况：假设 API 在根目录的 /api/
    return '/';
}

// 更新连接状态显示
function updateConnectionStatus(connected) {
    const statusText = document.getElementById('statusText');

    if (connected) {
        if (statusText) {
            statusText.classList.remove('disconnected');
            statusText.textContent = '服务器连接正常';
        }
    } else {
        if (statusText) {
            statusText.classList.add('disconnected');
            statusText.textContent = '服务器连接断开';
        }
        // 断开连接时遥控码已失效，隐藏二维码
        yuanchengma = '';
        hideRemoteQr();
    }
}

// 显示/隐藏加载遮罩
function showLoadingOverlay(show) {
    const loadingOverlay = document.getElementById('loadingOverlay');
    if (loadingOverlay) {
        if (show) {
            loadingOverlay.classList.remove('hidden');
        } else {
            loadingOverlay.classList.add('hidden');
        }
    }
}

// ==================== EasyClassDesktop 本地应用适配 ====================

// 打开账户中心模态窗口（本地应用模式）
function openDesktopAccountModal() {
    if (window.easyclass && typeof window.easyclass.call === 'function') {
        try {
            const ret = window.easyclass.call('openAccount', {});
            if (ret && typeof ret.catch === 'function') {
                ret.catch(err => console.error('打开账户中心失败:', err));
            }
            return;
        } catch (err) {
            console.error('打开账户中心失败:', err);
        }
    }
    showUserInfoModal();
}

// 打开本地名单模态窗口（本地应用模式）
function openDesktopLocalListsModal() {
    if (window.easyclass && typeof window.easyclass.call === 'function') {
        try {
            const ret = window.easyclass.call('openLocalLists', {});
            if (ret && typeof ret.catch === 'function') {
                ret.catch(err => {
                    console.error('打开本地名单失败:', err);
                    showCustomAlert('打开本地名单失败：' + (err && err.message ? err.message : err));
                });
            }
            return;
        } catch (err) {
            console.error('打开本地名单失败:', err);
        }
    }
    showCustomAlert('请在 EasyClass 客户端中使用本地名单功能');
}

// 把本地名单应用为当前名单（来自本地名单窗口的「使用它」或启动恢复）
function applyLocalListData(list, options) {
    const opts = options || {};
    if (!list || !Array.isArray(list.names)) return false;
    const names = list.names
        .map(n => (typeof n === 'string' ? n.trim() : ''))
        .filter(n => n.length > 0);
    if (!names.length) return false;

    xingming = names;
    setGendersFromArray(names, list.genders);
    isNamesLoaded = true;
    applyLocalListMode();
    saveToLocalStorage();

    updateSliderMax();
    rebuildAvailableNamesCache();
    paichuleibiao = [];
    updateProtectionPoolDisplay();

    const xingmingxianshi = document.getElementById('xingmingxianshi');
    if (xingmingxianshi) xingmingxianshi.textContent = '名单已就绪';
    updateButtonState();

    if (!opts.silent) {
        const nameSelectModal = document.getElementById('nameSelectModal');
        if (nameSelectModal && nameSelectModal.classList.contains('show')) {
            hideNameSelectModal();
        }
        const qrModal = document.getElementById('qrModal');
        if (qrModal && qrModal.classList.contains('show')) hideQrModal();
        showLoadingOverlay(false);
        if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
            wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
        }
    }
    console.log('已加载本地名单:', list.name || list.id, '共', names.length, '人');
    return true;
}

// 启动时从本地 EasyCore 读取当前激活的本地名单
async function loadActiveLocalListFromEasyCore() {
    try {
        const response = await fetch('/api/local-lists/active', { credentials: 'include' });
        if (!response.ok) return false;
        const data = await response.json();
        const list = data && data.list;
        if (!list || !Array.isArray(list.names) || !list.names.length) return false;
        return applyLocalListData(list, { silent: true });
    } catch (err) {
        console.warn('读取本地激活名单失败:', err);
        return false;
    }
}

window.__EASYCLASS_ACCOUNT_MODAL_CLOSED__ = function() {
    fetchUserInfo();
};

window.__EASYCLASS_LOAD_LOCAL_LIST__ = function(list) {
    applyLocalListData(list, {});
};

window.__EASYCLASS_PREFIXES_CHANGED__ = function() {
    loadBroadcastPrefixes();
};

// 清除code超时定时器
function clearCodeTimeout() {
    if (codeTimeoutTimer) {
        clearTimeout(codeTimeoutTimer);
        codeTimeoutTimer = null;
    }
}

// 启动code超时定时器
function startCodeTimeout() {
    clearCodeTimeout();
    codeTimeoutTimer = setTimeout(() => {
        console.log('获取code超时，重置连接...');
        // 关闭当前连接
        wsSafeClose();
        isConnecting = false;
        reconnectFailCount++;
        if (savedCode && reconnectFailCount < MAX_RECONNECT_FAILS) {
            // 重连确认超时：保留旧 code 重试（服务端重连窗口内可继承）
            console.log(`重连确认超时，第 ${reconnectFailCount} 次重试...`);
            initWebSocket(savedCode);
        } else {
            // 多次失败或首次连接：清空旧 code，重新获取
            savedCode = '';
            reconnectFailCount = 0;
            initWebSocket();
        }
    }, CODE_TIMEOUT);
}

// 初始化WebSocket连接
function initWebSocket(reconnectCode = null) {
    // 防止重复初始化
    if (isConnecting) {
        console.log('连接正在进行中，跳过重复初始化');
        return;
    }

    // 如果已有连接，先断开
    if (socket) {
        console.log('关闭旧连接');
        wsSafeClose();
    }

    // 清除之前的重连定时器
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    isConnecting = true;

    // 构造 WebSocket URL（原生 WebSocket，非 Socket.IO）
    // 支持部署到任意目录，如 easyclass.zhrhello.top/randamer
    const wsParams = reconnectCode ? { in_reconnect: reconnectCode } : {};
    if (reconnectCode) {
        console.log('尝试重连，code:', reconnectCode);
    }

    socket = new WebSocket(getWsUrl(wsParams));
    let hasConnected = false;

    socket.onopen = function() {
        hasConnected = true;
        dropFails = 0;
        console.log('WebSocket 连接已打开');
        updateConnectionStatus(true);
        isConnecting = false;

        if (reconnectCode) {
            // 重连模式：主动告知服务端重连（消息协议，绕开 URL 参数解析问题）
            console.log('等待重连确认...');
            wsSend({ type: 'reconnect', code: reconnectCode });
            startCodeTimeout();
        } else {
            // 首次连接，立即获取遥控码
            wsSend({ type: 'get_code' });
            startCodeTimeout();
        }
    };

    socket.onmessage = function(event) {
        try {
            const data = JSON.parse(event.data);
            // 服务端 5s 一次的心跳，立即回 pong
            if (data.type === 'ping') { wsSend({ type: 'pong', ts: data.ts }); return; }
            if (data.type === 'set_code' && data.code) {
                // 接收到遥控码，清除超时定时器
                clearCodeTimeout();
                reconnectFailCount = 0;
                savedCode = data.code;
                yuanchengma = data.code;
                showRemoteQr(yuanchengma);
                console.log('收到遥控码:', yuanchengma);
                showLoadingOverlay(false);
                if (isNamesLoaded) {
                    wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
                } else {
                    setTimeout(() => showNameSelectModal(), 300);
                }
                handlePendingToken();
            } else if (data.type === 'reconnect_success' && data.code) {
                clearCodeTimeout();
                reconnectFailCount = 0;
                savedCode = data.code;
                yuanchengma = data.code;
                showRemoteQr(yuanchengma);
                console.log('重连成功，code:', yuanchengma);
                showLoadingOverlay(false);
                if (isNamesLoaded) {
                    wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
                } else {
                    setTimeout(() => showNameSelectModal(), 300);
                }
                handlePendingToken();
            } else if (data.type === 'reconnect_failed') {
                console.log('重连失败，无可用的code，原因:', data.reason);
                savedCode = '';
                reconnectFailCount = 0;
                yuanchengma = '';
                hideRemoteQr();
                showCustomAlert('遥控码不可用，请刷新页面重新获取。');
            } else if (data.type === 'code_refreshed') {
                const oldCode = data.old_code;
                const newCode = data.new_code;
                console.log(`code已刷新: ${oldCode} -> ${newCode}`);
                playCodeRefreshAnimation(newCode);
            } else if (data.type === 'refuse_bcs_no_code_can_give') {
                console.log('服务器无可分配的遥控码');
                savedCode = '';
                yuanchengma = '';
                hideRemoteQr();
            } else if (data.type === 'ask_has_names') {
                // 服务端主动询问本机是否已拥有名单，如实应答
                console.log('收到服务端对本机名单状态的询问');
                if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
                    wsSend({
                        type: 'have_names',
                        code: yuanchengma,
                        has_names: !!(isNamesLoaded && xingming && xingming.length > 0)
                    });
                }
            } else if (data.type === 'get_names') {
                console.log('收到get_names请求，发送当前名单');
                if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
                    wsSend({
                        type: 'return_names',
                        code: yuanchengma,
                        names: xingming || [],
                        genders: buildGendersArray(xingming || [])
                    });
                }
            } else if (data.type === 'this_is_list' && data.names) {
                console.log('接收到手机端发送的名单');
                const qrModal = document.getElementById('qrModal');
                if (qrModal && qrModal.classList.contains('show')) {
                    hideQrModal();
                }
                setNamesFromPhone(data.names, data.genders);
            } else if (data.type === 'easycore_names' && data.names) {
                console.log('接收到从 EasyCore 获取的名单');
                handleNamesFromEasyCore(data.names, data.genders);
            } else if (data.type === 'easycore_names_error') {
                console.error('从 EasyCore 获取名单失败:', data.message);
                showCustomAlert('获取名单失败：' + data.message);
            } else if (data.type === 'clicked_1') {
                console.log('收到手机端点击消息');
                if (isBroadcastOverlayVisible) {
                    // 播报遮罩显示时：优先关闭遮罩，不切换点名状态
                    hideBroadcastOverlay();
                } else if (shifouzaiyunxing) {
                    tingzhiSuijiDianming();
                } else {
                    kaishiSuijiDianming();
                }
            } else if (data.status === 'error') {
                console.error('错误:', data.message);
            }
        } catch (error) {
            console.error('解析WebSocket消息失败:', error);
        }
    };

    socket.onerror = function(error) {
        console.error('WebSocket错误:', error);
        updateConnectionStatus(false);
        clearCodeTimeout();
    };

    socket.onclose = function(event) {
        console.log('WebSocket连接已关闭，代码:', event.code, '原因:', event.reason);
        updateConnectionStatus(false);
        isConnecting = false;
        clearCodeTimeout();

        if (!hasConnected) {
            // 连接未成功建立（connect_error 场景），按退避节奏重连
            reconnectTimer = setTimeout(() => {
                if (savedCode) {
                    console.log('连接错误后尝试重连，code:', savedCode);
                    initWebSocket(savedCode);
                } else {
                    initWebSocket();
                }
            }, nextRetryDelay());
        } else {
            // 连接正常断开，按退避节奏重连
            reconnectTimer = setTimeout(() => {
                if (savedCode) {
                    console.log('尝试使用保存的code重连:', savedCode);
                    initWebSocket(savedCode);
                } else {
                    initWebSocket();
                }
            }, nextRetryDelay());
        }
    };
}

// 通过 WebSocket 从 EasyCore 获取名单
function requestNamesFromEasyCore(token) {
    if (!socket || socket.readyState !== WebSocket.OPEN || !yuanchengma) {
        console.log('WebSocket 未连接，无法请求名单');
        return false;
    }

    try {
        // 通过 WebSocket 发送请求给 EasyCore
        wsSend({
            type: 'get_names_from_easycore',
            token: token,
            code: yuanchengma
        });
        console.log('已通过 WebSocket 请求名单，token:', token);
        return true;
    } catch (error) {
        console.error('发送名单请求失败:', error);
        return false;
    }
}

// 处理从 EasyCore 获取的名单
function handleNamesFromEasyCore(names, genders) {
    if (!names || !Array.isArray(names) || names.length === 0) {
        showCustomAlert('获取的名单为空或格式错误');
        return false;
    }

    try {
        // 设置名单
        xingming = names;
        setGendersFromArray(names, genders);
        isNamesLoaded = true;

        // 一次性 token 导入属于"本地来源"，清掉云名单状态
        applyLocalListMode();

        // 保存到本地存储
        saveToLocalStorage();

        // 更新滑块的最大值
        updateSliderMax();

        // 名单已更新，重新缓存可用名单
        rebuildAvailableNamesCache();

        // 更新显示
        const xingmingxianshi = document.getElementById('xingmingxianshi');
        if (xingmingxianshi) {
            xingmingxianshi.textContent = '名单已就绪';
        }

        // 更新按钮状态
        updateButtonState();

        // 更新防重复保护池显示
        updateProtectionPoolDisplay();

        // 清除 URL 中的 token 参数
        const newUrl = window.location.origin + window.location.pathname;
        window.history.replaceState({}, document.title, newUrl);

        console.log('从 EasyCore 成功导入名单，数量:', names.length);
        return true;
    } catch (error) {
        console.error('处理名单失败:', error);
        showCustomAlert('导入名单失败：' + error.message);
        return false;
    }
}

// ==================== 名单来源状态（本地 / 云名单） ====================

// 切回「本地来源」：手机上传、一次性 token 导入、本地编辑都等于不再是云名单，
// 顺手清掉云名单与分组依据 —— 否则下次启动云端名单会把刚改的内容盖回去。
function applyLocalListMode() {
    const changed = listSourceMode !== 'local' || !!currentCloudList || !!currentGroupPackage;
    listSourceMode = 'local';
    currentCloudList = null;
    currentGroupPackage = null;
    pendingGroupPackage = null;
    drawGroupFilter = { enabled: false, groupIds: [] };
    groupMemberCache = null;
    updateCloudButtonState();
    updateGroupFilterUI();
    return changed;
}

// 切换云名单模式（记录选中的云名单，必要时清空分组依据）
function applyCloudListMode(listId, listName) {
    listSourceMode = 'cloud';
    currentCloudList = { list_id: listId, name: listName || '' };
    currentGroupPackage = null;
    pendingGroupPackage = null;
    drawGroupFilter = { enabled: false, groupIds: [] };
    groupMemberCache = null;
}

// 名单来源状态快照 / 回滚：导入失败时别把来源改成一半的样子
function snapshotListSourceState() {
    return {
        mode: listSourceMode,
        list: currentCloudList,
        groupPackage: currentGroupPackage,
        pendingGroupPackage: pendingGroupPackage,
        groupFilter: drawGroupFilter,
    };
}

function restoreListSourceSnapshot(snap) {
    if (!snap) return;
    listSourceMode = snap.mode;
    currentCloudList = snap.list;
    currentGroupPackage = snap.groupPackage;
    pendingGroupPackage = snap.pendingGroupPackage;
    drawGroupFilter = snap.groupFilter;
    groupMemberCache = null;
    updateCloudButtonState();
    updateGroupFilterUI();
    rebuildAvailableNamesCache();
}

// 云按钮状态：云名单模式下高亮，悬停提示当前用的是哪份名单 / 哪个分组依据
function updateCloudButtonState() {
    const btn = document.getElementById('cloudListBtn');
    const tip = document.getElementById('cloudListTooltip');
    if (!btn) return;

    const active = listSourceMode === 'cloud' && !!currentCloudList;
    btn.classList.toggle('active', active);
    if (!tip) return;
    if (active) {
        tip.textContent = currentGroupPackage
            ? '云名单：' + currentCloudList.name + '（分组依据：' + (currentGroupPackage.name || '未知') + '）'
            : '云名单：' + currentCloudList.name;
    } else {
        tip.textContent = '选择云名单';
    }
}

// 「按组抽选」这一行是否该出现：云名单模式 + 已选小组包 + 该小组包里有分组
function isGroupFilterVisible() {
    return listSourceMode === 'cloud'
        && !!currentGroupPackage
        && !!(currentGroupPackage.groups || []).length;
}

// 刷新抽选条件面板里的「按组抽选」区块
function updateGroupFilterUI() {
    const container = document.getElementById('groupFilterContainer');
    const visible = isGroupFilterVisible();

    // 这块住在右侧筛选面板里，出现/消失只影响面板自身高度，点名框不受影响
    if (!container) return;

    container.classList.toggle('hidden', !visible);
    if (!visible) return;

    const chipList = document.getElementById('groupChipList');
    const cancelBtn = document.getElementById('groupCancelBtn');
    const groups = (currentGroupPackage && currentGroupPackage.groups) || [];
    const picked = groups.filter(g => drawGroupFilter.groupIds.indexOf(g.id) !== -1);

    // picked 为空说明选择里都是已失效的组 id，同样按「不挑小组」显示
    const active = isGroupFilterActive() && picked.length > 0;

    // 没有选中的小组就没有可取消的对象：置灰但保留位置（按钮忽隐忽现会让面板高度跳动）
    if (cancelBtn) {
        cancelBtn.disabled = !active;
    }

    // 「按组抽选」是面板里的固定小标题（#groupFilterText），选中情况只由下面的小组标签体现
    if (!chipList) return;

    if (!active) {
        chipList.innerHTML = '<span class="group-chip muted">不挑小组</span>';
        chipList.removeAttribute('title');
        return;
    }

    chipList.innerHTML = picked
        .map(g => '<span class="group-chip">' + escapeHtml(g.name) + '</span>')
        .join('');
    chipList.title = picked.map(g => g.name).join('、');
}

// 「取消小组」：清空已选小组，回到「不挑小组」（与性别筛选互不影响）
function cancelGroupSelection() {
    if (!isGroupFilterActive()) return;

    drawGroupFilter = { enabled: false, groupIds: [] };
    groupMemberCache = null;

    saveToLocalStorage();
    rebuildAvailableNamesCache();
    updateGroupFilterUI();
}

// 把手动包 / 自动包的详情折成统一的「小组 + 成员」结构。
// 两类包的成员都已由服务端算好（自动包按座位表实时派生），前端只做字段归一：
// 手动包的组 id 在 group_id，自动包的组 id 在 source_group_id。
function packageGroupsFromDetail(detail) {
    const rawGroups = (detail && Array.isArray(detail.groups)) ? detail.groups : [];
    return rawGroups.map((g, index) => {
        const rawId = (g.group_id !== null && g.group_id !== undefined)
            ? g.group_id
            : g.source_group_id;
        let id = Number(rawId);
        // 座位表里的组 id 理论上都是数字；真遇到非法值就用负索引兜底，别把整组丢掉
        if (!Number.isFinite(id)) id = -(index + 1);
        return {
            id: id,
            name: g.name || '',
            members: (Array.isArray(g.members) ? g.members : [])
                .map(m => String((m && m.name) || '').trim())
                .filter(Boolean),
        };
    });
}

// 从云名单导入名单
function importFromCloudList() {
    if (isLoggedIn) {
        showCloudListModal();
    } else {
        window.location.href = 'https://easyclass.zhrhello.top/easycore/';
    }
}

// 显示云名单选择面板（总是从「第一步：选云名单」进入）
function showCloudListModal() {
    const modal = document.getElementById('cloudListModal');
    if (!modal) return;

    showCloudListStep1();

    modal.style.display = 'block';
    modal.offsetHeight;
    modal.classList.add('show');

    fetchAndRenderCloudLists();
}

// 面板切到「第一步：选云名单」
function showCloudListStep1() {
    cloudGroupPackagesCache = [];
    const title = document.getElementById('cloudListModalTitle');
    const body = document.getElementById('cloudListBody');
    const packageBody = document.getElementById('groupPackageBody');
    const footer = document.getElementById('groupPackageFooter');
    if (title) title.textContent = '选择云名单';
    if (body) body.classList.remove('hidden');
    if (packageBody) packageBody.classList.add('hidden');
    if (footer) footer.classList.add('hidden');
}

// 面板切到「第二步：选分组依据（小组包）」
function showGroupPackageStep() {
    const title = document.getElementById('cloudListModalTitle');
    const body = document.getElementById('cloudListBody');
    const packageBody = document.getElementById('groupPackageBody');
    const footer = document.getElementById('groupPackageFooter');
    if (title) title.textContent = '选择小组包';
    if (body) body.classList.add('hidden');
    if (packageBody) packageBody.classList.remove('hidden');
    if (footer) footer.classList.remove('hidden');
}

// 隐藏云名单选择面板
function hideCloudListModal() {
    const modal = document.getElementById('cloudListModal');
    if (!modal) return;

    // 收起面板时重新评估「按组抽选」区块：换名单会清空分组依据，不能留着旧标签
    updateGroupFilterUI();

    const cloudListContent = modal.querySelector('.cloud-list-content');
    if (!cloudListContent) return;

    cloudListContent.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('hiding');
        cloudListContent.style.animation = '';
    }, 300);
}

// 获取云名单列表
async function fetchCloudLists() {
    try {
        const response = await fetch(`${getApiBasePath()}api/cloud-lists/list`, {
            method: 'GET',
            credentials: 'include'
        });
        
        if (!response.ok) {
            if (response.status === 401) {
                isLoggedIn = false;
                currentUser = null;
                throw new Error('未登录');
            }
            throw new Error('获取云名单失败');
        }
        
        const data = await response.json();
        return {
            success: true,
            lists: data.lists || []
        };
    } catch (error) {
        console.error('获取云名单失败:', error);
        return {
            success: false,
            lists: [],
            error: error.message
        };
    }
}

// 获取当前账号可见的小组包（手动包 + 座位表派生的自动包）
async function fetchGroupPackages() {
    try {
        const response = await fetch(`${getApiBasePath()}api/group-packages`, {
            method: 'GET',
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('获取小组包失败');
        }

        const data = await response.json();
        return { success: true, packages: data.packages || [] };
    } catch (error) {
        console.error('获取小组包失败:', error);
        return { success: false, packages: [], error: error.message };
    }
}

// 某份云名单下的小组包（接口已按权限过滤，这里只按 list_id 归类）
function groupPackagesForList(listId) {
    return (cloudGroupPackagesCache || []).filter(
        p => String(p.list_id) === String(listId));
}

// 获取并渲染云名单列表（同时拉一次小组包，用于显示每份名单有几个可用分组依据）
async function fetchAndRenderCloudLists() {
    const container = document.getElementById('cloudListContainer');
    const emptyState = document.getElementById('cloudListEmpty');
    
    if (!container || !emptyState) return;
    
    container.innerHTML = '<div style="text-align: center; padding: 40px; color: #8f8f8f;">加载中...</div>';
    emptyState.classList.add('hidden');
    
    const [result, packageResult] = await Promise.all([fetchCloudLists(), fetchGroupPackages()]);
    
    if (!result.success) {
        if (result.error === '未登录') {
            hideCloudListModal();
            window.location.href = 'https://easyclass.zhrhello.top/easycore/';
            return;
        }
        container.innerHTML = '<div style="text-align: center; padding: 40px; color: #ff6b6b;">加载失败：' + escapeHtml(result.error) + '</div>';
        return;
    }
    
    cloudListsCache = result.lists || [];
    cloudGroupPackagesCache = packageResult.success ? (packageResult.packages || []) : [];
    renderCloudLists(cloudListsCache);
}

// 渲染云名单列表
function renderCloudLists(lists) {
    const container = document.getElementById('cloudListContainer');
    const emptyState = document.getElementById('cloudListEmpty');
    
    if (!container || !emptyState) return;
    
    if (!lists || lists.length === 0) {
        container.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }
    
    emptyState.classList.add('hidden');
    
    container.innerHTML = lists.map(list => {
        const isCurrent = listSourceMode === 'cloud' && currentCloudList
            && String(currentCloudList.list_id) === String(list.list_id);
        const packageCount = groupPackagesForList(list.list_id).length;
        return `
        <div class="cloud-list-item${isCurrent ? ' current' : ''}" data-list-id="${escapeHtml(list.list_id)}">
            <div class="cloud-list-name">${escapeHtml(list.name)}${isCurrent ? '（当前使用）' : ''}</div>
            <div class="cloud-list-info">
                <span>${list.item_count || 0}人</span>
                ${(list.male_count || list.female_count) ? `<span style="color:#4da6ff;">♂ ${list.male_count || 0}</span><span style="color:#ff8fbf;">♀ ${list.female_count || 0}</span>` : ''}
                ${packageCount > 0 ? `<span style="color:#ffd700;">${packageCount} 个小组包</span>` : ''}
            </div>
            <button class="cloud-list-select-btn" onclick="selectCloudList('${escapeHtml(list.list_id)}', this)">选择此名单</button>
        </div>
    `;
    }).join('');
}

// 选择云名单并导入（该名单下有小组包时，继续进入「选分组依据」这一步）
async function selectCloudList(listId, button) {
    if (!listId || !button) return;

    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = '导入中...';

    const listItem = button.closest('.cloud-list-item');
    if (listItem) {
        listItem.classList.add('loading');
    }

    let imported = false;
    const snapshot = snapshotListSourceState();

    try {
        const meta = cloudListsCache.find(l => String(l.list_id) === String(listId));

        const pickUrl = `${getApiBasePath()}api/cloud-lists/pick?list_id=${encodeURIComponent(listId)}`;
        const response = await fetch(pickUrl, {
            method: 'GET',
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('选择名单失败');
        }

        const data = await response.json();

        if (!data.token) {
            throw new Error('未获取到token');
        }

        // 先记录来源，再导入名单：importCloudListByToken 内部会写本地存储，
        // 正好把"云名单模式 + 选中的名单"一起落盘
        applyCloudListMode(listId, meta ? meta.name : '');
        await importCloudListByToken(data.token);
        imported = true;
        updateCloudButtonState();

        // 该名单下没有小组包 -> 直接收工（缓存可能是旧的，先刷新确认一次）
        if (groupPackagesForList(listId).length <= 0) {
            const latest = await fetchGroupPackages();
            if (latest.success) {
                cloudGroupPackagesCache = latest.packages || [];
            }
            if (groupPackagesForList(listId).length <= 0) {
                hideCloudListModal();
                return;
            }
        }

        // 有小组包 -> 让用户挑一个作为分组依据（也可以选择不分组）
        button.disabled = false;
        button.textContent = originalText;
        if (listItem) {
            listItem.classList.remove('loading');
        }
        showGroupPackageStep();
        await loadGroupPackagesForList(listId);
    } catch (error) {
        console.error('选择名单失败:', error);
        if (!imported) {
            // 名单根本没导进来：把来源状态回滚成操作前的样子
            restoreListSourceSnapshot(snapshot);
        }
        showCustomAlert('导入失败：' + error.message);
        button.disabled = false;
        button.textContent = originalText;
        if (listItem) {
            listItem.classList.remove('loading');
        }
    }
}

// 小组包在列表里的唯一键：手动包按 package_id，自动包按座位表 id
function groupPackageKey(pkg) {
    return (pkg && pkg.kind === 'manual')
        ? 'manual:' + pkg.package_id
        : 'auto:' + pkg.seat_chart_id;
}

// 拉取某云名单下的小组包并渲染（手动包与座位表派生的自动包并列，都能当分组依据）
async function loadGroupPackagesForList(listId) {
    const container = document.getElementById('groupPackageContainer');
    const emptyState = document.getElementById('groupPackageEmpty');

    if (!container || !emptyState) return;

    container.innerHTML = '<div style="text-align: center; padding: 40px; color: #8f8f8f;">加载中...</div>';
    emptyState.classList.add('hidden');

    const result = await fetchGroupPackages();
    if (!result.success) {
        container.innerHTML = '<div style="text-align: center; padding: 40px; color: #ff6b6b;">加载失败：' + escapeHtml(result.error) + '</div>';
        return;
    }

    cloudGroupPackagesCache = result.packages || [];
    renderGroupPackages(groupPackagesForList(listId));
}

// 渲染分组依据（小组包）列表
function renderGroupPackages(packages) {
    const container = document.getElementById('groupPackageContainer');
    const emptyState = document.getElementById('groupPackageEmpty');

    if (!container || !emptyState) return;

    if (!packages || !packages.length) {
        container.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }

    emptyState.classList.add('hidden');
    container.innerHTML = packages.map(pkg => {
        const groupCount = pkg.group_count || 0;
        const memberCount = pkg.member_count || 0;
        const usable = groupCount > 0 && memberCount > 0;
        const info = [
            pkg.kind === 'manual' ? '手动小组包' : '座位表自动包',
            `${groupCount} 个小组`,
            `${memberCount} 人`,
        ];
        const hint = usable ? '' :
            `<div class="cloud-list-info" style="color:#ffa726;">${groupCount === 0 ? '这个小组包还没有小组' : '这个小组包里还没有成员'}，无法按组抽选</div>`;
        const key = groupPackageKey(pkg);
        return `
        <div class="cloud-list-item" data-package-key="${escapeHtml(key)}">
            <div class="cloud-list-name">${escapeHtml(pkg.name || '未命名小组包')}</div>
            <div class="cloud-list-info">${info.map(t => `<span>${escapeHtml(t)}</span>`).join('')}</div>
            ${hint}
            <button class="cloud-list-select-btn"${usable ? '' : ' disabled'} onclick="selectGroupPackage('${escapeHtml(key)}', this)">设为分组依据</button>
        </div>
    `;
    }).join('');
}

// 按包类型取详情：手动包走实体 id，自动包走座位表 id（只读实时派生）
async function fetchGroupPackageDetail(pkg) {
    const url = (pkg.kind === 'manual')
        ? `${getApiBasePath()}api/group-packages/${encodeURIComponent(pkg.package_id)}`
        : `${getApiBasePath()}api/group-packages/auto/${encodeURIComponent(pkg.seat_chart_id)}`;

    const res = await fetch(url, {
        method: 'GET',
        credentials: 'include'
    });
    if (!res.ok) {
        throw new Error(res.status === 404 ? '小组包不存在或已被删除' : '读取小组包失败');
    }

    const data = await res.json();
    if (!data || (!data.package && !data.groups)) {
        throw new Error('小组包不存在');
    }
    return data;
}

// 选定某个小组包作为分组依据
async function selectGroupPackage(packageKey, button) {
    const pkg = (cloudGroupPackagesCache || []).find(p => groupPackageKey(p) === packageKey);
    if (!pkg) {
        showCustomAlert('小组包信息已失效，请重新选择', '提示');
        return;
    }

    const originalText = button ? button.textContent : '';
    if (button) {
        button.disabled = true;
        button.textContent = '读取中...';
    }

    try {
        const detail = await fetchGroupPackageDetail(pkg);
        const groups = packageGroupsFromDetail(detail);
        if (!groups.length) {
            throw new Error('这个小组包还没有小组');
        }
        const memberTotal = groups.reduce((sum, g) => sum + g.members.length, 0);
        if (!memberTotal) {
            throw new Error('这个小组包里还没有成员，请先到 EasyCore 控制台里添加');
        }

        currentGroupPackage = {
            kind: pkg.kind,
            package_id: pkg.kind === 'manual' ? pkg.package_id : null,
            seat_chart_id: pkg.kind === 'auto' ? pkg.seat_chart_id : null,
            list_id: pkg.list_id,
            name: pkg.name || (detail.package && detail.package.name) || '',
            groups: groups,
        };
        pendingGroupPackage = {
            kind: currentGroupPackage.kind,
            package_id: currentGroupPackage.package_id,
            seat_chart_id: currentGroupPackage.seat_chart_id,
            name: currentGroupPackage.name,
        };
        // 换了分组依据，之前挑过的小组一并作废
        drawGroupFilter = { enabled: false, groupIds: [] };
        groupMemberCache = null;

        saveToLocalStorage();
        updateCloudButtonState();
        updateGroupFilterUI();
        rebuildAvailableNamesCache();

        hideCloudListModal();
    } catch (error) {
        console.error('读取小组包失败:', error);
        showCustomAlert('无法使用该小组包：' + error.message, '提示');
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}

// 放弃"分组依据"（只保留云名单，不做按组抽选）
function clearGroupPackageSelection() {
    currentGroupPackage = null;
    pendingGroupPackage = null;
    drawGroupFilter = { enabled: false, groupIds: [] };
    groupMemberCache = null;

    saveToLocalStorage();
    updateCloudButtonState();
    updateGroupFilterUI();
    rebuildAvailableNamesCache();
}

// ==================== 启动时恢复云名单 / 分组依据 ====================

// 启动时按上次选中的云名单重新拉一次名单（云名单模式的核心行为）
async function restoreCloudListOnStartup() {
    if (listSourceMode !== 'cloud' || !currentCloudList) {
        updateCloudButtonState();
        updateGroupFilterUI();
        return;
    }

    try {
        const res = await fetch(`${getApiBasePath()}api/cloud-lists/pick?list_id=${encodeURIComponent(currentCloudList.list_id)}`, {
            method: 'GET',
            credentials: 'include'
        });

        if (res.status === 404 || res.status === 403) {
            // 名单被删 / 不再可用：退回本地模式，免得每次启动都白提示一次
            console.warn('上次使用的云名单已不可用，退回本地模式');
            applyLocalListMode();
            saveToLocalStorage();
        } else if (!res.ok) {
            throw new Error(res.status === 401 ? '未登录' : '获取云名单失败');
        } else {
            const data = await res.json();
            if (!data.token) throw new Error('未获取到token');
            await importCloudListByToken(data.token);
            console.log('已重新加载云名单:', currentCloudList.name);
        }
    } catch (error) {
        console.warn('启动时加载云名单失败，本次沿用本地缓存名单:', error);
        showCustomAlert(
            '云名单「' + (currentCloudList ? currentCloudList.name : '') + '」加载失败：' + error.message
            + '\n本次先使用本地缓存的名单，可点左下角云按钮重新选择。',
            '提示'
        );
    }

    await syncCurrentGroupPackage();
    updateCloudButtonState();
    updateGroupFilterUI();
    rebuildAvailableNamesCache();
}

// 启动时刷新分组依据：小组包被删 / 改绑到别的名单 / 小组被清空都会自动降级
async function syncCurrentGroupPackage() {
    const pending = pendingGroupPackage;

    if (listSourceMode !== 'cloud' || !pending || !currentCloudList) {
        currentGroupPackage = null;
        pendingGroupPackage = null;
        drawGroupFilter = { enabled: false, groupIds: [] };
        groupMemberCache = null;
        return;
    }

    let groups;
    let resolvedName = pending.name || '';
    try {
        const detail = await fetchGroupPackageDetail(pending);
        const info = detail.package || {};
        // 小组包必须仍绑在这份云名单上，否则这个分组依据已经过时
        if (String(info.list_id) !== String(currentCloudList.list_id)) {
            throw new Error('小组包已不再属于该云名单');
        }
        groups = packageGroupsFromDetail(detail);
        if (!groups.length) throw new Error('小组包里已经没有小组');
        resolvedName = info.name || resolvedName;
        currentGroupPackage = {
            kind: pending.kind,
            package_id: pending.kind === 'manual' ? pending.package_id : null,
            seat_chart_id: pending.kind === 'auto' ? pending.seat_chart_id : null,
            list_id: info.list_id,
            name: resolvedName,
            groups: groups,
        };
    } catch (error) {
        console.warn('恢复分组依据失败，已放弃按组抽选:', error);
        currentGroupPackage = null;
        pendingGroupPackage = null;
        drawGroupFilter = { enabled: false, groupIds: [] };
        groupMemberCache = null;
        saveToLocalStorage();
        return;
    }

    // 组可能被删过：把已不存在的小组从选择里剔除
    const validIds = new Set(groups.map(g => g.id));
    const kept = (drawGroupFilter.groupIds || []).filter(id => validIds.has(id));
    if (kept.length !== drawGroupFilter.groupIds.length) {
        drawGroupFilter = {
            enabled: !!drawGroupFilter.enabled && kept.length > 0,
            groupIds: kept,
        };
        saveToLocalStorage();
    }
    groupMemberCache = null;
}

// ==================== 按组抽选：挑选小组 ====================

let groupPickMode = 'multi';   // 'single'（单选）/ 'multi'（多选）
let groupPickDraft = new Set();

// 点击「挑选小组」：先问单选还是多选
function openGroupPickFlow() {
    if (!isGroupFilterVisible()) {
        showCustomAlert('当前没有可用的分组依据。\n需要先选择云名单，并在该名单下选好一个已有成员的小组包。', '提示');
        return;
    }
    const modal = document.getElementById('groupModeModal');
    if (!modal) return;
    modal.classList.add('show');
}

function hideGroupModeModal() {
    const modal = document.getElementById('groupModeModal');
    if (!modal) return;
    const panel = modal.querySelector('.prompt-panel');
    if (panel) panel.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    setTimeout(() => {
        modal.classList.remove('show');
        modal.classList.remove('hiding');
        if (panel) panel.style.animation = '';
    }, 300);
}

function chooseGroupPickMode(mode) {
    hideGroupModeModal();
    setTimeout(() => openGroupListModal(mode), 320);
}

// 打开小组列表（带出当前已选的小组）
function openGroupListModal(mode) {
    groupPickMode = (mode === 'single') ? 'single' : 'multi';
    groupPickDraft = new Set(drawGroupFilter.groupIds || []);

    const title = document.getElementById('groupListTitle');
    if (title) {
        title.textContent = (groupPickMode === 'single') ? '选择一个小组' : '勾选多个小组';
    }

    renderGroupList();
    showGroupListModal();
}

function renderGroupList() {
    const container = document.getElementById('groupListContainer');
    const emptyState = document.getElementById('groupListEmpty');
    if (!container || !emptyState) return;

    const groups = (currentGroupPackage && currentGroupPackage.groups) || [];
    const hasMembers = groups.some(g => (g.members || []).length > 0);
    if (!groups.length || !hasMembers) {
        container.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }
    emptyState.classList.add('hidden');

    container.innerHTML = groups.map(g => {
        const members = g.members || [];
        // 只展示前 3 名，多的用省略号（完整小组到控制台的小组包里看）
        const preview = members.slice(0, 3).join('，');
        const memberText = members.length
            ? '成员：' + escapeHtml(preview) + (members.length > 3 ? '......' : '')
            : '成员：（该小组暂时没有人）';
        const selected = groupPickDraft.has(g.id);
        // 颜色直接进 style 属性，先按 #RGB / #RRGGBB 校一遍（后端也已校验，这里是双保险）
        const color = /^#[0-9a-fA-F]{3}$|^#[0-9a-fA-F]{6}$/.test(g.color || '') ? g.color : '#45f3ff';
        return `
        <div class="group-item${selected ? ' selected' : ''}" data-group-id="${g.id}" onclick="toggleGroupPick(${g.id})">
            <div class="group-item-mark${groupPickMode === 'multi' ? ' square' : ''}">${selected ? '✓' : ''}</div>
            <div class="group-item-body">
                <div class="group-item-name" style="color:${color}">${escapeHtml(g.name)}</div>
                <div class="group-item-members">${memberText}</div>
            </div>
        </div>`;
    }).join('');
}

function toggleGroupPick(groupId) {
    const id = Number(groupId);
    if (groupPickMode === 'single') {
        groupPickDraft = new Set([id]);
    } else if (groupPickDraft.has(id)) {
        groupPickDraft.delete(id);
    } else {
        groupPickDraft.add(id);
    }
    renderGroupList();
}

// 确定：一个都不选 = 不挑小组（等同不过滤）
function confirmGroupPick() {
    const ids = Array.from(groupPickDraft);
    drawGroupFilter = { enabled: ids.length > 0, groupIds: ids };
    groupMemberCache = null;

    saveToLocalStorage();
    rebuildAvailableNamesCache();
    updateGroupFilterUI();
    hideGroupListModal();
}

function showGroupListModal() {
    const modal = document.getElementById('groupListModal');
    if (!modal) return;
    modal.style.display = 'block';
    modal.offsetHeight;
    modal.classList.add('show');
}

function hideGroupListModal() {
    const modal = document.getElementById('groupListModal');
    if (!modal) return;
    const content = modal.querySelector('.cloud-list-content');
    if (content) content.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('hiding');
        if (content) content.style.animation = '';
    }, 300);
}

// 通过token导入云名单
async function importCloudListByToken(token) {
    try {
        const response = await fetch(`${getApiBasePath()}api/cloud-lists/get_names?token=${token}`, {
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
        
        xingming = data.names;
        setGendersFromArray(data.names, data.genders);
        isNamesLoaded = true;
        
        saveToLocalStorage();
        updateSliderMax();
        // 名单已更新，重新缓存可用名单
        rebuildAvailableNamesCache();
        
        const xingmingxianshi = document.getElementById('xingmingxianshi');
        if (xingmingxianshi) {
            xingmingxianshi.textContent = '名单已就绪';
        }
        
        updateButtonState();
        updateProtectionPoolDisplay();
        
        const newUrl = window.location.origin + window.location.pathname;
        window.history.replaceState({}, document.title, newUrl);
        
        console.log('成功导入云名单，数量:', data.names.length);
        
        return true;
    } catch (error) {
        console.error('导入名单失败:', error);
        throw error;
    }
}

// 检查URL中的cloud_list_token参数并获取名单
async function checkCloudListTokenAndImport() {
    const urlParams = new URLSearchParams(window.location.search);
    const token = urlParams.get('cloud_list_token');
    
    if (!token) {
        return false;
    }
    
    // 清除URL中的token
    const newUrl = window.location.origin + window.location.pathname;
    window.history.replaceState({}, document.title, newUrl);
    
    try {
        const response = await fetch(`https://easyclass.zhrhello.top/easycore/api/cloud-lists/get_names?token=${token}`);
        if (!response.ok) {
            throw new Error('获取名单失败');
        }
        
        const data = await response.json();
        if (!data.names || !Array.isArray(data.names)) {
            showCustomAlert('获取名单失败：数据格式错误');
            return false;
        }
        
        if (data.names.length === 0) {
            showCustomAlert('获取的名单为空');
            return false;
        }
        
        // 直接设置云端名单，避免被本地保存的名单覆盖
        setNamesFromLocal(data.names, data.genders);
        
        // 关闭名单选择弹窗（如果打开）
        const nameSelectModal = document.getElementById('nameSelectModal');
        if (nameSelectModal && nameSelectModal.classList.contains('show')) {
            hideNameSelectModal();
        }
        
        // 打开编辑名单弹窗显示云端名单
        setTimeout(() => openEditNamesModal(), 300);
        return true;
    } catch (error) {
        showCustomAlert('导入失败：' + error.message);
        return false;
    }
}

// 页面加载时获取遥控码和名单
window.addEventListener('load', async () => {
    document.body.classList.add('fade-in');
    if (isDesktopApp()) {
        const loadingText = document.querySelector('.loading-text');
        if (loadingText) loadingText.textContent = '正在加载...';
    }
    // 显示加载遮罩
    showLoadingOverlay(true);

    // 先检查本地保存开关状态
    checkLocalStorageEnabled();

    // 尝试从本地存储加载数据
    let hasLocalData = loadFromLocalStorage();

    // 检查 URL 中是否有 cloud_list_token 参数（从云名单导入）
    const cloudListToken = await checkCloudListTokenAndImport();
    
    // 检查 URL 中是否有 token 参数（从 EasyCore 导入名单）
    const urlParams = new URLSearchParams(window.location.search);
    const token = urlParams.get('names_get_token');
    let importedFromToken = false;

    // 如果有 token，先保存起来，等 WebSocket 连接后再请求
    if (token) {
        console.log('检测到 token 参数，等待 WebSocket 连接后请求名单');
        importedFromToken = true;
    }

    // 如果没有从 token 导入，则继续正常流程
    if (!importedFromToken) {
        duquXingming();
    }

    // 本地应用模式：非云名单/非 token 导入时，优先恢复本地 EasyCore 中当前激活的本地名单
    if (isDesktopApp() && !cloudListToken && !token && !(listSourceMode === 'cloud' && currentCloudList)) {
        const loadedDesktopLocal = await loadActiveLocalListFromEasyCore();
        if (loadedDesktopLocal) hasLocalData = true;
    }

    initWebSocket();

    // 本地应用模式：云端 WS 长时间拿不到 code 时不要卡在加载遮罩
    if (isDesktopApp()) {
        setTimeout(() => {
            if (yuanchengma) return;
            showLoadingOverlay(false);
            updateConnectionStatus(false);
            if (!isNamesLoaded) {
                const modal = document.getElementById('nameSelectModal');
                if (modal && !modal.classList.contains('show')) showNameSelectModal();
            }
        }, 4500);
        const manualOption = document.getElementById('manualInputOption');
        if (manualOption) {
            const titleEl = manualOption.querySelector('.option-text');
            const descEl = manualOption.querySelector('.option-desc');
            if (titleEl) titleEl.textContent = '本地名单';
            if (descEl) descEl.textContent = '管理并使用保存在本机的名单';
        }
        const inputBtn = document.getElementById('inputNameListBtn');
        if (inputBtn) inputBtn.title = '本地名单';
        const inputTip = document.querySelector('.input-name-list-container .tooltip-bubble');
        if (inputTip) inputTip.textContent = '本地名单';
        const userTip = document.querySelector('.user-avatar-tooltip');
        if (userTip) userTip.textContent = '账号中心';
    }
    document.addEventListener('keydown', handleKeyDown);

    // 初始化设置功能（在名单加载完成后）
    initSettings();

    // 初始化点名播报开关并加载前缀
    initBroadcastSetting();
    loadBroadcastPrefixes();

    // 保存 token 以便在 WebSocket 连接后使用
    window.pendingToken = token;

    // 如果有本地数据，更新 UI
    if (hasLocalData && xingming.length > 0) {
        // 更新滑块的最大值
        updateSliderMax();

        // 更新显示
        const xingmingxianshi = document.getElementById('xingmingxianshi');
        if (xingmingxianshi) {
            xingmingxianshi.textContent = '名单已就绪';
        }

        // 更新按钮状态
        updateButtonState();
    }

    // 初始化防重复保护池显示
    updateProtectionPoolDisplay();

    // 初始化保护池列表滚动事件
    initProtectionPoolScroll();

    // 初始化名单输入弹窗事件
    initNameListModal();

    // 初始化名单选择弹窗事件
    initNameSelectModal();

    // 初始化云名单面板事件
    initCloudListModal();

    // 初始化云名单按钮（账号按钮右侧的云图标）
    initCloudButton();

    // 初始化按组抽选弹窗事件
    initGroupPickModals();

    // 初始化二维码弹窗事件
    initQrModal();

    // 初始化通用弹窗事件
    initCustomModals();
    
    // 获取用户信息
    await fetchUserInfo();
    
    // 初始化用户头像和弹窗事件
    initUserAvatar();
    
    // 初始化遥控码点击刷新事件
    initRemoteCodeClickHandler();

    // 云名单模式：每次启动都额外按上次选中的云名单重新加载一次（含分组依据刷新）。
    // 一次性 token 导入会把模式改回本地，因此那种情况下不会走到这里。
    if (listSourceMode === 'cloud' && currentCloudList && !cloudListToken) {
        await restoreCloudListOnStartup();
    } else {
        updateCloudButtonState();
        updateGroupFilterUI();
    }

    // 预先取一个云端随机种子：点名开始前再取会多等一次网络往返。
    // 拿不到不影响任何功能 —— 洗牌会自动退化为本地随机源。
    prefetchCloudSeed();
});

// 初始化名单输入弹窗事件
function initNameListModal() {
    const inputNameListBtn = document.getElementById('inputNameListBtn');
    if (inputNameListBtn) {
        inputNameListBtn.addEventListener('click', () => {
            openEditNamesModal();
        });
    }
}

// 初始化名单选择弹窗事件
function initNameSelectModal() {
    const cloudListOption = document.getElementById('cloudListOption');
    const qrcodeOption = document.getElementById('qrcodeOption');

    if (cloudListOption) {
        cloudListOption.addEventListener('click', () => {
            hideNameSelectModal();
            importFromCloudList();
        });
    }

    if (qrcodeOption) {
        qrcodeOption.addEventListener('click', () => {
            if (!yuanchengma) {
                showCustomAlert('当前未获取到遥控码，请等待服务器连接后再试。');
                return;
            }
            hideNameSelectModal();
            setTimeout(() => showQrModal(), 300);
        });
    }
}

// 初始化云名单面板事件
function initCloudListModal() {
    const closeCloudListBtn = document.getElementById('closeCloudListBtn');
    const cloudListModal = document.getElementById('cloudListModal');
    const groupPackageBackBtn = document.getElementById('groupPackageBackBtn');
    const groupPackageSkipBtn = document.getElementById('groupPackageSkipBtn');

    if (closeCloudListBtn) {
        closeCloudListBtn.addEventListener('click', () => {
            hideCloudListModal();
        });
    }

    if (cloudListModal) {
        cloudListModal.addEventListener('click', (e) => {
            if (e.target === cloudListModal) {
                hideCloudListModal();
            }
        });
    }

    // 第二步 -> 回第一步重新选名单（名单已经导入过了，选新的会覆盖）
    if (groupPackageBackBtn) {
        groupPackageBackBtn.addEventListener('click', () => {
            showCloudListStep1();
            fetchAndRenderCloudLists();
        });
    }

    // 不按小组包分组：只保留云名单，不做按组抽选
    if (groupPackageSkipBtn) {
        groupPackageSkipBtn.addEventListener('click', () => {
            clearGroupPackageSelection();
            hideCloudListModal();
        });
    }
}

// 初始化二维码弹窗事件
function initQrModal() {
    const backToSelectFromQrBtn = document.getElementById('backToSelectFromQrBtn');

    if (backToSelectFromQrBtn) {
        backToSelectFromQrBtn.addEventListener('click', () => {
            hideQrModal();
            setTimeout(() => showNameSelectModal(), 300);
        });
    }
}

// 初始化通用弹窗事件
function initCustomModals() {
    const customAlertModal = document.getElementById('customAlertModal');
    const customAlertBtn = document.getElementById('customAlertBtn');
    const customConfirmModal = document.getElementById('customConfirmModal');
    const customConfirmOkBtn = document.getElementById('customConfirmOkBtn');
    const customConfirmCancelBtn = document.getElementById('customConfirmCancelBtn');

    if (customAlertBtn) {
        customAlertBtn.addEventListener('click', closeCustomAlert);
    }

    if (customAlertModal) {
        customAlertModal.addEventListener('click', (e) => {
            if (e.target === customAlertModal) {
                closeCustomAlert();
            }
        });
    }

    if (customConfirmOkBtn) {
        customConfirmOkBtn.addEventListener('click', handleCustomConfirmOk);
    }

    if (customConfirmCancelBtn) {
        customConfirmCancelBtn.addEventListener('click', handleCustomConfirmCancel);
    }

    if (customConfirmModal) {
        customConfirmModal.addEventListener('click', (e) => {
            if (e.target === customConfirmModal) {
                handleCustomConfirmCancel();
            }
        });
    }
}

// 获取用户信息
async function fetchUserInfo() {
    try {
        const response = await fetch(`${getApiBasePath()}api/user/info`, {
            method: 'GET',
            credentials: 'include'
        });
        
        if (response.ok) {
            const data = await response.json();
            if (data && data.user) {
                isLoggedIn = true;
                currentUser = data.user;
                isGuest = !!(data.user.is_guest);
                updateUserAvatar();
            } else {
                isLoggedIn = false;
                isGuest = false;
                currentUser = null;
                updateUserAvatar();
            }
        } else {
            isLoggedIn = false;
            isGuest = false;
            currentUser = null;
            updateUserAvatar();
        }
    } catch (error) {
        console.error('获取用户信息失败:', error);
        isLoggedIn = false;
        isGuest = false;
        currentUser = null;
        updateUserAvatar();
    }
}

// 更新头像显示
function updateUserAvatar() {
    const userAvatar = document.getElementById('userAvatar');
    
    if (!userAvatar) return;
    
    if (isLoggedIn && currentUser && currentUser.avatar_url) {
        // 已登录且有头像
        userAvatar.innerHTML = `<img src="${currentUser.avatar_url}" alt="用户头像" onerror="this.style.display='none'; this.parentElement.innerHTML='<svg viewBox=\\'0 0 24 24\\'><path d=\\'M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z\\'/></svg>';">`;
        userAvatar.classList.add('logged-in');
    } else {
        // 未登录或无头像，显示默认图标
        userAvatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>';
        userAvatar.classList.remove('logged-in');
    }
}

// 显示用户信息弹窗（只放身份信息 + 退出登录 / 打开控制台两个入口）
function showUserInfoModal() {
    const modal = document.getElementById('userInfoModal');
    const userInfoUsername = document.getElementById('userInfoUsername');
    const userInfoEmail = document.getElementById('userInfoEmail');
    const userInfoAvatar = document.getElementById('userInfoAvatar');
    const userLogoutBtn = document.getElementById('userLogoutBtn');

    if (!modal) return;

    // 更新弹窗中的用户信息
    if (isLoggedIn && currentUser && isGuest) {
        // 游客模式：显示游客标识 + 登录/注册引导
        userInfoUsername.textContent = '游客';
        userInfoEmail.textContent = '游客模式 · 登录可同步保存数据';
        userInfoAvatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>';
        if (userLogoutBtn) {
            // 游客点这里 = 升级为正式账号（登录后可合并游客数据）
            userLogoutBtn.textContent = '登录 / 注册';
            userLogoutBtn.classList.remove('user-logout-btn');
            userLogoutBtn.classList.add('login-btn');
        }
    } else if (isLoggedIn && currentUser) {
        userInfoUsername.textContent = currentUser.name || '未设置用户名';
        userInfoEmail.textContent = currentUser.email || '未设置邮箱';

        // 更新弹窗中的头像
        if (currentUser.avatar_url) {
            userInfoAvatar.innerHTML = `<img src="${currentUser.avatar_url}" alt="用户头像" onerror="this.style.display='none'; this.parentElement.innerHTML='<svg viewBox=\\'0 0 24 24\\'><path d=\\'M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z\\'/></svg>';">`;
        } else {
            userInfoAvatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>';
        }

        if (userLogoutBtn) {
            userLogoutBtn.textContent = '退出登录';
            userLogoutBtn.classList.remove('login-btn');
            userLogoutBtn.classList.add('user-logout-btn');
        }
    } else {
        userInfoUsername.textContent = '未登录';
        userInfoEmail.textContent = '-';
        userInfoAvatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>';

        if (userLogoutBtn) {
            userLogoutBtn.textContent = '去登录';
            userLogoutBtn.classList.remove('user-logout-btn');
            userLogoutBtn.classList.add('login-btn');
        }
    }

    modal.style.display = 'flex';
    modal.offsetHeight;
    modal.classList.add('show');
}

// 隐藏用户信息弹窗
function hideUserInfoModal() {
    const modal = document.getElementById('userInfoModal');
    const userInfoContent = modal.querySelector('.user-info-content');
    
    if (!modal) return;
    
    userInfoContent.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('hiding');
        userInfoContent.style.animation = '';
    }, 300);
}

// 登出功能（游客登出 = 放弃数据，先确认）
async function handleLogout() {
    if (isGuest && !window.confirm('退出游客模式将删除本机游客数据（名单、前缀等），确定退出吗？')) return;
    try {
        const response = await fetch(`${getApiBasePath()}api/logout`, {
            method: 'POST',
            credentials: 'include'
        });
        
        if (response.ok) {
            isLoggedIn = false;
            isGuest = false;
            currentUser = null;
            updateUserAvatar();
            hideUserInfoModal();
            showCustomAlert('已成功登出', '提示');
        } else {
            showCustomAlert('登出失败，请重试', '错误');
        }
    } catch (error) {
        console.error('登出失败:', error);
        showCustomAlert('登出失败，请重试', '错误');
    }
}

// 初始化用户头像和弹窗事件
function initUserAvatar() {
    const userAvatarContainer = document.getElementById('userAvatarContainer');
    const userInfoModal = document.getElementById('userInfoModal');
    const closeUserInfoBtn = document.getElementById('closeUserInfoBtn');
    const userLogoutBtn = document.getElementById('userLogoutBtn');
    
    // 点击头像切换弹窗（本地应用模式直接打开 EasyCore 账户中心模态窗口）
    if (userAvatarContainer) {
        userAvatarContainer.addEventListener('click', () => {
            if (isDesktopApp()) {
                openDesktopAccountModal();
                return;
            }
            if (userInfoModal.classList.contains('show')) {
                hideUserInfoModal();
            } else {
                showUserInfoModal();
            }
        });
    }
    
    // 点击弹窗外部关闭
    if (userInfoModal) {
        userInfoModal.addEventListener('click', (e) => {
            if (e.target === userInfoModal) {
                hideUserInfoModal();
            }
        });
    }
    
    // 点击关闭按钮
    if (closeUserInfoBtn) {
        closeUserInfoBtn.addEventListener('click', hideUserInfoModal);
    }
    
    // 点击底部按钮（登出/去登录/游客升级）
    if (userLogoutBtn) {
        userLogoutBtn.addEventListener('click', () => {
            if (isLoggedIn && isGuest) {
                // 游客 -> 登录/注册正式账号（SSO 登录后可合并游客数据）
                window.location.href = `${getApiBasePath()}login`;
            } else if (isLoggedIn) {
                handleLogout();
            } else {
                window.location.href = 'https://easyclass.zhrhello.top/easycore/';
            }
        });
    }

    // 打开控制台（名单 / 座位表 / 小组包 / 前缀都在那边管，云名单按钮只负责"用哪一份"）
    const openConsoleBtn = document.getElementById('openConsoleBtn');
    if (openConsoleBtn) {
        openConsoleBtn.addEventListener('click', () => {
            window.location.href = getApiBasePath();
        });
    }
}

// 初始化云名单按钮（账号按钮右侧的云图标）
function initCloudButton() {
    const cloudListBtn = document.getElementById('cloudListBtn');
    if (!cloudListBtn) return;

    cloudListBtn.addEventListener('click', () => {
        if (!isLoggedIn) {
            // 未登录（含游客都没有的纯匿名态）先去 EasyCore
            window.location.href = getApiBasePath();
            return;
        }
        showCloudListModal();
    });

    updateCloudButtonState();
}

// 初始化「按组抽选」相关弹窗与按钮
function initGroupPickModals() {
    const groupPickBtn = document.getElementById('groupPickBtn');
    const groupCancelBtn = document.getElementById('groupCancelBtn');
    const groupModeCancelBtn = document.getElementById('groupModeCancelBtn');
    const groupModeSingleOption = document.getElementById('groupModeSingleOption');
    const groupModeMultiOption = document.getElementById('groupModeMultiOption');
    const groupModeModal = document.getElementById('groupModeModal');
    const groupListModal = document.getElementById('groupListModal');
    const groupListCancelBtn = document.getElementById('groupListCancelBtn');
    const groupListConfirmBtn = document.getElementById('groupListConfirmBtn');
    const closeGroupListBtn = document.getElementById('closeGroupListBtn');

    if (groupPickBtn) {
        groupPickBtn.addEventListener('click', openGroupPickFlow);
    }
    if (groupCancelBtn) {
        groupCancelBtn.addEventListener('click', cancelGroupSelection);
    }
    if (groupModeSingleOption) {
        groupModeSingleOption.addEventListener('click', () => chooseGroupPickMode('single'));
    }
    if (groupModeMultiOption) {
        groupModeMultiOption.addEventListener('click', () => chooseGroupPickMode('multi'));
    }
    if (groupModeCancelBtn) {
        groupModeCancelBtn.addEventListener('click', hideGroupModeModal);
    }
    if (groupModeModal) {
        groupModeModal.addEventListener('click', (e) => {
            if (e.target === groupModeModal) hideGroupModeModal();
        });
    }
    if (groupListConfirmBtn) {
        groupListConfirmBtn.addEventListener('click', confirmGroupPick);
    }
    if (groupListCancelBtn) {
        groupListCancelBtn.addEventListener('click', hideGroupListModal);
    }
    if (closeGroupListBtn) {
        closeGroupListBtn.addEventListener('click', hideGroupListModal);
    }
    if (groupListModal) {
        groupListModal.addEventListener('click', (e) => {
            if (e.target === groupListModal) hideGroupListModal();
        });
    }
}

// 初始化保护池列表滚动事件
function initProtectionPoolScroll() {
    const protectionPoolList = document.getElementById('protectionPoolList');
    if (!protectionPoolList) return;

    let isScrolling = false;
    let startY = 0;
    let startScrollTop = 0;

    // 鼠标滚轮事件
    protectionPoolList.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY || e.detail || e.wheelDelta;
        protectionPoolList.scrollTop += delta;
    }, { passive: false });

    // 触摸开始
    protectionPoolList.addEventListener('touchstart', (e) => {
        isScrolling = true;
        startY = e.touches[0].clientY;
        startScrollTop = protectionPoolList.scrollTop;
    }, { passive: true });

    // 触摸移动
    protectionPoolList.addEventListener('touchmove', (e) => {
        if (!isScrolling) return;
        const currentY = e.touches[0].clientY;
        const deltaY = startY - currentY;
        protectionPoolList.scrollTop = startScrollTop + deltaY;
    }, { passive: true });

    // 触摸结束
    protectionPoolList.addEventListener('touchend', () => {
        isScrolling = false;
    }, { passive: true });

    // 鼠标拖拽滚动（桌面端）
    let isMouseDown = false;
    let mouseStartY = 0;
    let mouseStartScrollTop = 0;

    protectionPoolList.addEventListener('mousedown', (e) => {
        isMouseDown = true;
        mouseStartY = e.clientY;
        mouseStartScrollTop = protectionPoolList.scrollTop;
        protectionPoolList.style.cursor = 'grabbing';
    });

    document.addEventListener('mousemove', (e) => {
        if (!isMouseDown) return;
        const deltaY = mouseStartY - e.clientY;
        protectionPoolList.scrollTop = mouseStartScrollTop + deltaY;
    });

    document.addEventListener('mouseup', () => {
        if (isMouseDown) {
            isMouseDown = false;
            protectionPoolList.style.cursor = 'default';
        }
    });
}

// ============ 点名播报前缀 ============

// 初始化「自定义播报消息」开关（从 localStorage 读取，默认关闭）
function initBroadcastSetting() {
    const checkbox = document.getElementById('custom-broadcast-checkbox');
    if (!checkbox) return;

    // 读取保存的开关状态（默认关闭）
    const saved = localStorage.getItem('customBroadcastEnabled');
    broadcastEnabled = saved === 'true';
    checkbox.checked = broadcastEnabled;

    checkbox.addEventListener('change', () => {
        broadcastEnabled = checkbox.checked;
        if (broadcastEnabled) {
            localStorage.setItem('customBroadcastEnabled', 'true');
        } else {
            localStorage.setItem('customBroadcastEnabled', 'false');
        }
        // 若本地保存被关闭，则不持久化开关
        if (!localStorageEnabled) {
            localStorage.removeItem('customBroadcastEnabled');
        }
    });

    // 管理前缀列表：桌面端由 EasyCore 模态窗口处理，在线模式新标签页打开 EasyCore 前缀管理页
    const manageBtn = document.getElementById('manage-prefixes-btn');
    if (manageBtn) {
        manageBtn.addEventListener('click', () => {
            if (isDesktopApp()) {
                if (window.easyclass && typeof window.easyclass.call === 'function') {
                    try {
                        const ret = window.easyclass.call('openPrefixes', {});
                        if (ret && typeof ret.catch === 'function') {
                            ret.catch(err => {
                                console.error('打开前缀管理失败:', err);
                                showCustomAlert('打开前缀管理失败：' + (err && err.message ? err.message : err));
                            });
                        }
                    } catch (err) {
                        console.error('打开前缀管理失败:', err);
                        showCustomAlert('打开前缀管理失败');
                    }
                } else {
                    showCustomAlert('请在 EasyClass 客户端中使用前缀管理功能');
                }
                return;
            }
            let base = getApiBasePath();
            // getApiBasePath() 返回以 /easycore/ 结尾的路径
            if (base && base !== '/') {
                window.open(base + '?tab=prefixes', '_blank');
            } else {
                window.open('https://easyclass.zhrhello.top/easycore/?tab=prefixes', '_blank');
            }
        });
    }

    // 遮罩点击关闭
    const overlay = document.getElementById('broadcastOverlay');
    if (overlay) {
        overlay.addEventListener('click', hideBroadcastOverlay);
    }
}

// 加载播报前缀列表：已登录走个人 API；未登录或接口异常时回退系统默认前缀公开接口
async function loadBroadcastPrefixes() {
    try {
        const base = getApiBasePath();
        let res = await fetch(base + 'api/prefixes');
        if (res.ok) {
            const data = await res.json();
            const defaults = (data.defaults || []).map(p => p.text);
            const customs = (data.customs || []).map(p => p.text);
            broadcastPrefixes = defaults.concat(customs);
            console.log('[Randamer] 已获取个人前缀列表:', broadcastPrefixes.length, '条');
            return;
        }
        // 未登录(401)或接口异常(404/500)：回退系统默认前缀公开接口
        console.warn('[Randamer] 个人前缀接口不可用 (status=' + res.status + ')，回退系统默认前缀');
        res = await fetch(base + 'api/prefixes/default');
        if (res.ok) {
            const data = await res.json();
            broadcastPrefixes = data.prefixes || [];
            console.log('[Randamer] 已获取系统默认前缀:', broadcastPrefixes.length, '条');
        } else {
            broadcastPrefixes = [];
            console.error('[Randamer] 系统默认前缀接口也失败 (status=' + res.status + ')');
        }
    } catch (e) {
        console.error('[Randamer] 加载播报前缀失败:', e);
        broadcastPrefixes = [];
    }
}

// 显示点名播报遮罩
function showBroadcastOverlay(name) {
    if (!broadcastEnabled || broadcastPrefixes.length === 0) {
        console.log('[Randamer] 播报跳过: broadcastEnabled=' + broadcastEnabled + ', prefixCount=' + broadcastPrefixes.length);
        return;
    }

    const overlay = document.getElementById('broadcastOverlay');
    const nameEl = document.getElementById('broadcastName');
    const msgEl = document.getElementById('broadcastMessage');
    if (!overlay || !nameEl || !msgEl) return;

    // 随机选一条前缀并替换 {name} 占位符
    const prefix = broadcastPrefixes[Math.floor(Math.random() * broadcastPrefixes.length)];
    const message = prefix.replaceAll('{name}', name);

    nameEl.textContent = name;
    msgEl.textContent = message;
    overlay.style.display = 'flex';
    isBroadcastOverlayVisible = true;
}

// 关闭点名播报遮罩
function hideBroadcastOverlay() {
    if (!isBroadcastOverlayVisible) return;
    const overlay = document.getElementById('broadcastOverlay');
    if (overlay) overlay.style.display = 'none';
    isBroadcastOverlayVisible = false;
}

// 初始化设置功能
function initSettings() {
    const settingsButton = document.getElementById('settings-button');
    const settingsModal = document.getElementById('settings-modal');
    const protectionPoolSizeInput = document.getElementById('protection-pool-size');
    const poolSizeValue = document.getElementById('pool-size-value');
    const localStorageCheckbox = document.getElementById('local-storage-checkbox');

    // 设置滑块的初始值
    protectionPoolSizeInput.value = protectionPoolSize;
    poolSizeValue.textContent = protectionPoolSize;
    updateSliderBackground(protectionPoolSizeInput);

    // 设置本地保存开关的初始状态
    if (localStorageCheckbox) {
        localStorageCheckbox.checked = localStorageEnabled;
        
        // 监听本地保存开关变化
        localStorageCheckbox.addEventListener('change', () => {
            localStorageEnabled = localStorageCheckbox.checked;
            saveToLocalStorage(); // 保存开关状态
            
            if (localStorageEnabled) {
                // 如果开启，立即保存当前数据
                saveToLocalStorage();
            } else {
                // 如果关闭，清除其他数据，只保留开关状态
                localStorage.setItem('localStorageEnabled', 'false');
                localStorage.removeItem('xingming');
                localStorage.removeItem('protectionPoolSize');
                localStorage.removeItem('isNamesLoaded');
            }
        });
    }

    // 滑块值变化时更新显示和设置
    protectionPoolSizeInput.addEventListener('input', () => {
        const currentValue = parseFloat(protectionPoolSizeInput.value);
        const maxSize = parseInt(protectionPoolSizeInput.max);
        const roundedValue = Math.round(currentValue);

        if (roundedValue >= 1 && roundedValue <= maxSize) {
            protectionPoolSize = roundedValue;
            poolSizeValue.textContent = roundedValue;
            updateSliderBackground(protectionPoolSizeInput);

            // 调整排除列表大小
            while (paichuleibiao.length > protectionPoolSize) {
                paichuleibiao.shift();
            }

            // 保护池更新，重新缓存可用名单
            rebuildAvailableNamesCache();

            // 更新防重复保护池显示
            updateProtectionPoolDisplay();
            
            // 保存到本地存储
            saveToLocalStorage();
        }
    });

    // 打开设置框
    settingsButton.addEventListener('click', () => {
        settingsModal.style.display = 'block';
        // 添加强制重排以确保动画生效
        settingsModal.offsetHeight;
        settingsModal.classList.add('show');
    });

    // 点击模态框外部关闭
    window.addEventListener('click', (e) => {
        if (e.target === settingsModal) {
            const settingsContent = settingsModal.querySelector('.settings-content');
            settingsContent.style.animation = 'slideOut 0.3s ease-out forwards';
            settingsModal.classList.add('hiding');
            settingsModal.classList.remove('show');
            setTimeout(() => {
                settingsModal.style.display = 'none';
                settingsModal.classList.remove('hiding');
                settingsContent.style.animation = '';
            }, 300);
        }

        const nameSelectModal = document.getElementById('nameSelectModal');
        if (nameSelectModal && e.target === nameSelectModal) {
            const nameSelectContent = nameSelectModal.querySelector('.name-select-content');
            nameSelectContent.style.animation = 'slideOut 0.3s ease-out forwards';
            nameSelectModal.classList.add('hiding');
            nameSelectModal.classList.remove('show');
            setTimeout(() => {
                nameSelectModal.style.display = 'none';
                nameSelectModal.classList.remove('hiding');
                nameSelectContent.style.animation = '';
            }, 300);
        }

        const qrModal = document.getElementById('qrModal');
        if (qrModal && e.target === qrModal) {
            hideQrModal();
            setTimeout(() => showNameSelectModal(), 300);
        }

        const cloudListModal = document.getElementById('cloudListModal');
        if (cloudListModal && e.target === cloudListModal) {
            hideCloudListModal();
        }
    });
}

// 更新滑块背景
function updateSliderBackground(slider) {
    const value = parseFloat(slider.value);
    const min = parseInt(slider.min) || 0;
    const max = parseInt(slider.max);
    const percentage = ((value - min) / (max - min)) * 100;

    // 只使用默认颜色
    const color = '#45f3ff';
    slider.style.background = `linear-gradient(to right, ${color} 0%, ${color} ${percentage}%, #1c1c1c ${percentage}%, #1c1c1c 100%)`;
}

let fanyebeikaiguan = true; // 标记翻页笔遥控开关的状态
document.getElementById('fanyebeikaiguan-checkbox').addEventListener('change', () => {
    const fanyebeikaiguanCheckbox = document.getElementById('fanyebeikaiguan-checkbox');

    if (fanyebeikaiguanCheckbox.checked) {
        fanyebeikaiguan = true;
        // 重新添加键盘事件监听器
        document.addEventListener('keydown', handleKeyDown);
        // 显示提示弹窗
        showCustomAlert('您可以按下翻页笔上的"下一页"按钮来开始/停止随机点名。', '翻页笔遥控');
    } else {
        fanyebeikaiguan = false;
        // 移除键盘事件监听器
        document.removeEventListener('keydown', handleKeyDown);
    }
});

// 抽选性别筛选：默认「不限制」，点击即切换并立即生效
document.querySelectorAll('.gender-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => setDrawGenderFilter(btn.dataset.gender));
});

// 定义键盘事件处理函数
function handleKeyDown(event) {
    // 点名播报遮罩显示时：任意键关闭遮罩，不触发其他按键行为
    if (isBroadcastOverlayVisible) {
        hideBroadcastOverlay();
        return;
    }
    // 按下 PageDown、ArrowRight 或 ArrowDown 键时模拟按下按钮
    if (event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        if (shifouzaiyunxing) {
            document.getElementById('tingzhianniu').click();
        } else {
            document.getElementById('kaishianniu').click();
        }
    }
}

// 编辑名单弹窗相关变量
let editNamesModal = document.getElementById('editNamesModal');
let editNamesCardsContainer = document.getElementById('editNamesCardsContainer');
let saveNamesBtn = document.getElementById('saveNamesBtn');
let cancelEditNamesBtn = document.getElementById('cancelEditNamesBtn');
let addNameBtn = document.getElementById('addNameBtn');
let closeEditNamesBtn = document.getElementById('closeEditNamesBtn');
let batchSelectBtn = document.getElementById('batchSelectBtn');
let batchOperations = document.getElementById('batchOperations');
let singleOperations = document.getElementById('singleOperations');
let batchDeleteBtn = document.getElementById('batchDeleteBtn');
let cancelBatchBtn = document.getElementById('cancelBatchBtn');
let clearAllNamesBtn = document.getElementById('clearAllNamesBtn');
let batchAddNamesBtn = document.getElementById('batchAddNamesBtn');
let batchAddNamesModal = document.getElementById('batchAddNamesModal');
let batchAddNamesInput = document.getElementById('batchAddNamesInput');
let cancelBatchAddBtn = document.getElementById('cancelBatchAddBtn');
let confirmBatchAddBtn = document.getElementById('confirmBatchAddBtn');

let batchSelectMode = false;
let selectedCards = new Set();

// HTML 转义函数
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// 获取当前编辑的名字列表
function getCurrentEditNames() {
    const cards = editNamesCardsContainer.querySelectorAll('.edit-name-card:not([data-is-input])');
    const names = [];
    cards.forEach(card => {
        const nameDisplay = card.querySelector('.edit-name-display');
        if (nameDisplay) {
            names.push(nameDisplay.textContent);
        }
    });
    return names;
}

// 获取当前编辑卡片上的性别（与 getCurrentEditNames 下标一一对应）
function getCurrentEditGenders() {
    const cards = editNamesCardsContainer.querySelectorAll('.edit-name-card:not([data-is-input])');
    const genders = [];
    cards.forEach(card => {
        const nameDisplay = card.querySelector('.edit-name-display');
        if (nameDisplay) {
            genders.push(normalizeGender(card.dataset.gender));
        }
    });
    return genders;
}

// 把编辑弹窗里卡片上的名单和性别一并写回全局状态
function applyEditedNamesToState() {
    const names = getCurrentEditNames();
    setGendersFromArray(names, getCurrentEditGenders());
    xingming = names;
    return names;
}

// 创建名字卡片
function createEditNameCard(name, index, gender) {
    const card = document.createElement('div');
    card.className = 'edit-name-card';
    card.dataset.index = index;
    card.dataset.name = name;
    card.dataset.gender = normalizeGender(gender) || '';

    const nameDisplay = document.createElement('div');
    nameDisplay.className = 'edit-name-display';
    nameDisplay.textContent = name;

    // 按钮容器
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'edit-name-actions';

    // 编辑按钮
    const editBtn = document.createElement('button');
    editBtn.className = 'edit-name-edit-btn';
    editBtn.innerHTML = `
<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
`;
    editBtn.title = '编辑此名字';
    editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleEditName(card, nameDisplay);
    });

    // 性别按钮：未设置 → 男 → 女 → 未设置
    const genderBtn = document.createElement('button');
    genderBtn.className = 'edit-name-gender-btn';
    genderBtn.type = 'button';
    applyGenderButtonStyle(genderBtn, gender);
    genderBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = nextGender(card.dataset.gender);
        card.dataset.gender = next || '';
        applyGenderButtonStyle(genderBtn, next);
    });

    // 删除按钮
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'edit-name-delete-btn';
    deleteBtn.innerHTML = `
<svg viewBox="0 0 24 24"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
`;
    deleteBtn.title = '删除此名字';
    deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDeleteName(card);
    });

    actionsDiv.appendChild(editBtn);
    actionsDiv.appendChild(genderBtn);
    actionsDiv.appendChild(deleteBtn);
    card.appendChild(nameDisplay);
    card.appendChild(actionsDiv);

    // 卡片点击事件（用于多选）
    card.addEventListener('click', (e) => {
        // 如果点击的是按钮，不触发选择
        if (e.target.closest('button')) return;
        toggleCardSelection(card);
    });

    return card;
}

// 创建输入名字的卡片
function createNameInputCard() {
    const card = document.createElement('div');
    card.className = 'edit-name-card';
    card.dataset.isInput = 'true';

    const input = document.createElement('textarea');
    input.className = 'edit-name-card-input';
    input.placeholder = '输入姓名...';
    input.autofocus = true;

    const actions = document.createElement('div');
    actions.className = 'edit-name-input-actions';

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'edit-name-confirm-btn';
    confirmBtn.textContent = '确认';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'edit-name-cancel-btn';
    cancelBtn.textContent = '取消';

    actions.appendChild(confirmBtn);
    actions.appendChild(cancelBtn);
    card.appendChild(input);
    card.appendChild(actions);

    // 事件监听
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleAddNameConfirm(input.value);
        }
    });

    confirmBtn.addEventListener('click', () => {
        handleAddNameConfirm(input.value);
    });

    cancelBtn.addEventListener('click', () => {
        handleAddNameCancel(card);
    });

    // 自动聚焦
    setTimeout(() => input.focus(), 10);

    return card;
}

// 处理添加名字确认
async function handleAddNameConfirm(value) {
    const parsed = parseNameWithGender(value);
    const name = parsed.name;
    if (!name) {
        showCustomAlert('请输入有效的姓名');
        return;
    }

    if (!isValidNameLength(name)) {
        showCustomAlert(`姓名长度需为 ${MIN_NAME_LENGTH}-${MAX_NAME_LENGTH} 个字`);
        return;
    }

    // 检查是否重复
    const currentNames = getCurrentEditNames();
    if (currentNames.includes(name)) {
        showCustomAlert('该姓名已存在');
        return;
    }

    if (currentNames.length >= MAX_NAMES_COUNT) {
        showCustomAlert(`名单人数已达上限 (${MAX_NAMES_COUNT} 人)`);
        return;
    }

    // 识别到性别标签时先问一次，避免误判
    let gender = parsed.gender;
    if (gender) {
        const ok = await askConfirm(
            `系统识别到了性别标签：<br><b>${escapeHtml(name)}</b> → ${genderLabel(gender)}<br><br>是否自动应用？`,
            '识别到性别'
        );
        if (!ok) gender = null;
    }

    // 先移除输入卡片
    const inputCard = editNamesCardsContainer.querySelector('.edit-name-card[data-is-input="true"]');
    if (inputCard && inputCard.parentNode) {
        inputCard.parentNode.removeChild(inputCard);
    }

    // 创建新的名字卡片
    const newCard = createEditNameCard(name, currentNames.length, gender);
    editNamesCardsContainer.appendChild(newCard);
}

// 处理添加名字取消
function handleAddNameCancel(card) {
    if (card && card.parentNode) {
        card.parentNode.removeChild(card);
    }
}

// 处理编辑名字
function handleEditName(card, nameDisplay) {
    const oldName = nameDisplay.textContent;

    // 创建输入框
    const input = document.createElement('textarea');
    input.className = 'edit-name-card-input';
    input.style.height = '40px';
    input.style.marginBottom = '8px';
    input.value = oldName;

    // 替换显示为输入框
    nameDisplay.style.display = 'none';
    card.insertBefore(input, card.querySelector('.edit-name-actions'));
    input.focus();

    // 保存编辑
    function saveEdit() {
        const newName = input.value.trim();
        if (!newName) {
            showCustomAlert('请输入有效的姓名');
            input.focus();
            return;
        }

        if (!isValidNameLength(newName)) {
            showCustomAlert(`姓名长度需为 ${MIN_NAME_LENGTH}-${MAX_NAME_LENGTH} 个字`);
            input.focus();
            return;
        }

        // 检查是否重复
        const currentNames = getCurrentEditNames();
        if (currentNames.includes(newName) && newName !== oldName) {
            showCustomAlert('该姓名已存在');
            input.focus();
            return;
        }

        // 更新名字显示
        nameDisplay.textContent = newName;
        nameDisplay.style.display = '';
        card.removeChild(input);
    }

    // 监听事件
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            saveEdit();
        } else if (e.key === 'Escape') {
            // 取消编辑
            nameDisplay.style.display = '';
            card.removeChild(input);
        }
    });

    // 失去焦点时保存
    input.addEventListener('blur', () => {
        if (card.contains(input)) {
            saveEdit();
        }
    });
}

// 处理删除名字
function handleDeleteName(card) {
    // 直接从 DOM 中删除卡片
    if (card && card.parentNode) {
        card.parentNode.removeChild(card);
    }
}

// 切换卡片选中状态
function toggleCardSelection(card) {
    if (!batchSelectMode) return;

    if (selectedCards.has(card)) {
        selectedCards.delete(card);
        card.classList.remove('selected');
    } else {
        selectedCards.add(card);
        card.classList.add('selected');
    }

    // 更新批量删除按钮状态
    updateBatchDeleteButton();
}

// 更新批量删除按钮状态
function updateBatchDeleteButton() {
    const count = selectedCards.size;
    batchDeleteBtn.querySelector('span').textContent = `批量删除 (${count})`;
    batchDeleteBtn.disabled = count === 0;
    batchDeleteBtn.style.opacity = count === 0 ? '0.5' : '1';
}

// 切换多选模式
function toggleBatchSelectMode() {
    batchSelectMode = !batchSelectMode;
    updateBatchModeUI();
}

// 更新多选模式 UI
function updateBatchModeUI() {
    if (batchSelectMode) {
        batchOperations.style.display = 'flex';
        singleOperations.style.display = 'none';
        batchSelectBtn.style.background = 'rgba(255, 215, 0, 0.2)';
        batchSelectBtn.style.borderColor = 'rgba(255, 215, 0, 0.6)';
    } else {
        batchOperations.style.display = 'none';
        singleOperations.style.display = 'flex';
        batchSelectBtn.style.background = '';
        batchSelectBtn.style.borderColor = '';
        // 清除所有选中状态
        selectedCards.forEach(card => {
            card.classList.remove('selected');
        });
        selectedCards.clear();
    }
}

// 批量删除选中的卡片
function batchDeleteSelected() {
    if (selectedCards.size === 0) {
        showCustomAlert('请先选择要删除的名字');
        return;
    }

    const count = selectedCards.size;
    showCustomConfirm(`确定要删除选中的 ${count} 个名字吗？`, (confirmed) => {
        if (confirmed) {
            selectedCards.forEach(card => {
                if (card && card.parentNode) {
                    card.parentNode.removeChild(card);
                }
            });
            selectedCards.clear();
            updateBatchDeleteButton();
        }
    });
}

// 取消多选模式
function cancelBatchMode() {
    batchSelectMode = false;
    updateBatchModeUI();
}

// 清空所有名单
function clearAllNames() {
    const count = getCurrentEditNames().length;
    if (count === 0) {
        showCustomAlert('名单已经为空');
        return;
    }

    showCustomConfirm(`确定要清空所有 ${count} 个名字吗？此操作不可恢复。`, (confirmed) => {
        if (confirmed) {
            editNamesCardsContainer.innerHTML = '';
            selectedCards.clear();
            updateBatchDeleteButton();
        }
    });
}

// 添加名字
function handleAddName() {
    // 检查是否已经有输入卡片
    const existingInput = editNamesCardsContainer.querySelector('.edit-name-card[data-is-input="true"]');
    if (existingInput) {
        existingInput.querySelector('.edit-name-card-input').focus();
        return;
    }

    const inputCard = createNameInputCard();
    editNamesCardsContainer.appendChild(inputCard);

    // 滚动到底部
    editNamesCardsContainer.scrollTop = editNamesCardsContainer.scrollHeight;
}

// 计算名单更改内容
function calculateNameChanges(newNames, newGenders) {
    const oldNames = [...xingming];
    const oldSet = new Set(oldNames);
    const newSet = new Set(newNames);

    const removed = [];
    const added = [];

    // 找出被删除的名字
    oldNames.forEach(name => {
        if (!newSet.has(name)) {
            removed.push(name);
        }
    });

    // 找出新增的名字
    newNames.forEach(name => {
        if (!oldSet.has(name)) {
            added.push(name);
        }
    });

    // 找出性别被改动的名字（名字本身没增没删）
    const genders = newGenders || [];
    const changed = [];
    newNames.forEach((name, i) => {
        if (!oldSet.has(name)) return;
        const before = normalizeGender(nameGenders[name]);
        const after = normalizeGender(genders[i]);
        if (before !== after) {
            changed.push({ name, from: before, to: after });
        }
    });

    return { removed, added, changed };
}

// 生成更改标签的 HTML
function generateChangeTagsHTML(removed, added, changed) {
    let html = '<div class="name-change-tags">';

    // 删除的标签
    removed.forEach(name => {
        html += `<div class="name-change-tag remove">
<span class="icon">[-]</span>
<span class="name">${escapeHtml(name)}</span>
</div>`;
    });

    // 新增的标签
    added.forEach(name => {
        html += `<div class="name-change-tag add">
<span class="icon">[+]</span>
<span class="name">${escapeHtml(name)}</span>
</div>`;
    });

    // 性别变动标签
    (changed || []).forEach(c => {
        html += `<div class="name-change-tag gender">
<span class="icon">[~]</span>
<span class="name">${escapeHtml(c.name)} ${escapeHtml(genderLabel(c.from))} → ${escapeHtml(genderLabel(c.to))}</span>
</div>`;
    });

    html += '</div>';
    return html;
}

// 保存编辑后的名单
function saveEditedNames() {
    const newNames = getCurrentEditNames();
    if (newNames.length === 0) {
        showCustomAlert('请输入至少一个有效的姓名');
        return;
    }

    // 名单人数上限校验
    if (newNames.length > MAX_NAMES_COUNT) {
        showCustomAlert(`名单人数超过上限 (${MAX_NAMES_COUNT} 人)`);
        return;
    }

    // 名字长度校验
    const invalidName = newNames.find(name => !isValidNameLength(name));
    if (invalidName) {
        showCustomAlert(`名字「${invalidName}」长度不合规（需 ${MIN_NAME_LENGTH}-${MAX_NAME_LENGTH} 个字）`);
        return;
    }

    // 计算更改内容
    const newGenders = getCurrentEditGenders();
    const changes = calculateNameChanges(newNames, newGenders);

    // 如果没有更改，提示用户
    if (changes.removed.length === 0 && changes.added.length === 0 && changes.changed.length === 0) {
        showCustomAlert('名单没有变化，无需保存');
        return;
    }

    // 生成更改标签 HTML
    const changesHTML = generateChangeTagsHTML(changes.removed, changes.added, changes.changed);
    const genderNote = changes.changed.length > 0
        ? `<div style="font-size: 13px; color: #4da6ff; margin: 6px 0;">其中性别调整 ${changes.changed.length} 处</div>`
        : '';

    // 显示确认弹窗，包含更改内容
    const confirmMessage = `修改名单将重置保护池，是否继续？<br/>
<div style="font-size: 13px; color: #888; margin: 10px 0;">共 ${changes.removed.length + changes.added.length + changes.changed.length} 处更改：</div>
${genderNote}
${changesHTML}`;

    showCustomConfirm(confirmMessage, (confirmed) => {
        if (!confirmed) {
            return;
        }

        // 云名单模式下：先问清楚这次改动要落到哪里（本地 / 同步回云端）
        if (listSourceMode === 'cloud' && currentCloudList) {
            // 等确认弹窗的退场动画走完再弹，避免两层叠在一起
            setTimeout(openSaveModeModal, 320);
            return;
        }

        commitEditedNames();
    });
}

// 把编辑结果写回运行状态 + 本地存储（不关心来源是本地名单还是云名单）
function commitEditedNames() {
    // 更新名单与性别
    applyEditedNamesToState();
    isNamesLoaded = true;

    // 清空保护池
    paichuleibiao = [];
    rebuildAvailableNamesCache(); // 保护池更新，重新缓存可用名单
    updateProtectionPoolDisplay();

    // 保存到本地存储
    saveToLocalStorage();

    // 更新滑块的最大值为总人数
    updateSliderMax();

    // 更新显示
    const xingmingxianshi = document.getElementById('xingmingxianshi');
    if (xingmingxianshi && xingming.length > 0) {
        xingmingxianshi.textContent = '名单已更新';
    }

    // 更新按钮状态（启用按钮）
    updateButtonState();

    // 通知服务端名单已获取
    if (socket && socket.readyState === WebSocket.OPEN && yuanchengma) {
        wsSend({ type: 'is_names_geted', code: yuanchengma, is_geted: true });
    }

    // 关闭弹窗
    closeEditNamesModal();
}

// ==================== 云名单模式下的「保存方式」询问 ====================
// 编辑的名单本来是从云名单导入的，改动要落到哪里由用户决定：
//   local -> 保存为本地名单（切回本地模式，之后启动不再被云端覆盖）
//   cloud -> 同步更改到云名单（覆盖当前使用的云名单）

function openSaveModeModal() {
    const modal = document.getElementById('saveModeModal');
    if (!modal) {
        // 弹窗缺失时按"保存为本地"兜底，至少不让改动留在云名单里被下次启动覆盖
        applyLocalListMode();
        commitEditedNames();
        return;
    }

    const desc = document.getElementById('syncToCloudDesc');
    if (desc) {
        const name = (currentCloudList && currentCloudList.name) ? currentCloudList.name : '未命名';
        desc.textContent = '覆盖云名单「' + name + '」';
    }

    modal.style.display = 'flex';
    modal.offsetHeight;
    modal.classList.add('show');
}

function closeSaveModeModal() {
    const modal = document.getElementById('saveModeModal');
    if (!modal) return;
    const panel = modal.querySelector('.prompt-panel');
    if (panel) panel.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('show');
        modal.classList.remove('hiding');
        if (panel) panel.style.animation = '';
    }, 300);
}

function chooseSaveMode(mode) {
    // 取消则由保存方式弹窗的取消按钮处理（什么都不落，编辑弹窗保持打开）
    closeSaveModeModal();

    if (mode === 'local') {
        // 切回本地模式：清掉云名单与分组依据，改动以后不会再被云端覆盖
        applyLocalListMode();
        commitEditedNames();
        return;
    }

    // 先落本地状态（含本地缓存），再推云端
    commitEditedNames();
    syncEditedNamesToCloud();
}

// 把编辑后的名单同步到当前云名单
async function syncEditedNamesToCloud() {
    const listId = currentCloudList && currentCloudList.list_id;

    if (!listId) {
        applyLocalListMode();
        saveToLocalStorage();
        showCustomAlert('没找到对应的云名单，改动已保存在本地并切回本地模式。', '提示');
        return;
    }

    const names = xingming.slice();
    const items = names.map(name => ({
        name: name,
        gender: (nameGenders[name] !== undefined ? nameGenders[name] : null)
    }));

    try {
        const res = await fetch(`${getApiBasePath()}api/lists/${encodeURIComponent(listId)}/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ items: items })
        });

        if (!res.ok) {
            let msg = '同步失败（HTTP ' + res.status + '）';
            try {
                const data = await res.json();
                if (data && data.error) msg = data.error;
            } catch (e) { /* 响应体不是 JSON，用默认文案 */ }
            throw new Error(msg);
        }

        showCustomAlert('已同步到云名单「' + (currentCloudList.name || '未命名') + '」，共 ' + names.length + ' 人', '提示');
    } catch (error) {
        console.error('同步云名单失败:', error);
        // 推不上就退回本地模式，否则下次启动会拿云端旧内容把刚改的覆盖掉
        applyLocalListMode();
        saveToLocalStorage();
        showCustomAlert('同步失败：' + error.message + '\n改动已保留在本地，并已切换回本地模式。', '错误');
    }
}

// 按给定顺序把名字渲染成编辑卡片（清空后重建）
function renderEditNameCards(names) {
    editNamesCardsContainer.innerHTML = '';
    (names || []).forEach((name, index) => {
        const card = createEditNameCard(name, index, nameGenders[name]);
        editNamesCardsContainer.appendChild(card);
    });
}

// 按拼音给名字排序，用于编辑面板展示。
//
// 为什么必须单独排一遍：内存里的 xingming 每一轮点名都会被洗牌打乱（见
// kaishiSuijiDianming），直接把它的顺序铺到编辑面板上，老师看到的是一份
// 毫无规律的名字列表 —— 找一个学生得从头翻到尾。
//
// 排序以后端 `/api/pinyin` 为准（与云名单、座位表用的是同一套 pypinyin 结果），
// 拿不到就退回 `Intl.Collator('zh-Hans-CN')`（主流浏览器里就是按拼音排）。
async function sortNamesByPinyin(names) {
    const list = Array.isArray(names) ? names.slice() : [];
    if (list.length < 2) return list;

    try {
        const res = await fetch(`${getApiBasePath()}api/pinyin`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ names: list }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const raw = (data && Array.isArray(data.sortedNames)) ? data.sortedNames : null;
        if (!raw || raw.length !== list.length) throw new Error('返回结果不完整');
        // 后端返回的是 [{name, firstLetter, initials}]，这里只取 name；
        // 同时兼容"直接返回字符串数组"的旧形状，避免接口微调就整段失效。
        const sorted = raw.map(item => (item && typeof item === 'object') ? item.name : item);
        if (sorted.some(n => typeof n !== 'string' || !n)) throw new Error('返回结果含非法项');
        return sorted;
    } catch (err) {
        console.warn('拼音排序失败，改用本地排序：', err && err.message ? err.message : err);
        try {
            return list.slice().sort(new Intl.Collator('zh-Hans-CN').compare);
        } catch (_) {
            return list;
        }
    }
}

// 打开编辑名单弹窗
async function openEditNamesModal() {
    // 本地应用模式：打开独立的「本地名单」模态窗口
    if (isDesktopApp()) {
        openDesktopLocalListsModal();
        return;
    }
    // 先用当前内存顺序铺一版，避免等网络的那几百毫秒里面板是空的
    renderEditNameCards(xingming);

    // 重置多选模式
    batchSelectMode = false;
    selectedCards.clear();
    updateBatchModeUI();

    editNamesModal.style.display = 'flex';
    editNamesModal.offsetHeight;
    editNamesModal.classList.add('show');

    // 再把卡片重排成拼音序
    const before = getCurrentEditNames();
    const sorted = await sortNamesByPinyin(before);

    // 排序是异步的，回来时用户可能已经开始编辑了。只有"面板内容与发出请求时
    // 完全一致"才敢覆盖，否则会把用户刚敲进去的东西冲掉。
    const now = getCurrentEditNames();
    const untouched = now.length === before.length && now.every((n, i) => n === before[i]);
    if (!untouched) return;
    if (sorted.length !== before.length) return;
    if (sorted.every((n, i) => n === before[i])) return; // 本来就是拼音序，不必重绘

    renderEditNameCards(sorted);
    selectedCards.clear();
    updateBatchModeUI();
}

// 关闭编辑名单弹窗
function closeEditNamesModal() {
    const panel = editNamesModal.querySelector('.edit-names-panel');
    panel.style.animation = 'slideOut 0.3s ease-out forwards';
    editNamesModal.classList.add('hiding');
    editNamesModal.classList.remove('show');
    setTimeout(() => {
        editNamesModal.style.display = 'none';
        editNamesModal.classList.remove('hiding');
        panel.style.animation = '';
    }, 300);
}

// 打开批量添加名字弹窗
function openBatchAddNamesModal() {
    batchAddNamesInput.value = '';
    batchAddNamesModal.style.display = 'flex';
    batchAddNamesModal.offsetHeight;
    batchAddNamesModal.classList.add('show');
    setTimeout(() => batchAddNamesInput.focus(), 100);
}

// 关闭批量添加名字弹窗
function closeBatchAddNamesModal() {
    const panel = batchAddNamesModal.querySelector('.prompt-panel');
    panel.style.animation = 'slideOut 0.3s ease-out forwards';
    batchAddNamesModal.classList.add('hiding');
    batchAddNamesModal.classList.remove('show');
    setTimeout(() => {
        batchAddNamesModal.style.display = 'none';
        batchAddNamesModal.classList.remove('hiding');
        panel.style.animation = '';
    }, 300);
}

// 批量添加名字
async function batchAddNames() {
    const text = batchAddNamesInput.value.trim();
    if (!text) {
        showCustomAlert('请输入至少一个名字');
        return;
    }

    // 逐行解析，支持「张三 男」「李四，女」这类带性别标签的写法
    const entries = text.split('\n').map(parseNameWithGender).filter(e => e.name);
    if (entries.length === 0) {
        showCustomAlert('请输入至少一个有效的名字');
        return;
    }

    // 获取当前已有的名字
    const currentNames = getCurrentEditNames();
    const currentNamesSet = new Set(currentNames);

    // 过滤掉重复和长度不合规的名字
    const newEntries = [];
    const duplicates = [];
    const invalidLengths = [];
    entries.forEach(entry => {
        if (currentNamesSet.has(entry.name)) {
            duplicates.push(entry.name);
        } else if (!isValidNameLength(entry.name)) {
            invalidLengths.push(entry.name);
        } else {
            newEntries.push(entry);
            currentNamesSet.add(entry.name);
        }
    });

    // 数量上限：最多补充到 MAX_NAMES_COUNT
    const remainingSlots = MAX_NAMES_COUNT - currentNames.length;
    let overflowCount = 0;
    if (newEntries.length > remainingSlots) {
        overflowCount = newEntries.length - remainingSlots;
        newEntries.length = Math.max(0, remainingSlots);
    }

    // 汇总跳过原因
    const skipMessages = [];
    if (duplicates.length > 0) {
        skipMessages.push(`以下名字已存在，已自动跳过：\n${duplicates.slice(0, 10).join('\n')}${duplicates.length > 10 ? `\n...等 ${duplicates.length} 个` : ''}`);
    }
    if (invalidLengths.length > 0) {
        skipMessages.push(`以下名字长度不合规（需 ${MIN_NAME_LENGTH}-${MAX_NAME_LENGTH} 个字），已自动跳过：\n${invalidLengths.slice(0, 10).join('\n')}${invalidLengths.length > 10 ? `\n...等 ${invalidLengths.length} 个` : ''}`);
    }
    if (overflowCount > 0) {
        skipMessages.push(`名单人数已达上限 (${MAX_NAMES_COUNT} 人)，仅添加前 ${newEntries.length} 个，剩余 ${overflowCount} 个被跳过`);
    }
    if (skipMessages.length > 0) {
        showCustomAlert(skipMessages.join('\n\n'));
    }

    if (newEntries.length === 0) {
        closeBatchAddNamesModal();
        return;
    }

    // 识别到性别标签时，加入名单前先询问用户
    const genderCount = newEntries.filter(e => e.gender).length;
    let applyGender = false;
    if (genderCount > 0) {
        applyGender = await askConfirm(
            `系统识别到了 <b>${genderCount}</b> 个性别标签（本次共添加 ${newEntries.length} 个名字）。<br>应用后这些名字会带上性别，未识别到标签的名字保持「未设置」。<br><br>是否自动应用？`,
            '识别到性别标签'
        );
    }

    // 添加新名字到列表
    newEntries.forEach(entry => {
        const card = createEditNameCard(entry.name, currentNames.length, applyGender ? entry.gender : null);
        editNamesCardsContainer.appendChild(card);
    });

    closeBatchAddNamesModal();
    showCustomAlert(`成功添加 ${newEntries.length} 个名字`);
}

// 初始化编辑名单弹窗事件
function initEditNamesModal() {
    // 将"手动输入名单"选项绑定到编辑名单弹窗
    const manualInputOption = document.getElementById('manualInputOption');
    if (manualInputOption) {
        manualInputOption.addEventListener('click', () => {
            hideNameSelectModal();
            setTimeout(() => openEditNamesModal(), 300);
        });
    }

    // 保存按钮
    if (saveNamesBtn) {
        saveNamesBtn.addEventListener('click', saveEditedNames);
    }

    // 取消按钮
    if (cancelEditNamesBtn) {
        cancelEditNamesBtn.addEventListener('click', closeEditNamesModal);
    }

    // 关闭按钮
    if (closeEditNamesBtn) {
        closeEditNamesBtn.addEventListener('click', closeEditNamesModal);
    }

    // 添加名字按钮
    if (addNameBtn) {
        addNameBtn.addEventListener('click', handleAddName);
    }

    // 多选按钮
    if (batchSelectBtn) {
        batchSelectBtn.addEventListener('click', toggleBatchSelectMode);
    }

    // 批量删除按钮
    if (batchDeleteBtn) {
        batchDeleteBtn.addEventListener('click', batchDeleteSelected);
    }

    // 取消多选按钮
    if (cancelBatchBtn) {
        cancelBatchBtn.addEventListener('click', cancelBatchMode);
    }

    // 清空名单按钮
    if (clearAllNamesBtn) {
        clearAllNamesBtn.addEventListener('click', clearAllNames);
    }

    // 点击背景关闭
    if (editNamesModal) {
        editNamesModal.addEventListener('click', (e) => {
            if (e.target === editNamesModal) {
                closeEditNamesModal();
            }
        });
    }

    // 批量添加按钮
    if (batchAddNamesBtn) {
        batchAddNamesBtn.addEventListener('click', openBatchAddNamesModal);
    }

    // 批量添加弹窗取消按钮
    if (cancelBatchAddBtn) {
        cancelBatchAddBtn.addEventListener('click', closeBatchAddNamesModal);
    }

    // 批量添加弹窗确认按钮
    if (confirmBatchAddBtn) {
        confirmBatchAddBtn.addEventListener('click', batchAddNames);
    }

    // 批量添加弹窗背景关闭
    if (batchAddNamesModal) {
        batchAddNamesModal.addEventListener('click', (e) => {
            if (e.target === batchAddNamesModal) {
                closeBatchAddNamesModal();
            }
        });
    }

    // 批量添加弹窗 Ctrl+Enter 快捷键
    if (batchAddNamesInput) {
        batchAddNamesInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.ctrlKey) {
                batchAddNames();
            }
        });
    }

    // ESC 键关闭弹窗
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            // 保存方式弹窗在最上层，优先关它（关掉=放弃这次保存，编辑弹窗保持打开）
            const saveModeEl = document.getElementById('saveModeModal');
            if (saveModeEl && saveModeEl.classList.contains('show')) {
                closeSaveModeModal();
            } else if (batchAddNamesModal && batchAddNamesModal.classList.contains('show')) {
                closeBatchAddNamesModal();
            } else if (editNamesModal && editNamesModal.classList.contains('show')) {
                closeEditNamesModal();
            }
        }
    });
}

// 在 DOMContentLoaded 时初始化编辑名单弹窗事件
document.addEventListener('DOMContentLoaded', () => {
    initEditNamesModal();
    initSaveCloudNamesModal();
    initSaveModeModal();
});

// 保存到云名单相关变量
let saveCloudSaveMode = null;
let saveCloudSelectedListId = null;

// 获取EasyCore API路径
function getEasyCoreApiPath() {
    return 'https://easyclass.zhrhello.top/easycore/';
}

// HTML转义
function escapeHtmlForSaveCloud(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// 初始化保存云名单弹窗事件
function initSaveCloudNamesModal() {
    const saveCloudNamesBtn = document.getElementById('saveCloudNamesBtn');
    const createNewListOption = document.getElementById('createNewListOption');
    const overwriteListOption = document.getElementById('overwriteListOption');
    const newListNameInput = document.getElementById('newListNameInput');
    const cancelSaveCloudBtn = document.getElementById('cancelSaveCloudBtn');
    const confirmSaveCloudBtn = document.getElementById('confirmSaveCloudBtn');
    const saveCloudNamesModal = document.getElementById('saveCloudNamesModal');

    if (saveCloudNamesBtn) {
        saveCloudNamesBtn.addEventListener('click', openSaveCloudNamesModal);
    }

    if (createNewListOption) {
        createNewListOption.addEventListener('click', handleSelectNewListMode);
    }

    if (overwriteListOption) {
        overwriteListOption.addEventListener('click', handleSelectOverwriteMode);
    }

    if (newListNameInput) {
        newListNameInput.addEventListener('input', updateSaveCloudConfirmButton);
    }

    if (cancelSaveCloudBtn) {
        cancelSaveCloudBtn.addEventListener('click', closeSaveCloudNamesModal);
    }

    if (confirmSaveCloudBtn) {
        confirmSaveCloudBtn.addEventListener('click', handleConfirmSaveCloud);
    }

    if (saveCloudNamesModal) {
        saveCloudNamesModal.addEventListener('click', (e) => {
            if (e.target === saveCloudNamesModal) {
                closeSaveCloudNamesModal();
            }
        });
    }

    // 更新用户头像时同步显示/隐藏云保存按钮
    const originalUpdateUserAvatar = updateUserAvatar;
    if (typeof originalUpdateUserAvatar === 'function') {
        updateUserAvatar = function() {
            originalUpdateUserAvatar();
            const btn = document.getElementById('saveCloudNamesBtn');
            if (btn) {
                if (isLoggedIn) {
                    btn.classList.remove('hidden');
                } else {
                    btn.classList.add('hidden');
                }
            }
        };
        // 初始化时调用一次
        updateUserAvatar();
    }
}

// 初始化「保存方式」弹窗（本地 / 同步回云名单）
function initSaveModeModal() {
    const modal = document.getElementById('saveModeModal');
    const saveAsLocalOption = document.getElementById('saveAsLocalOption');
    const syncToCloudOption = document.getElementById('syncToCloudOption');
    const saveModeCancelBtn = document.getElementById('saveModeCancelBtn');

    if (saveAsLocalOption) {
        saveAsLocalOption.addEventListener('click', () => chooseSaveMode('local'));
    }

    if (syncToCloudOption) {
        syncToCloudOption.addEventListener('click', () => chooseSaveMode('cloud'));
    }

    // 取消 = 放弃这次保存：不动任何状态，编辑弹窗仍然开着
    if (saveModeCancelBtn) {
        saveModeCancelBtn.addEventListener('click', closeSaveModeModal);
    }

    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                closeSaveModeModal();
            }
        });
    }
}

// 打开保存云名单弹窗
function openSaveCloudNamesModal() {
    if (!isLoggedIn) {
        showCustomAlert('请先登录', '提示');
        return;
    }

    saveCloudSaveMode = null;
    saveCloudSelectedListId = null;

    document.getElementById('newListInputArea').style.display = 'none';
    document.getElementById('existingListSelectArea').style.display = 'none';
    document.getElementById('newListNameInput').value = '';
    document.getElementById('confirmSaveCloudBtn').disabled = true;

    // 重置选项样式
    document.getElementById('createNewListOption').classList.remove('selected');
    document.getElementById('overwriteListOption').classList.remove('selected');

    const modal = document.getElementById('saveCloudNamesModal');
    modal.style.display = 'flex';
    modal.offsetHeight;
    modal.classList.add('show');
}

// 关闭保存云名单弹窗
function closeSaveCloudNamesModal() {
    const modal = document.getElementById('saveCloudNamesModal');
    const promptPanel = modal.querySelector('.prompt-panel');
    promptPanel.style.animation = 'slideOut 0.3s ease-out forwards';
    modal.classList.add('hiding');
    setTimeout(() => {
        modal.style.display = 'none';
        modal.classList.remove('show');
        modal.classList.remove('hiding');
        promptPanel.style.animation = '';
    }, 300);
}

// 选择新建名单
function handleSelectNewListMode() {
    saveCloudSaveMode = 'new';
    saveCloudSelectedListId = null;

    document.getElementById('createNewListOption').classList.add('selected');
    document.getElementById('overwriteListOption').classList.remove('selected');

    document.getElementById('newListInputArea').style.display = 'block';
    document.getElementById('existingListSelectArea').style.display = 'none';
    document.getElementById('newListNameInput').focus();

    updateSaveCloudConfirmButton();
}

// 选择覆盖现有名单
function handleSelectOverwriteMode() {
    saveCloudSaveMode = 'overwrite';

    document.getElementById('overwriteListOption').classList.add('selected');
    document.getElementById('createNewListOption').classList.remove('selected');

    document.getElementById('newListInputArea').style.display = 'none';
    document.getElementById('existingListSelectArea').style.display = 'block';

    fetchExistingListsForOverwrite();
}

// 获取现有名单列表
async function fetchExistingListsForOverwrite() {
    const container = document.getElementById('existingListContainer');
    container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--text-dim);">加载中...</div>';

    try {
        const response = await fetch(getEasyCoreApiPath() + 'api/cloud-lists/list', {
            method: 'GET',
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('获取名单失败');
        }

        const data = await response.json();
        const lists = data.lists || [];

        if (lists.length === 0) {
            container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--text-dim);">暂无云名单</div>';
            return;
        }

        container.innerHTML = lists.map(list => `
            <div class="save-cloud-list-item" data-list-id="${escapeHtmlForSaveCloud(list.list_id)}" onclick="selectExistingList('${escapeHtmlForSaveCloud(list.list_id)}', this)">
                <div class="save-cloud-list-name">${escapeHtmlForSaveCloud(list.name)}</div>
                <div class="save-cloud-list-info">${escapeHtmlForSaveCloud(list.item_count || 0)}人${
                    (list.male_count || list.female_count)
                        ? ` · <span style="color:#4da6ff;">♂${escapeHtmlForSaveCloud(list.male_count || 0)}</span> <span style="color:#ff8fbf;">♀${escapeHtmlForSaveCloud(list.female_count || 0)}</span>`
                        : ''
                }</div>
            </div>
        `).join('');

    } catch (error) {
        container.innerHTML = '<div style="text-align: center; padding: 20px; color: var(--danger);">加载失败：' + escapeHtmlForSaveCloud(error.message) + '</div>';
    }
}

// 选择现有名单
function selectExistingList(listId, element) {
    saveCloudSelectedListId = listId;

    document.querySelectorAll('.save-cloud-list-item').forEach(item => {
        item.classList.remove('selected');
    });

    element.classList.add('selected');

    updateSaveCloudConfirmButton();
}

// 更新保存按钮状态
function updateSaveCloudConfirmButton() {
    const confirmBtn = document.getElementById('confirmSaveCloudBtn');

    if (saveCloudSaveMode === 'new') {
        const listName = document.getElementById('newListNameInput').value.trim();
        confirmBtn.disabled = !listName;
    } else if (saveCloudSaveMode === 'overwrite') {
        confirmBtn.disabled = !saveCloudSelectedListId;
    } else {
        confirmBtn.disabled = true;
    }
}

// 确认保存云名单
async function handleConfirmSaveCloud() {
    const names = getCurrentEditNames();
    const genders = getCurrentEditGenders();

    if (names.length === 0) {
        showCustomAlert('名单为空，无法保存', '提示');
        return;
    }

    // 名单人数上限校验（与云端 EasyCore 一致）
    if (names.length > MAX_NAMES_COUNT) {
        showCustomAlert(`名单人数超过上限 (${MAX_NAMES_COUNT} 人)，无法保存到云端`, '提示');
        return;
    }

    // 名字长度校验
    const invalidName = names.find(name => !isValidNameLength(name));
    if (invalidName) {
        showCustomAlert(`名字「${invalidName}」长度不合规（需 ${MIN_NAME_LENGTH}-${MAX_NAME_LENGTH} 个字），无法保存到云端`, '提示');
        return;
    }

    const confirmBtn = document.getElementById('confirmSaveCloudBtn');
    confirmBtn.disabled = true;
    confirmBtn.textContent = '保存中...';

    try {
        let listId;

        if (saveCloudSaveMode === 'new') {
            const listName = document.getElementById('newListNameInput').value.trim();

            if (!listName) {
                showCustomAlert('请输入名单名称', '提示');
                confirmBtn.disabled = false;
                confirmBtn.textContent = '保存';
                return;
            }

            const createResponse = await fetch(getEasyCoreApiPath() + 'api/lists', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ name: listName })
            });

            if (!createResponse.ok) {
                const errorData = await createResponse.json();
                throw new Error(errorData.error || '创建名单失败');
            }

            const createData = await createResponse.json();
            listId = createData.list.id;

        } else if (saveCloudSaveMode === 'overwrite') {
            if (!saveCloudSelectedListId) {
                showCustomAlert('请选择要覆盖的名单', '提示');
                confirmBtn.disabled = false;
                confirmBtn.textContent = '保存';
                return;
            }

            listId = saveCloudSelectedListId;
        }

        const items = names.map((name, i) => ({ name: name, gender: genders[i] || null }));

        const saveResponse = await fetch(getEasyCoreApiPath() + `api/lists/${listId}/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ items: items })
        });

        if (!saveResponse.ok) {
            const errorData = await saveResponse.json();
            throw new Error(errorData.error || '保存名单失败');
        }

        closeSaveCloudNamesModal();
        showCustomAlert('保存成功！共 ' + names.length + ' 人', '提示');

    } catch (error) {
        console.error('保存云名单失败:', error);
        showCustomAlert('保存失败：' + error.message, '错误');
    } finally {
        confirmBtn.disabled = false;
        confirmBtn.textContent = '保存';
    }
}
