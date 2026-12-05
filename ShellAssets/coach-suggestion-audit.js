'use strict'

// ============================================================================
// 写作客户端 · 创作教练「建议机检」纯逻辑（对话职责细分 §7 可机检 F5–F8）
//
// 背景：设计件 §7 要求把 AI 建议里能机械判定的四件事做成可机检、不靠模型自觉：
//   · F5 三态判定 —— 建议被「采纳 / 变相采纳 / 未动」
//   · F6 锚点不重复 —— 同一锚点（original 归一化）的建议只留一条
//   · F7 归一化后逐字命中 —— 压掉所有空白后，original 仍要能在正文逐字定位
//   · F8 连提三轮自动标撤 —— 同锚点建议连续 3 轮「未动」就标撤（不再打扰，不删数据）
//
// 🔑 为什么是纯模块、且放在客户端：
//   · 实时正文只在客户端（__wcProofBridge.text() = Editor.getText()），服务端拿不到；
//   · 本模块零依赖、只做判定，**不改入参、不碰 DOM、不发请求、不改正文、不持久化**，
//     node 可直接 require、壳页可 <script> 加载（极薄 UMD，同 proofread.js / coach-toolbar.js）。
//   · 接线（轮询正文、把状态渲染进面板、把台账落盘）是下一阶段的独立工作，本模块只产出
//     「事实 + 状态」，不预设存储形状。
//
// 归一化口径与 proofread.js 的 locateFuzzy / writing-count-core 的 countWords 完全一致：
//   一律 `String(x).replace(/\s+/g, '')`（压掉所有空白字符，含全角空格 \u3000）。
//   ⚠️ 不要改成裸 length —— engines.js 那种裸 length 已被设计件 F1 标为口径漂移。
// ============================================================================

