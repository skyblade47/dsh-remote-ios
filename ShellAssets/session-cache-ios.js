'use strict'

// ============================================================================
// 会话保活 · iPad 原生存储接线层（2026-12-05，对齐 PC session-cache-idb.js 的接口）
//
// 为什么不用 IndexedDB：iPad 壳页 origin 是 `http://127.0.0.1:<动态端口>`，冷启动端口会变，
//   localStorage / IndexedDB 按 origin 隔离 ⇒ 跨重启必然丢。原生侧按 key（root|relPath）
//   落 Documents 下的 JSON 才稳定。
//
// 范围：只承载**创作教练对话**（getCoach/putCoach）。正文快照缓存（docs）在 iPad 不启用——
//   本地读盘是原生桥，切开文档已经足够快，且 200 篇 × 2MB 会撑爆沙盒；接口保留空实现，
//   保证与 PC 的 WCSessionIDB 形状一致（writing.js 若未来接入也不会崩）。
//
// 🔴 fail-soft：桥缺失 / 返回异常 ⇒ 一律安全空值，永不抛进 coach-chat-net。
// ============================================================================

;(function (root, factory) {
  var mod = factory(root)
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  else if (root) root.WCSessionIDB = mod
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
  'use strict'

  var Core = root.WCSessionCache || null

  function api() { return root.wcStorage || null }

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }

  // ── 正文快照：iPad 不启用（见文件头），保持接口存在 ─────────────────────────────
  function getDoc() { return Promise.resolve(null) }
  function putDoc() { return Promise.resolve() }

  // ── 教练对话：原生桥 coachChatLoad/coachChatSave（key = root|relPath）───────────
  function getCoach(key) {
    if (!Core || !key) return Promise.resolve(null)
    var wc = api()
    if (!wc || typeof wc.coachChatLoad !== 'function') return Promise.resolve(null)
    try {
      return Promise.resolve(wc.coachChatLoad(String(key))).then(function (r) {
        var env = isObj(r) && r.ok === true ? r.envelope : null
        return Core.isValidCoachEnvelope(env) ? env : null
      }).catch(function () { return null })
    } catch (e) {
      return Promise.resolve(null)
    }
  }

  function putCoach(env) {
    if (!Core || !Core.isValidCoachEnvelope(env)) return Promise.resolve()
    var wc = api()
    if (!wc || typeof wc.coachChatSave !== 'function') return Promise.resolve()
    try {
      return Promise.resolve(wc.coachChatSave(env)).catch(function () {})
    } catch (e) {
      return Promise.resolve()
    }
  }

  // 换工作区清库：iOS 侧按 key 前缀清理由原生实现，这里暂不启用（正文快照未开启）。
  function clearRoot() { return Promise.resolve() }

  return {
    getDoc: getDoc,
    putDoc: putDoc,
    getCoach: getCoach,
    putCoach: putCoach,
    clearRoot: clearRoot,
  }
})
