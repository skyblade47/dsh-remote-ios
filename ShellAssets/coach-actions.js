'use strict'

// ============================================================================
// 创作教练 · 建议「应用 / 忽略」共享动作（2026-11-14，悬浮流式对话）
//
// 定位：**零 DOM、零网络、可 node require、可壳页 <script>** 的 UMD 纯流程模块
//   （口径同 coach-poll-core.js / proofread.js）。右栏台账（coach-net.js）与悬浮对话
//   卡片（coach-chat-net.js）渲染不同，但「应用一条建议」的副作用序列完全一致，抽到此
//   共用，避免两份漂移：
//     ① 校对纯逻辑 Proof.applySuggestion 生成新正文（纯函数，绝不自动改正文）；
//     ② 只有用户点击才经 bridge.setText 写回，再对剩余条目重判定位（锚点可能漂）；
//     ③ flush 落盘；任何一步失败都回传结构化结果，由调用方决定怎么提示。
//
// 红线：本模块不碰全局、不碰 document；bridge 与 Proof 由调用方注入，缺失即返回错误，
//   不抛异常、不白屏。正文只在 applySuggestion 返回 changed=true 时才被写一次。
// ============================================================================

;(function (root, factory) {
  var mod = factory()
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  if (root) root.WCCoachActions = mod
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict'

  function err(code, message) { return { ok: false, code: code, error: message } }

  /**
   * 应用一条建议到当前正文。
   * @param {object} p
   * @param {object} p.Proof 校对纯逻辑（window.WCProofread），必须含 applySuggestion/locateItem
   * @param {object} p.bridge 写作客户端桥（__wcProofBridge），必须含 text/setText，flush 可选
   * @param {object} p.item 单条建议（含 original/suggestion 等）
   * @param {Array<object>} [p.siblings] 同批其余建议：写回后逐条重判定位，失败标 .failed
   * @returns {Promise<object>} {ok, changed?, code?, error?, flush?}
   *   · NOT_READY   依赖缺失（Proof/bridge/item）
   *   · NOT_EDITABLE 当前没有可写文档
   *   · APPLY_FAILED 原文定位/替换失败（未改正文），item 已带 .failed
   *   · FLUSH_FAILED 正文已改但保存失败
   */
  async function applySuggestion(p) {
    var input = p && typeof p === 'object' ? p : {}
    var Proof = input.Proof
    var bridge = input.bridge
    var item = input.item
    if (!Proof || typeof Proof.applySuggestion !== 'function') return err('NOT_READY', '校对纯逻辑模块没加载（proofread.js 版本不匹配？）')
    if (!bridge || typeof bridge.text !== 'function' || typeof bridge.setText !== 'function') {
      return err('NOT_READY', '写作客户端桥没找到（shell 版本不匹配？）')
    }
    if (!item || typeof item !== 'object') return err('NOT_READY', '缺少建议条目，无法应用')
    if (bridge.editable && !bridge.editable()) return err('NOT_EDITABLE', '没有打开文档，无法应用')

    var r = Proof.applySuggestion(bridge.text() || '', item)
    if (!r.ok) {
      item.failed = r.error
      return err('APPLY_FAILED', '没找到这条原文，未改动（' + r.error + '）')
    }
    if (!r.changed) return { ok: true, changed: false } // 建议与原文相同，无事发生

    bridge.setText(r.text)
    // 正文一变，其余条目携带的锚点可能漂移：逐条重判，定位不到的标 failed（只标记，不剔除）。
    var siblings = Array.isArray(input.siblings) ? input.siblings : []
    for (var k = 0; k < siblings.length; k++) {
      if (siblings[k] === item) continue
      if (typeof Proof.locateItem !== 'function') break
      var lr = Proof.locateItem(bridge.text() || '', siblings[k])
      if (!lr.ok) siblings[k].failed = lr.error
    }
    var f = typeof bridge.flush === 'function' ? await bridge.flush() : null
    if (f && f.ok === false) return err('FLUSH_FAILED', '已改这一处，但保存失败：' + (f.error || '未知错误'))
    return { ok: true, changed: true, flush: f || null }
  }

  /**
   * 从一批建议里剔除指定 id（纯函数，返回新数组，不改入参）。
   * 「忽略」不改正文，只把条目从列表/卡片数据里拿掉。
   */
  function skipItem(items, id) {
    var list = Array.isArray(items) ? items : []
    return list.filter(function (x) { return x && x.id !== id })
  }

  return {
    applySuggestion: applySuggestion,
    skipItem: skipItem,
  }
})
