'use strict'

// ============================================================================
// 写作客户端 · 创作教练「跨轮建议台账」纯逻辑（对话职责细分 §6 R-2、§7 F5–F8 接线）
//
// 职责：把每一轮创作教练建议按**锚点**（original 归一化文本，口径见 coach-suggestion-audit）
//   累积成一份本地台账，回答两个问题：
//     · 这条建议过去几轮出现过、每轮处于采纳/变相采纳/未动哪一态（stateSeq）；
//     · 它是否已满足 F8「连续 3 轮未动 ⇒ 自动标撤」（isWithdrawn，只标记不删数据）。
//
// 🔑 设计取舍（设计件 §6 R-2）：
//   · 台账是**本地辅助态**，不是作品内容 —— 只落 localStorage（单 key，见 LEDGER_KEY），
//     不随工作区/文档走、零 IPC、零主进程与 preload 改动，换机器即自然消失，风险最小；
//   · 纯逻辑模块：不碰 DOM、不发请求、不改正文、自己不读写 localStorage（读写由接线层
//     coach-net.js 的 loadLedger/saveLedger 负责），node 可直接 require 单测；
//   · 全部函数**不改入参**（输入先深拷贝再处理），坏数据 fail-soft 回空台账，绝不抛到 UI。
//
// 依赖：coach-suggestion-audit（window.WCSuggestionAudit / node require）—— 归一化、
//   锚点去重（F6）、三态判定（F5）、自动标撤阈值（AUTO_WITHDRAW_ROUNDS）全部复用，不另立口径。
// ============================================================================