;(function (root, factory) {
  var mod = factory()
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  if (root) root.WCSuggestionAudit = mod
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict'

  // ── 常量（一处可改，机检阈值集中在这）─────────────────────────────────────
  var STATES = ['adopted', 'partial', 'untouched'] // 采纳 / 变相采纳 / 未动
  var STATE_LABELS = { adopted: '采纳', partial: '变相采纳', untouched: '未动' }
  var AUTO_WITHDRAW_ROUNDS = 3 // F8：连续「未动」达此轮数 ⇒ 自动标撤

  // ── 小工具（口径对齐 proofread.js）────────────────────────────────────────

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }

  /** 归一化：压掉所有空白（含全角空格）。F7 的「归一化后逐字命中」就靠它。 */
  function squeeze(s) {
    return String(s == null ? '' : s).replace(/\s+/g, '')
  }

  /**
   * 建议的稳定锚点（F6/F8 识别「同一条建议」的键）。
   * 现有数据的 id 每次请求重新生成、不可跨请求比对（见 proofread.validateReport 的 't'+n），
   * 故按设计件 F6 用 **original 归一化文本** 当锚点；original 缺失 ⇒ 空串（调用方据此丢弃）。
   */
  function anchorOf(item) {
    if (!isObj(item)) return ''
    return squeeze(item.original)
  }

  /** 针（建议替换后的归一化文本）；删除类建议 suggestion 为 '' ⇒ 空串，属合法。 */
  function replacementOf(item) {
    if (!isObj(item)) return ''
    return squeeze(item.suggestion)
  }

  // ── F7：归一化后逐字命中 ─────────────────────────────────────────────────

  /**
   * 压空白后，original 能否在正文里**逐字**定位（子串命中即 true）。
   * 与 proofread.locateFuzzy 同一口径，但这里只回答「在不在」，不返回区间（区间是改正文才用的，
   * 本模块不改正文）。original 归一化为空 ⇒ false（没有可定位的锚点）。
   */
  function isVerbatimHit(docText, item) {
    var haystack = squeeze(docText)
    var needle = anchorOf(item)
    if (!needle) return false
    return haystack.indexOf(needle) >= 0
  }

  // ── F5：三态判定 ─────────────────────────────────────────────────────────

  /**
   * 判定单条建议相对当前正文处于哪一态（设计件 F5）：
   *   · adopted   采纳     —— original 已不在正文，且 suggestion 已在正文（含删除类：suggestion 为空）
   *   · partial   变相采纳 —— original 已不在，但 suggestion 也**没**逐字出现（用户用自己的方式改了）
   *   · untouched 未动     —— original 归一化后仍能在正文逐字命中（F7）
   *
   * 判定顺序：先看「锚点还在不在」。锚点仍在 ⇒ 未动（无论 suggestion 是否已出现，都说明这句原文
   * 没被这条建议处理掉）；锚点不在了，再看建议替换文本是否落地，区分采纳 / 变相采纳。
   *
   * 边界：
   *   · item 缺 original（无锚点）⇒ { state:'untouched', reason:'no-anchor' }，不当作采纳（fail-closed）；
   *   · 删除类（suggestion 归一化为空）：锚点消失即视为采纳（replacementHit 对空串特判为 true）；
   *   · original === suggestion（空操作建议）：锚点在 ⇒ untouched，不产生「采纳」假象。
   */
  function judgeSuggestion(docText, item) {
    if (!isObj(item) || !anchorOf(item)) {
      return { state: 'untouched', anchor: '', anchorHit: false, replacementHit: false, reason: 'no-anchor' }
    }
    var anchor = anchorOf(item)
    var replacement = replacementOf(item)
    var haystack = squeeze(docText)
    var anchorHit = haystack.indexOf(anchor) >= 0

    if (anchorHit) {
      return { state: 'untouched', anchor: anchor, anchorHit: true, replacementHit: false, reason: 'anchor-still-present' }
    }
    // 锚点已消失。删除类（replacement 为空）⇒ 锚点没了就是采纳；否则要求替换文本逐字落地。
    var replacementHit = replacement === '' ? true : haystack.indexOf(replacement) >= 0
    if (replacementHit) {
      return { state: 'adopted', anchor: anchor, anchorHit: false, replacementHit: true, reason: 'replacement-present' }
    }
    return { state: 'partial', anchor: anchor, anchorHit: false, replacementHit: false, reason: 'anchor-gone-different-edit' }
  }

  /** 批量判定（纯函数，逐条复制 item 再挂 state，不改入参）。 */
  function judgeAll(docText, items) {
    var list = Array.isArray(items) ? items : []
    return list.map(function (it) {
      var verdict = judgeSuggestion(docText, it)
      var out = Object.assign({}, isObj(it) ? it : {})
      out.auditState = verdict.state
      out.auditReason = verdict.reason
      out.auditAnchor = verdict.anchor
      return out
    })
  }

  // ── F6：锚点不重复 ───────────────────────────────────────────────────────

  /**
   * 同一锚点（original 归一化）只留**第一条**，后续重复项丢弃（设计件 F6）。
   * 无锚点（original 缺失/归一化为空）的条目原样保留并计入 noAnchor —— 它们没法判重，
   * 交给上层的 validate 报告去丢，本函数不静默吞数据。返回 { items, duplicates, noAnchor }。
   */
  function dedupeByAnchor(items) {
    var list = Array.isArray(items) ? items : []
    var seen = Object.create(null)
    var kept = []
    var duplicates = 0
    var noAnchor = 0
    for (var i = 0; i < list.length; i++) {
      var it = list[i]
      var anchor = anchorOf(it)
      if (!anchor) { kept.push(it); noAnchor++; continue }
      if (seen[anchor]) { duplicates++; continue }
      seen[anchor] = true
      kept.push(it)
    }
    return { items: kept, duplicates: duplicates, noAnchor: noAnchor }
  }

  // ── F8：连提三轮自动标撤（跨轮汇总，纯函数）──────────────────────────────

  /**
   * 把多轮建议记录按锚点归并，统计每个锚点的出现轮次与三态，给出是否自动标撤。
   *
   * 入参 rounds（**按时间从旧到新**，每轮一项）：
   *   { requestId?: string, at?: number, items: Array<建议item> }
   * 正文 docText 用于在**最新一轮**对每个锚点复判当前态（历史轮的正文不在本函数职责内，
   * 调用方若已在 item 上带 auditState，会被尊重；否则统一用当前正文判）。
   *
   * 输出 entries（按最后出现轮次倒序）：
   *   { anchor, rounds,                 —— 该锚点累计出现的轮数
   *     consecutiveUntouched,          —— 从最新轮往回数、连续 untouched 的轮数
   *     lastState,                     —— 最新一轮的三态
   *     withdrawn,                     —— consecutiveUntouched >= 3 ⇒ true（F8）
   *     lastItem }                     —— 最新一轮的原始条目（便于渲染 original/suggestion/reason）
   *
   * 🔴 「连续」语义：必须是**最近几轮连续**未动；中间只要有一轮采纳/变相采纳，计数清零。
   *    withdrawn 只做标记，不删除任何数据（设计件 §6：撤回不丢，保留可追溯）。
   */
  function summarizeRounds(rounds, docText) {
    var list = Array.isArray(rounds) ? rounds : []
    var byAnchor = Object.create(null)
    var order = []

    for (var r = 0; r < list.length; r++) {
      var round = list[r] || {}
      var items = Array.isArray(round.items) ? round.items : []
      // 同一轮内先按锚点去重（F6），避免一轮里重复条目把轮次灌爆。
      var deduped = dedupeByAnchor(items).items
      var touchedThisRound = Object.create(null)
      for (var i = 0; i < deduped.length; i++) {
        var it = deduped[i]
        var anchor = anchorOf(it)
        if (!anchor) continue
        touchedThisRound[anchor] = true
        if (!byAnchor[anchor]) {
          byAnchor[anchor] = {
            anchor: anchor,
            rounds: 0,
            stateSeq: [], // 每轮一态，按轮次顺序
            lastItem: null,
            lastRoundIndex: -1,
          }
          order.push(anchor)
        }
        var rec = byAnchor[anchor]
        // 优先尊重条目自带的 auditState；否则用当前正文复判（历史正文缺失下的统一口径）。
        var state = (isObj(it) && STATES.indexOf(it.auditState) >= 0)
          ? it.auditState
          : judgeSuggestion(docText, it).state
        rec.rounds += 1
        rec.stateSeq.push(state)
        rec.lastItem = it
        rec.lastRoundIndex = r
      }
    }

    var entries = order.map(function (anchor) {
      var rec = byAnchor[anchor]
      var seq = rec.stateSeq
      var consecutiveUntouched = 0
      for (var k = seq.length - 1; k >= 0; k--) {
        if (seq[k] === 'untouched') consecutiveUntouched++
        else break
      }
      var lastState = seq.length ? seq[seq.length - 1] : 'untouched'
      return {
        anchor: anchor,
        rounds: rec.rounds,
        consecutiveUntouched: consecutiveUntouched,
        lastState: lastState,
        withdrawn: consecutiveUntouched >= AUTO_WITHDRAW_ROUNDS,
        lastItem: rec.lastItem,
      }
    })

    // 最近出现的排前面
    entries.sort(function (a, b) {
      return byAnchor[b.anchor].lastRoundIndex - byAnchor[a.anchor].lastRoundIndex
    })
    return entries
  }

  return {
    STATES: STATES,
    STATE_LABELS: STATE_LABELS,
    AUTO_WITHDRAW_ROUNDS: AUTO_WITHDRAW_ROUNDS,
    squeeze: squeeze,
    anchorOf: anchorOf,
    replacementOf: replacementOf,
    isVerbatimHit: isVerbatimHit,
    judgeSuggestion: judgeSuggestion,
    judgeAll: judgeAll,
    dedupeByAnchor: dedupeByAnchor,
    summarizeRounds: summarizeRounds,
  }
})
