'use strict'
// relay 创作教练回程链路（2026-10-14，方案 C 闭环）
// 链路：send-net.js POST /taskkit/api/relay（带 requestId）→ 任务中心转派创作教练
//   → 服务端扫描创作教练会话产出 kind='coachSuggestions' 的 JSON 回写 relay-结果.json
//   → 本文件 GET /taskkit/api/relay-result?requestId=... 轮询 → 渲染建议列表 → 用户逐条点「应用」。
// 纯逻辑（校验/定位/替换/排序/汇总）全部复用 window.WCProofread（proofread.js），正文桥复用 __wcProofBridge。
// 🔴 硬约束：正文绝不被自动改写 —— 本文件里唯一会改正文的地方是「应用」按钮的点击回调（applyItem），
//    轮询与渲染全程只读。
// 可整段撤销：① 删本文件；② shell.html 去掉 .w-coach 面板与 coach-net.js 的 <script>；
//    ③ package.json build.files 去掉 coach-net.js；④ writing.js 去掉桥两方法/coachShowView/coachReset（Task 8）。
;(function () {
  'use strict'

  var Proof = window.WCProofread
  // F5–F8（对话职责细分 §7）：三态机检（audit）与跨轮台账（ledger）。两模块缺失时全部降级为
  // 「只不显示徽标/不记台账」，既有轮询与 apply/skip 链路不受影响（各引用点均做存在性判断）。
  var Audit = window.WCSuggestionAudit || null
  var Ledger = window.WCCoachLedger || null
  // 2026-11-14（长推理防误杀）：执行/空闲分账计时纯逻辑（coach-poll-core.js，须先于本文件加载）。
  // 缺失时 fail-soft 回落旧墙钟/纯 key 计时，保证脚本加载顺序出问题也不白屏。
  var PollCore = window.WCCoachPollCore || null
  // 2026-11-14（悬浮流式对话）：应用/忽略建议的共享动作（coach-actions.js），与对话卡片同源。
  // 缺失时保留本文件内联旧实现作为回落，行为不变。
  var Actions = window.WCCoachActions || null

  var RESULT_PATH = '/taskkit/api/relay-result'
  var POLL_MS = 2000
  var POLL_MS_SLOW = 5000
  var POLL_FAST_TIMES = 20
  var POLL_MAX_MS = 15 * 60 * 1000
  var POLL_IDLE_MS = 180 * 1000
  var SEV_LABEL = { must: '必改', should: '建议', nice: '可选' }

  var els = {}
  var st = { requestId: '', items: [], busy: false, run: null, startCtx: null }

  // ── F5–F8 跨轮台账（本地辅助态，仅 localStorage；零 IPC、不随工作区走）──────────────
  // 内存里始终保持一份 normalize 后的合法台账；load/save 只碰 localStorage，任何异常都 fail-soft
  // 回退到空台账，绝不阻断建议轮询与应用链路。
  var ledger = Ledger ? Ledger.emptyLedger() : { version: 1, docs: Object.create(null) }

  function loadLedger() {
    if (!Ledger) return
    try {
      var raw = window.localStorage.getItem(Ledger.LEDGER_KEY)
      ledger = raw ? Ledger.normalizeLedger(JSON.parse(raw)) : Ledger.emptyLedger()
    } catch (e) {
      // 反序列化失败 / 存储不可用 ⇒ 从空台账重新累积，旧数据不强行抢救
      ledger = Ledger.emptyLedger()
    }
  }

  function saveLedger() {
    if (!Ledger) return
    try {
      window.localStorage.setItem(Ledger.LEDGER_KEY, JSON.stringify(ledger))
    } catch (e) {
      // 配额超限 / 隐私模式等：台账写不进只影响「跨轮标撤」，不影响本轮建议，静默降级
      say('创作教练台账本地保存失败（不影响本次建议）：' + msgText(e), true)
    }
  }

  function bridge() { return window.__wcProofBridge || null }
  function say(text, isError) {
    var b = bridge()
    if (b && b.notice) b.notice(text, !!isError)
    else if (isError) console.error('[wc-coach] ' + text)
  }
  function msgText(e) { return (e && e.message) ? e.message : String(e) }
  function isAbort(e) {
    return !!(e && (e.name === 'AbortError' || e.code === 20 || /aborted|abort/i.test(msgText(e))))
  }
  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { resolve() }, ms)
      if (signal) signal.addEventListener('abort', function () {
        clearTimeout(timer)
        reject(new DOMException('aborted', 'AbortError'))
      })
    })
  }

  function cancelRun() {
    if (st.run) { try { st.run.abort() } catch (_) {} }
    st.run = null
  }

  function phaseText(status) {
    if (status === 'queued') return '已送达任务中心，排队中'
    if (status === 'dispatched') return '已转派创作教练，等待处理'
    if (status === 'running') return '创作教练处理中'
    if (status === 'done') return '已收到建议清单'
    if (status === 'timeout') return '等待超时：创作教练未在时限内产出'
    return '等待中'
  }

  function readResult(res) {
    return res.text().then(function (t) {
      var json = null
      if (t) { try { json = JSON.parse(t) } catch (_) { json = null } }
      return { status: res.status, ok: res.ok, text: t, json: json }
    })
  }

  async function pollResult(requestId, signal) {
    var t0 = Date.now()
    // 2026-11-14（长推理防误杀）：废弃单一 lastProgressAt 墙钟，改两条计时账——
    //   idleMs   连续「对话空闲」（turn 闭合且进展 key 不变）毫秒数，空闲满 3 分钟判超时；
    //   activeMs 「非执行中」累计毫秒数，取代旧的墙钟 15 分钟硬上限（执行中不消耗它）。
    // PollCore 缺失或服务端未下发 turnOpen 时，逐字回落改造前的纯 key / 墙钟语义。
    var idleMs = 0
    var activeMs = 0
    var lastKey = ''
    var lastStatus = ''
    var turnOpen = null
    var fetchFails = 0
    var lastFetchErr = ''
    for (var n = 1; ; n++) {
      var intervalMs = n <= POLL_FAST_TIMES ? POLL_MS : POLL_MS_SLOW
      await sleep(intervalMs, signal)
      var waited = Date.now() - t0
      var tail = fetchFails > 0 ? '（读取失败 ' + fetchFails + '/5：' + lastFetchErr + '）' : ''
      // 两态文案：执行中明确「不计时」，让用户放心等；闭合态显示空闲累计与 3 分钟阈值。
      var stateText = turnOpen === true
        ? ' · agent 工作中，不计时'
        : ' · 空闲 ' + Math.round(idleMs / 1000) + 's（空闲满 3 分钟判超时）'
      setStatus((lastStatus ? phaseText(lastStatus) : '已发送，等待任务中心接收') +
        '（已等 ' + Math.round(waited / 1000) + 's' + stateText + tail + '）')

      var r
      try {
        r = await fetch(RESULT_PATH + '?requestId=' + encodeURIComponent(requestId), { signal: signal })
          .then(readResult)
      } catch (e) {
        if (isAbort(e)) throw e
        fetchFails++
        lastFetchErr = msgText(e)
        if (fetchFails >= 5) throw new Error('连续 5 次读取创作教练结果均失败：' + lastFetchErr)
        continue
      }

      var key = ''
      // 404（台账尚未落条目）拿不到 turnOpen ⇒ null，PollCore 自动回落旧纯 key 规则
      var nextTurnOpen = null
      if (r.status === 404) {
        fetchFails = 0
        key = '404'
      } else if (!r.ok) {
        fetchFails++
        lastFetchErr = 'HTTP ' + r.status
        if (fetchFails >= 5) throw new Error('连续 5 次读取创作教练结果均失败：' + lastFetchErr)
        continue
      } else {
        var item = r.json && r.json.item
        if (!item) {
          fetchFails++
          lastFetchErr = '响应缺少 item'
          if (fetchFails >= 5) throw new Error('连续 5 次读取创作教练结果均失败：' + lastFetchErr)
          continue
        }
        fetchFails = 0
        lastStatus = item.status
        key = item.status + '|' + (item.updatedAt || 0) + '|' + (item.lastSeq || 0) + '|' + (item.suggestions ? 1 : 0)
        // 只认真布尔：老服务端/老台账无此字段时保持 null（回落旧行为），不把缺失误判成闭合
        nextTurnOpen = item.turnOpen === true ? true : (item.turnOpen === false ? false : null)
        if (item.status === 'done') return item
        if (item.status === 'timeout') throw new Error('等待超时（创作教练未在 15 分钟内产出建议清单）')
      }

      if (PollCore) {
        // 执行/空闲分账：turnOpen=true 时两条账都不增长（空闲清零、active 冻结）
        idleMs = PollCore.nextIdleMs({ prevKey: lastKey, key: key, turnOpen: nextTurnOpen, idleMs: idleMs, intervalMs: intervalMs })
        activeMs = PollCore.nextActiveMs({ turnOpen: nextTurnOpen, activeMs: activeMs, intervalMs: intervalMs })
        if (PollCore.isIdleTimeout(idleMs, POLL_IDLE_MS)) {
          throw new Error('等待空闲超时（对话已空闲 3 分钟没有新进展），可进创作教练对话确认或稍后重新发送')
        }
        if (PollCore.isActiveTimeout(activeMs, POLL_MAX_MS)) {
          throw new Error('等待超时（非执行中累计已等 15 分钟）：创作教练结果未就绪')
        }
      } else {
        // 兜底：纯逻辑模块没加载时保持改造前语义（key 不变 3 分钟 / 墙钟 15 分钟）
        var progressed = key !== lastKey
        if (progressed) idleMs = 0
        else idleMs += intervalMs
        if (idleMs > POLL_IDLE_MS) {
          throw new Error('等待空闲超时（3 分钟没有新进展），可稍后重新发送')
        }
        if (waited > POLL_MAX_MS) {
          throw new Error('等待超时（已等 15 分钟）：创作教练结果未就绪')
        }
      }
      lastKey = key
      turnOpen = nextTurnOpen
    }
  }

  async function start(opts) {
    if (st.busy) return
    var b = bridge()
    if (!Proof) { fail('校对纯逻辑模块没加载（proofread.js 版本不匹配？）'); return }
    if (!b) { fail('写作客户端桥没找到（shell 版本不匹配？）'); return }
    var requestId = opts && typeof opts.requestId === 'string' ? opts.requestId.trim() : ''
    if (!requestId) { fail('缺少 requestId，无法等待创作教练结果'); return }
    var ctx = b.context()
    var ctl = new AbortController()
    st.requestId = requestId
    st.items = []
    st.busy = true
    st.run = ctl
    st.startCtx = ctx
    paint()
    setStatus('已发送，等待任务中心转派…')
    try {
      var item = await pollResult(st.requestId, ctl.signal)
      var nowCtx = b.context()
      if (!nowCtx || (ctx && nowCtx.relPath !== ctx.relPath)) {
        setStatus('创作教练建议已返回，但期间已切换到别的文档 ⇒ 结果未应用')
        say('创作教练建议已返回，但期间已切换到别的文档 ⇒ 结果未应用（回到原文档需重新发送）')
        return
      }
      var rep = Proof.validateReport(item.suggestions)
      if (!rep.ok) throw new Error('创作教练返回的建议清单无法识别：' + (rep.errors[0] || '格式不符'))
      st.items = Proof.sortItems(rep.items)
      // F5–F8：按当前文档把本轮建议记进跨轮台账（纯函数返回新台账），再落 localStorage。
      // 走到这里已确认 nowCtx.relPath 未切换；正文只读，不触发任何改写。
      if (Ledger && nowCtx && nowCtx.relPath) {
        ledger = Ledger.recordRound(ledger, nowCtx.relPath, st.items, b.text() || '', Date.now())
        saveLedger()
      }
      paint()
      setStatus(statusSummary())
      // 悬浮流式对话：服务端不单独推 suggestions 帧，结构化建议由轮询拿到后在此通知对话模块，
      // 由它在对话流里渲染成 apply/skip 卡片（钩子缺失 = 对话模块未加载，台账行为完全不变）。
      if (st.items.length && typeof window.__wcCoachChatSuggestions === 'function') {
        try { window.__wcCoachChatSuggestions(st.requestId, st.items) } catch (e) { /* 不影响台账主路径 */ }
      }
      if (!st.items.length) say('创作教练本次没有给出修改建议')
    } catch (e) {
      if (isAbort(e)) setStatus('已取消等待')
      else { setStatus('等待失败：' + msgText(e)); say(msgText(e), true) }
    } finally {
      st.busy = false
      st.run = null
      setBusy(false)
    }
  }

  async function applyItem(id) {
    var it = st.items.find(function (x) { return x.id === id })
    if (!it) return
    var b = bridge()
    if (!b) { say('写作客户端桥没找到（shell 版本不匹配？）', true); return }
    // 2026-11-14：优先走共享动作（与悬浮对话卡片同源）；模块缺失时回落内联旧实现，行为不变。
    // 注意台账语义与卡片不同：应用/无变化后都把条目从清单剔除（dropItem），故共享动作只负责
    // 改正文/重判/保存，剔除仍由本文件在调用后按原顺序执行。
    if (Actions) {
      var ar = await Actions.applySuggestion({ Proof: Proof, bridge: b, item: it, siblings: st.items })
      if (!ar.ok) { if (ar.code === 'APPLY_FAILED') paint(); say(ar.error, true); return }
      dropItem(id)
      paint()
      setStatus(statusSummary())
      if (ar.changed) say('已应用 1 条修改（其余内容未动）')
      return
    }
    if (b.editable && !b.editable()) { say('没有打开文档，无法应用', true); return }
    var r = Proof.applySuggestion(b.text() || '', it)
    if (!r.ok) {
      it.failed = r.error
      paint()
      say('没找到这条原文，未改动（' + r.error + '）', true)
      return
    }
    if (!r.changed) { dropItem(id); paint(); return }
    b.setText(r.text)
    dropItem(id)
    for (var k = 0; k < st.items.length; k++) {
      var lr = Proof.locateItem(b.text() || '', st.items[k])
      if (!lr.ok) st.items[k].failed = lr.error
    }
    paint()
    setStatus(statusSummary())
    var f = b.flush ? await b.flush() : null
    if (f && f.ok === false) { say('已改这一处，但保存失败：' + ((f && f.error) || '未知错误'), true); return }
    say('已应用 1 条修改（其余内容未动）')
  }

  function dropItem(id) {
    // 2026-11-14：忽略动作走共享纯函数（与对话卡片同源）；模块缺失回落内联 filter。
    st.items = Actions ? Actions.skipItem(st.items, id)
      : st.items.filter(function (x) { return x.id !== id })
  }

  function renderList() {
    if (!els.list) return
    els.list.textContent = ''
    var b = bridge()
    st.items.forEach(function (it) {
      ;(function (it) {
        var row = document.createElement('div')
        row.className = 'w-proof-item' + (it.failed ? ' is-failed' : '') + ' is-collapsed'
        row.setAttribute('data-id', it.id)

        var head = document.createElement('div')
        head.className = 'w-proof-item-head'
        var sev = document.createElement('span')
        var sv = Proof.normSeverity(it.severity)
        sev.className = 'w-proof-sev is-' + sv
        sev.textContent = SEV_LABEL[sv] || '建议'
        head.appendChild(sev)
        // F5–F8：相对当前正文复判三态（采纳/变相采纳/未动），并查台账是否已连 3 轮未动而标撤。
        // 全程只读：Audit/Ledger 缺失或无锚点时不渲染徽标，绝不影响下面的应用/忽略按钮。
        if (Audit && b) {
          var verdict = Audit.judgeSuggestion(b.text() || '', it)
          if (verdict.anchor) {
            var stateBadge = document.createElement('span')
            stateBadge.className = 'w-proof-state is-' + verdict.state
            stateBadge.textContent = Audit.STATE_LABELS[verdict.state] || verdict.state
            head.appendChild(stateBadge)
            if (Ledger && st.startCtx && st.startCtx.relPath) {
              var docRec = ledger.docs[st.startCtx.relPath]
              var anchorRec = docRec && docRec.anchors[verdict.anchor]
              if (anchorRec && Ledger.isWithdrawn(anchorRec.stateSeq)) {
                var withdrawn = document.createElement('span')
                withdrawn.className = 'w-proof-state is-withdrawn'
                withdrawn.textContent = '已撤回'
                withdrawn.title = '同一条建议连续 ' + Audit.AUTO_WITHDRAW_ROUNDS + ' 轮未动，自动不再打扰（记录保留，仍可手动应用）'
                head.appendChild(withdrawn)
              }
            }
          }
        }
        var idx = document.createElement('span')
        idx.className = 'w-proof-card-idx'
        idx.textContent = (st.items.indexOf(it) + 1) + '/' + st.items.length
        head.appendChild(idx)
        var caret = document.createElement('span')
        caret.className = 'w-proof-card-caret'
        caret.textContent = '▶'
        head.appendChild(caret)
        row.appendChild(head)

        var body = document.createElement('div')
        body.className = 'w-proof-diff'
        var orig = document.createElement('div')
        orig.className = 'w-proof-orig'
        orig.textContent = it.original
        var arrow = document.createElement('span')
        arrow.className = 'w-proof-arrow'
        arrow.textContent = ' → '
        var sug = document.createElement('div')
        sug.className = 'w-proof-sug'
        sug.textContent = it.suggestion === '' ? '（删除）' : it.suggestion
        body.appendChild(orig)
        body.appendChild(arrow)
        body.appendChild(sug)
        row.appendChild(body)

        if (it.reason) {
          var reason = document.createElement('div')
          reason.className = 'w-proof-reason'
          reason.textContent = it.reason
          row.appendChild(reason)
        }
        if (it.failed) {
          var failLine = document.createElement('div')
          failLine.className = 'w-proof-fail'
          failLine.textContent = '⚠ ' + it.failed
          row.appendChild(failLine)
        }

        var acts = document.createElement('div')
        acts.className = 'w-proof-acts'
        var go = document.createElement('button')
        go.className = 'w-mini'
        go.setAttribute('data-act', 'apply')
        go.textContent = '应用'
        go.title = '只改这一处；正文其余内容不动'
        var skip = document.createElement('button')
        skip.className = 'w-mini'
        skip.setAttribute('data-act', 'skip')
        skip.textContent = '忽略'
        skip.title = '从列表里去掉这条（不改正文）'
        acts.appendChild(go)
        acts.appendChild(skip)
        row.appendChild(acts)

        row.addEventListener('click', function (e) {
          var act = e.target && e.target.getAttribute && e.target.getAttribute('data-act')
          if (act === 'apply') { e.stopPropagation(); applyItem(it.id); return }
          if (act === 'skip') { e.stopPropagation(); dropItem(it.id); paint(); return }
          row.classList.toggle('is-collapsed')
        })
        els.list.appendChild(row)
      })(it)
    })
  }

  function statusSummary() {
    var sum = Proof.summarize(st.items)
    return sum.total + ' 条（必改 ' + sum.must + ' · 建议 ' + sum.should + ' · 可选 ' + sum.nice + '）'
  }
  function setStatus(t) { if (els.status) els.status.textContent = t || '' }
  function setBusy(v) {
    st.busy = !!v
    if (els.cancel) els.cancel.hidden = !st.busy
  }
  function paint() {
    var sum = Proof.summarize(st.items)
    if (els.count) els.count.textContent = st.items.length ? (sum.total + ' 条（必改 ' + sum.must + ' · 建议 ' + sum.should + ' · 可选 ' + sum.nice + '）') : ''
    renderList()
    setBusy(st.busy)
  }

  function reset() {
    cancelRun()
    st.requestId = ''
    st.items = []
    st.startCtx = null
    if (els.list) els.list.textContent = ''
    if (els.count) els.count.textContent = ''
    setStatus('发送「今日成果」后，创作教练的修改建议会出现在这里（只给建议，不改正文）')
    setBusy(false)
  }

  function collectEls() {
    els.cancel = document.getElementById('w-coach-cancel')
    els.status = document.getElementById('w-coach-status')
    els.count = document.getElementById('w-coach-count')
    els.list = document.getElementById('w-coach-list')
  }
  function fail(msg) {
    var el = document.getElementById('w-coach-status')
    if (el) el.textContent = msg
    var b = bridge()
    if (b && b.notice) b.notice(msg, true)
    else console.error('[wc-coach] ' + msg)
  }

  function init() {
    if (!Proof) { fail('校对纯逻辑模块没加载（proofread.js 版本不匹配？）'); return }
    collectEls()
    if (!els.cancel || !els.list) { fail('右栏创作教练面板没找到（shell.html 版本不匹配？）'); return }
    els.cancel.addEventListener('click', function () { cancelRun() })
    loadLedger() // F5–F8：载入本地跨轮台账（失败已在 loadLedger 内 fail-soft 回空）
    reset()
  }

  window.__wcCoachStart = start
  window.__wcCoachReset = reset

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