;(function (root, factory) {
  var mod = factory(typeof require === 'function'
    ? require('./coach-suggestion-audit')
    : (root && root.WCSuggestionAudit) || null)
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  if (root) root.WCCoachLedger = mod
})(typeof window !== 'undefined' ? window : null, function (Audit) {
  'use strict'

  // ── 常量（一处可改）──────────────────────────────────────────────────────
  var LEDGER_KEY = 'wc.coachLedger.v1' // localStorage 键，沿用 wc. 点分前缀（同 wc.writingQueue）
  var LEDGER_VERSION = 1
  var MAX_STATE_SEQ = 10 // 每锚点 stateSeq 封顶保留最近 N 个态（防无限增长）
  var DEFAULT_MAX_ANCHORS = 200 // 单文档锚点数上限
  var DEFAULT_MAX_DOCS = 50 // 台账内文档条目上限

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }
  function isNonEmptyStr(v) { return typeof v === 'string' && v.length > 0 }

  // ── 空台账 / 归一化（坏数据 fail-soft）────────────────────────────────────

  /** 一份全新的空台账。 */
  function emptyLedger() {
    return { version: LEDGER_VERSION, docs: Object.create(null) }
  }

  /**
   * 把任意来源（localStorage 反序列化结果、旧版本、脏数据）归一化成合法台账。
   * 规则：
   *   · 非对象 / 版本不符 / docs 非对象 ⇒ 回空台账（fail-soft，不抛异常）；
   *   · 逐文档、逐锚点只挑合法字段重建，stateSeq 只保留合法三态、超出 MAX_STATE_SEQ 截最近；
   *   · **不改入参**（从头组装新对象），调用方拿到的永远是结构可信的台账。
   */
  function normalizeLedger(raw) {
    var out = emptyLedger()
    if (!isObj(raw) || raw.version !== LEDGER_VERSION || !isObj(raw.docs)) return out
    var srcDocs = raw.docs
    Object.keys(srcDocs).forEach(function (relPath) {
      var srcDoc = srcDocs[relPath]
      if (!isNonEmptyStr(relPath) || !isObj(srcDoc) || !isObj(srcDoc.anchors)) return
      var anchors = Object.create(null)
      Object.keys(srcDoc.anchors).forEach(function (anchor) {
        var rec = srcDoc.anchors[anchor]
        if (!isNonEmptyStr(anchor) || !isObj(rec) || !Array.isArray(rec.stateSeq)) return
        var seq = rec.stateSeq.filter(function (s) {
          return Audit.STATES.indexOf(s) >= 0
        })
        if (seq.length > MAX_STATE_SEQ) seq = seq.slice(seq.length - MAX_STATE_SEQ)
        var lastItem = isObj(rec.lastItem)
          ? {
            original: typeof rec.lastItem.original === 'string' ? rec.lastItem.original : '',
            suggestion: typeof rec.lastItem.suggestion === 'string' ? rec.lastItem.suggestion : '',
            reason: typeof rec.lastItem.reason === 'string' ? rec.lastItem.reason : '',
            severity: typeof rec.lastItem.severity === 'string' ? rec.lastItem.severity : '',
          }
          : { original: '', suggestion: '', reason: '', severity: '' }
        anchors[anchor] = {
          stateSeq: seq,
          rounds: typeof rec.rounds === 'number' && isFinite(rec.rounds) && rec.rounds >= 0
            ? Math.floor(rec.rounds) : seq.length,
          lastAt: typeof rec.lastAt === 'number' && isFinite(rec.lastAt) ? rec.lastAt : 0,
          lastItem: lastItem,
        }
      })
      if (Object.keys(anchors).length) out.docs[relPath] = { anchors: anchors }
    })
    return out
  }

  // ── F8：自动标撤判定 ─────────────────────────────────────────────────────

  /**
   * 某锚点的 stateSeq 是否已满足「末尾连续 AUTO_WITHDRAW_ROUNDS 个 untouched」。
   * 中间只要出现一次 adopted/partial，连续计数即断（与 audit.summarizeRounds 同一语义）。
   * 入参直接给 stateSeq 数组（接线层从台账取），非数组按空处理 ⇒ false。
   */
  function isWithdrawn(stateSeq) {
    var seq = Array.isArray(stateSeq) ? stateSeq : []
    if (seq.length < Audit.AUTO_WITHDRAW_ROUNDS) return false
    var consecutive = 0
    for (var k = seq.length - 1; k >= 0; k--) {
      if (seq[k] === 'untouched') consecutive++
      else break
    }
    return consecutive >= Audit.AUTO_WITHDRAW_ROUNDS
  }

  // ── 记一轮（纯函数：返回新台账，不改入参）────────────────────────────────

  /**
   * 把**本轮**建议清单记进台账，返回一份新台账（深拷贝后写入，入参与其嵌套对象均不被修改）。
   *
   * @param ledger   既有台账（任意脏值会先过 normalizeLedger）
   * @param relPath  文档相对路径（台账按文档分区；非空字符串才记录，否则原样返回归一化副本）
   * @param items    本轮建议（先走 audit.dedupeByAnchor 去重 F6；无锚点条目跳过——没法跨轮识别）
   * @param docText  当前正文全文，交给 audit.judgeSuggestion 判三态（F5/F7）
   * @param now      本轮时间戳（毫秒）；非有限数兜底 Date.now()
   *
   * 每个锚点：stateSeq 末尾追加本轮一态（封顶截最近 MAX_STATE_SEQ 个）、rounds+1、
   *   lastAt 更新、lastItem 存本轮条目快照（只留渲染需要的四个字段，避免台账随 item 形状膨胀）。
   */
  function recordRound(ledger, relPath, items, docText, now) {
    var next = normalizeLedger(ledger) // normalize 已产出全新对象，后续直接改 next 即不污染入参
    if (!isNonEmptyStr(relPath)) return next
    var at = typeof now === 'number' && isFinite(now) ? now : Date.now()

    var list = Array.isArray(items) ? items : []
    var deduped = Audit.dedupeByAnchor(list).items
    if (!next.docs[relPath]) next.docs[relPath] = { anchors: Object.create(null) }
    var anchors = next.docs[relPath].anchors

    for (var i = 0; i < deduped.length; i++) {
      var it = deduped[i]
      var anchor = Audit.anchorOf(it)
      if (!anchor) continue // 无锚点条目不进台账（跨轮无法识别为同一条）
      var verdict = Audit.judgeSuggestion(docText, it)
      var rec = anchors[anchor]
      if (!rec) {
        rec = { stateSeq: [], rounds: 0, lastAt: 0, lastItem: { original: '', suggestion: '', reason: '', severity: '' } }
        anchors[anchor] = rec
      }
      rec.stateSeq.push(verdict.state)
      if (rec.stateSeq.length > MAX_STATE_SEQ) rec.stateSeq = rec.stateSeq.slice(rec.stateSeq.length - MAX_STATE_SEQ)
      rec.rounds += 1
      rec.lastAt = at
      rec.lastItem = {
        original: typeof it.original === 'string' ? it.original : '',
        suggestion: typeof it.suggestion === 'string' ? it.suggestion : '',
        reason: typeof it.reason === 'string' ? it.reason : '',
        severity: typeof it.severity === 'string' ? it.severity : '',
      }
    }
    return next
  }

  // ── 防膨胀裁剪（按 lastAt 最旧优先删）────────────────────────────────────

  /**
   * 裁剪台账防止 localStorage 无限膨胀，返回新台账（不改入参）：
   *   · 每个文档锚点数 > maxAnchorsPerDoc ⇒ 按 lastAt 升序删最旧的；
   *   · 文档条目数 > maxDocs ⇒ 按该文档**最新锚点 lastAt** 升序整文档删最旧的。
   * 同 lastAt 的并列情况用锚点/路径字典序兜底，保证裁剪结果稳定可测。
   */
  function pruneLedger(ledger, opts) {
    var norm = normalizeLedger(ledger)
    var maxAnchors = isObj(opts) && typeof opts.maxAnchorsPerDoc === 'number' && isFinite(opts.maxAnchorsPerDoc)
      ? Math.floor(opts.maxAnchorsPerDoc) : DEFAULT_MAX_ANCHORS
    var maxDocs = isObj(opts) && typeof opts.maxDocs === 'number' && isFinite(opts.maxDocs)
      ? Math.floor(opts.maxDocs) : DEFAULT_MAX_DOCS

    // ① 先逐文档裁锚点
    Object.keys(norm.docs).forEach(function (relPath) {
      var anchors = norm.docs[relPath].anchors
      var keys = Object.keys(anchors)
      if (keys.length <= maxAnchors) return
      keys.sort(function (a, b) {
        return (anchors[a].lastAt - anchors[b].lastAt) || (a < b ? -1 : a > b ? 1 : 0)
      })
      for (var i = 0; i < keys.length - maxAnchors; i++) delete anchors[keys[i]]
    })

    // ② 再裁文档数（整文档最旧优先）
    var docs = Object.keys(norm.docs)
    if (docs.length > maxDocs) {
      var newestAt = function (relPath) {
        var anchors = norm.docs[relPath].anchors
        var max = 0
        Object.keys(anchors).forEach(function (a) { if (anchors[a].lastAt > max) max = anchors[a].lastAt })
        return max
      }
      docs.sort(function (a, b) {
        return (newestAt(a) - newestAt(b)) || (a < b ? -1 : a > b ? 1 : 0)
      })
      for (var j = 0; j < docs.length - maxDocs; j++) delete norm.docs[docs[j]]
    }
    return norm
  }

  return {
    LEDGER_KEY: LEDGER_KEY,
    LEDGER_VERSION: LEDGER_VERSION,
    MAX_STATE_SEQ: MAX_STATE_SEQ,
    emptyLedger: emptyLedger,
    normalizeLedger: normalizeLedger,
    recordRound: recordRound,
    isWithdrawn: isWithdrawn,
    pruneLedger: pruneLedger,
  }
})
