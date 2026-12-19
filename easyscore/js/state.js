// 易积分 · 共享状态
const SORT_KEY = 'easyscore.sortMode';

function readSortMode() {
  try {
    return localStorage.getItem(SORT_KEY) === 'group' ? 'group' : 'name';
  } catch (e) {
    return 'name';
  }
}

export const state = {
  tableId: null,          // 当前积分表 id（URL ?score_id=）
  tableSource: 'cloud',   // 当前积分表来源（'local' | 'cloud'，URL ?source=）
  table: null,            // 积分表配置（含 balances）
  balances: [],           // 按拼音排序后的学生余额列表
  activeTab: 'operate',   // overview | operate | ledger
  batchMode: false,
  selectedItems: new Set(),  // 选中的 item_id 集合
  drafts: new Map(),         // item_id -> { kind, value, reason }（取消关闭保留的草稿）
  connId: null,              // WS hello 下发的连接 id
  // 排序方式：'name'（默认，按拼音首字母分桶）/ 'group'（按绑定的小组包分组）。
  // 偏好存 localStorage，换设备 / 换积分表都沿用；没有分组数据时会自动落回 'name'。
  sortMode: readSortMode(),
  // 绑定的小组包展开结果：[{ name, members: [姓名...] }]，由 main.js 拉取后写入。
  // 只存姓名集合，不存学生的分数——分数始终以 state.balances 为唯一来源。
  groups: [],
  // 当前表是否「加分直接抵消扣分」（offset_mode = 'direct'），由 main.js 的 applyTable 写入。
  // 该模式下两池不会同时非零（每笔落库立刻对冲），所以正分/负分只有一个有值：
  // 界面统一按单值展示——卡片只显示一个数，总览只出总分榜。
  // 特意存成对象字段而不是新导出一个函数：静态资源走 CDN 时，部署瞬间可能出现
  // 「新 JS + 旧 state.js」，跨模块 import 少一个导出会直接抛 SyntaxError 整页白屏；
  // 读对象字段最坏只是 undefined（退回两榜），不会炸。
  directOffset: false,
};
