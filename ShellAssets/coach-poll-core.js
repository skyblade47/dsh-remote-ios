'use strict'

// ============================================================================
// 创作教练 · relay 轮询「执行/空闲分账计时」纯逻辑（2026-11-14，长推理防误杀）
//
// 定位：**零依赖、可被 node 直接 require、也可被壳页当 <script> 加载** 的 UMD 模块
//   （写法与 coach-toolbar.js / coach-role.js 完全同口径）。只做计时账的纯计算，
//   不碰 DOM、不触网、不读盘 ⇒ node 直跑单测；轮询接线在 coach-net.js。
//
// 背景：真机长推理时，agent 一个 turn 可能持续很久且事件流静默，旧逻辑只看
//   「进展 key（status|updatedAt|lastSeq|suggestions）是否变化」，3 分钟 key 不变
//   就抛「等待空闲超时」——任务其实活着，属于误杀。用户拍板的修复语义：
//     · 只要 agent 任务执行中（服务端心跳 item.turnOpen === true），**不计任何超时**；
//     · 只按「对话空闲」（turn 闭合且无进展）累计空闲时长，空闲满 3 分钟才判超时；
//     · agent 循环长任务不设固定墙钟上限，由用户自己进对话确认，工作台只给计时与提示。
//
// 回落兼容（关键）：服务端尚未下发 turnOpen（老版本 / 404 窗口期）时字段为
//   null/undefined，本模块按**旧的纯 key 规则**计时（turnOpen 不参与），行为与改造前
//   逐字一致；只有显式拿到 true/false 才启用执行/空闲分账。
//
// 两条计时账（coach-net 每轮轮询调用一次，intervalMs = 本轮实际等待毫秒）：
//   · idleMs   连续「对话空闲」毫秒数：turnOpen=true 清零；key 变化清零；闭合/未知且
//               key 不变才累加。空闲超时（POLL_IDLE_MS=3min）判它。
//   · activeMs 「非执行中」累计毫秒数：turnOpen=true 冻结；其余（闭合/未知）累加。
//               总等待硬上限（POLL_MAX_MS=15min）改判它，执行中的时间不再消耗上限。
// ============================================================================

;(function (root, factory) {
  var mod = factory()
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  if (root) root.WCCoachPollCore = mod
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict'

  function isFiniteNum(v) {
    return typeof v === 'number' && isFinite(v)
  }

  function numOr(v, fallback) {
    return isFiniteNum(v) && v >= 0 ? v : fallback
  }

  /**
   * 下一轮的「连续空闲毫秒数」。
   * @param {object} p
   * @param {string} p.prevKey 上一轮进展 key
   * @param {string} p.key 本轮进展 key（status|updatedAt|lastSeq|suggestions；404 期为 '404'）
   * @param {boolean|null|undefined} p.turnOpen 服务端心跳：true=agent 执行中；false=已闭合；
   *        null/undefined=老服务端未下发，回落纯 key 规则
   * @param {number} p.idleMs 本轮之前累计的空闲毫秒数
   * @param {number} p.intervalMs 本轮轮询间隔毫秒
   * @returns {number} 下一轮 idleMs
   */
  function nextIdleMs(p) {
    var input = p && typeof p === 'object' ? p : {}
    var intervalMs = numOr(input.intervalMs, 0)
    var idleMs = numOr(input.idleMs, 0)
    // agent 执行中：空闲账立即清零（执行中的每一秒都不算空闲）
    if (input.turnOpen === true) return 0
    // 有新进展（key 变化）：空闲账清零
    if (input.key !== input.prevKey) return 0
    // 闭合（false）或未知（null/undefined，回落旧规则）且 key 不变：空闲累计
    return idleMs + intervalMs
  }

  /**
   * 下一轮的「非执行中累计毫秒数」（总等待硬上限改判这条账）。
   * @param {object} p
   * @param {boolean|null|undefined} p.turnOpen 同上
   * @param {number} p.activeMs 本轮之前累计的非执行中毫秒数
   * @param {number} p.intervalMs 本轮轮询间隔毫秒
   * @returns {number} 下一轮 activeMs
   */
  function nextActiveMs(p) {
    var input = p && typeof p === 'object' ? p : {}
    var intervalMs = numOr(input.intervalMs, 0)
    var activeMs = numOr(input.activeMs, 0)
    // agent 执行中：冻结，执行时间不消耗总上限
    if (input.turnOpen === true) return activeMs
    // 闭合 / 未知（回落旧规则，旧墙钟口径本就全程累计）：累加
    return activeMs + intervalMs
  }

  /** 空闲超时：连续空闲达到上限（默认 POLL_IDLE_MS=3min，由接线层传入）。 */
  function isIdleTimeout(idleMs, limit) {
    return numOr(idleMs, 0) > numOr(limit, 0)
  }

  /** 总等待超时：非执行中累计达到硬上限（默认 POLL_MAX_MS=15min，由接线层传入）。 */
  function isActiveTimeout(activeMs, limit) {
    return numOr(activeMs, 0) > numOr(limit, 0)
  }

  return {
    nextIdleMs: nextIdleMs,
    nextActiveMs: nextActiveMs,
    isIdleTimeout: isIdleTimeout,
    isActiveTimeout: isActiveTimeout,
  }
})
