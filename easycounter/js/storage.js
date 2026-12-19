/*
 * 本地存储工具 —— 只存 UI 偏好，不再存任何计票数据。
 *
 * 计票数据保存在数据源（本地数据核或云端 EasyCore）的计票库中，
 * 每个操作即时落库并通过 WebSocket 多端同步。
 * 这里仅保留「操作模式 / 快速查找 / 外观主题」三项本机偏好。
 */
const Storage = {
    get(key, defaultValue = null) {
        try {
            const item = localStorage.getItem('easyCounter_' + key);
            return item === null ? defaultValue : JSON.parse(item);
        } catch (e) {
            return defaultValue;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem('easyCounter_' + key, JSON.stringify(value));
        } catch (e) {
            console.error('Storage error:', e);
        }
    },
    remove(key) {
        try {
            localStorage.removeItem('easyCounter_' + key);
        } catch (e) {
            console.error('Storage remove error:', e);
        }
    }
};
