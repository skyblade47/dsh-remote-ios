/* ipad.js —— iOS 壳侧附加脚本（ShellHTMLInjector 在服务 shell.html 时把它插在
 * sync-net.js 之后、内联 tab 脚本之前）
 * 本地优先壳的 iPad 适配，做五件事：
 *   0. 默认落在[写作]页（本地程序与工作区）；内网不可用时让 [DSH] iframe 不发无效请求，
 *      信号恢复后恢复同源 /app#/（对话=localhost 反代同源）；
 *   1. visualViewport resize 时让光标行保持可见（shell.html 的 viewport meta 不含
 *      interactive-widget，此为软键盘顶起视口时的兜底）；
 *   2. 点编辑区/输入框之外的空白主动 blur 收键盘，并暴露 window.__wciPadDismissKeyboard；
 *   3. 沙盒多工作区：覆盖 pickRoot/pickDir —— iOS 无系统选目录能力，改为枚举
 *      Documents/workspace 容器内的子工作区（listRoots/switchRoot/createRoot），
 *      用壳层自带浮层完成「选择 / 新建」，writing.js 与 PC 契约一行不改。
 *   4. 云端会话：本 host 会话探针 + 登录提示条/浮层（cookie 按 host 隔离，Funnel 域没有
 *      dsh_session 时网关对 clientZoneList 回 302 登录页，写作端静默不显示云端作品），
 *      并在 WCSyncNet.listDrafts 外包一层闸门，登录成功后挂起的清单请求自然兑现、云端卡出现。
 *   5. 壳侧发件箱补推（outbox drain）：离线/弱网期间 writeDoc 落盘成功即被原生 OutboxStore
 *      入队，但经核实 writing.js 的 online 钩子只做 refreshToday/drainWritingQueue 与
 *      archive/restore/purge 的 syncDrainPendingOps，并不补推正文，且 iOS 无 syncPendingOps 桥，
 *      队列长期只进不出。这里移植安卓 drainOutbox（裁剪掉角标/作品墙/missingSheet/nativeOnline），
 *      在回网/重启/重新登录/页面重新可见/持续弱网有界退避重试时把正文可靠补推，详见
 *      plan 2026-10-24-ipad-outbox-drain。零原生、零共享核心改动。
 * 明确不做：分栏 pointer 交互（核心已实现，CSS touch-action 即够）、横幅/主题/手机形态、
 *           左右栏收起（栏位一字不动）。
 */
(function () {
  'use strict'
  if (window.__wciPadShell) return
  window.__wciPadShell = true

  // Phase 5 起壳 origin 恒为 http://127.0.0.1:<动态端口>，hostname 已不能区分内网
  // 可用与否。改读原生 document-start 注入的 __DSH_TAILNET__ 信号（BridgeJS，每次
  // 装壳按当前反代 base 重新注入）：state==='running' 且 reachable===true 才算可用。
  // 信号缺失（S1 探针页/异常宿主/脚本未注入）一律按不可用处理。
  function gatewayConfigured() {
    var sig = globalThis.__DSH_TAILNET__
    return !!sig && sig.state === 'running' && sig.reachable === true
  }

  // shell.html 的 [DSH] iframe 默认写死 src="/app#/"。信号缺失/不可达（异常宿主，
  // 或桥已断但旧壳尚未被状态机重载）时把 src 撤成 about:blank，避免对失效反代发请求；
  // 正常装壳流程下恒为 running，src 保持 /app#/ 不动。
  function neutralizeDshFrameWhenOffline() {
    var frame = document.getElementById('dsh-frame')
    if (!frame) return
    if (gatewayConfigured()) {
      if (frame.getAttribute('src') !== '/app#/') frame.setAttribute('src', '/app#/')
    } else if (frame.getAttribute('src') !== 'about:blank') {
      frame.setAttribute('src', 'about:blank')
    }
  }

  // 默认进[写作]页。ShellHTMLInjector 把本脚本插在内联 tab 脚本**之前**，此时 __wcTabs 尚未定义；
  // 轮询到它出现即切（只切一次，之后显隐交还给 shell.html / writing.js 的既有逻辑）。
  function showWritingByDefault() {
    var tries = 0
    var timer = setInterval(function () {
      tries += 1
      if (window.__wcTabs && typeof window.__wcTabs.show === 'function') {
        window.__wcTabs.show('writing')
        clearInterval(timer)
      } else if (tries > 50) { // ~5s 兜底，避免异常时永久轮询
        clearInterval(timer)
      }
    }, 100)
  }

  function activeEditable() {
    var el = document.activeElement
    if (!el) return null
    var tag = el.tagName
    if (tag === 'TEXTAREA' || tag === 'SELECT') return el
    if (tag === 'INPUT') {
      var t = (el.getAttribute('type') || 'text').toLowerCase()
      if (t !== 'button' && t !== 'submit' && t !== 'reset' &&
          t !== 'checkbox' && t !== 'radio' && t !== 'range' && t !== 'color') {
        return el
      }
      return null
    }
    if (el.isContentEditable) return el
    return null
  }

  function dismissKeyboard() {
    var el = activeEditable()
    if (el && typeof el.blur === 'function') el.blur()
  }
  window.__wciPadDismissKeyboard = dismissKeyboard

  function keepCaretVisible() {
    var el = activeEditable()
    if (!el || typeof el.scrollIntoView === 'undefined') return
    // block:'nearest' 只在被键盘遮挡时最小滚动，不把页面顶飞
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  var vv = window.visualViewport
  if (vv) {
    var pending = false
    vv.addEventListener('resize', function () {
      if (pending) return
      pending = true
      // 一帧内合并：键盘动画过程中连续 resize 只滚一次
      requestAnimationFrame(function () {
        pending = false
        keepCaretVisible()
      })
    })
    vv.addEventListener('scroll', function () {
      if (pending) return
      pending = true
      requestAnimationFrame(function () {
        pending = false
        keepCaretVisible()
      })
    })
  }

  // 点空白收键盘：命中的不是可编辑元素本身，也不在其内部，且不是分割条拖拽，
  // 也不是任何按钮/链接/开关（那些点按有自己的语义，不该顺带收键盘）
  document.addEventListener('pointerdown', function (e) {
    if (activeEditable() === null) return
    var t = e.target
    if (!(t instanceof Element)) return
    if (t.closest('input, textarea, select, [contenteditable="true"], button, a, label, .w-split-handle')) return
    dismissKeyboard()
  }, true)

  // ───────────────────────── 3. 沙盒多工作区 ─────────────────────────
  //
  // PC 上 pickRoot/pickDir 弹的是系统目录选择器；iOS 沙盒里应用只能读写自己的容器，
  // 不存在「任选宿主目录」。原生侧因此对这两个方法回 NotSupported，改由这里在 JS 层
  // 覆盖（BridgeJS 的 wcStorage 是 Proxy，对同名属性赋函数即覆盖，见 testShellCanOverride…）：
  //   · pickRoot()：列出容器内已有子工作区，点选 ⇒ switchRoot；浮层里也能直接新建 ⇒ createRoot。
  //   · pickDir() ：「新建到指定位置」在 iPad 上唯一合法的父目录就是容器本身，
  //                 直接回容器路径（由 listRoots().container 取得），不再让用户选宿主路径。
  // 返回形状严格对齐 writing.js 的消费：
  //   pickRoot ⇒ {ok:true,root} | {ok:false,canceled:true} | {ok:false,error}
  //   pickDir  ⇒ {ok:true,dir}    | {ok:false,canceled:true} | {ok:false,error}

  var api = window.wcStorage

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  // 自建浮层（不依赖 writing.css 的模态类，壳层自治；样式见 ipad.css 的 .wci-*）。
  // 返回 {overlay, box, body, close}，body 由调用方填充，close 负责移除并还原滚动。
  // onClose 在用户点「取消」或点遮罩时触发一次（程序化 close 不触发），供调用方 resolve(canceled)。
  function openOverlay(titleText, onClose) {
    var overlay = el('div', 'wci-overlay')
    var box = el('div', 'wci-box')
    var head = el('div', 'wci-head')
    head.appendChild(el('span', 'wci-title', titleText))
    var closeBtn = el('button', 'wci-x', '取消')
    head.appendChild(closeBtn)
    var body = el('div', 'wci-body')
    box.appendChild(head)
    box.appendChild(body)
    overlay.appendChild(box)

    var prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    var removed = false
    function dismiss() {
      if (removed) return
      removed = true
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay)
      document.body.style.overflow = prevOverflow
    }
    function close() {
      dismiss()
      if (typeof onClose === 'function') onClose()
    }
    closeBtn.addEventListener('click', close)
    overlay.addEventListener('pointerdown', function (e) {
      if (e.target === overlay) close()
    })
    document.body.appendChild(overlay)
    return { overlay: overlay, box: box, body: body, close: dismiss }
  }

  // 「新建工作区」小块：输入名 + 按钮，promise 成功回 root 路径，取消/关闭不 resolve。
  function mountCreateBlock(body, onCreated, defaultName) {
    var row = el('div', 'wci-create')
    var input = el('input')
    input.type = 'text'
    input.setAttribute('aria-label', '新工作区名')
    input.placeholder = '新工作区名'
    input.value = defaultName || ''
    var btn = el('button', 'wci-primary', '新建并进入')
    row.appendChild(input)
    row.appendChild(btn)
    body.appendChild(row)

    function submit() {
      var name = input.value.trim()
      if (!name) { input.focus(); return }
      btn.disabled = true
      // parentDir 传 null：iPad 一律落在容器内；createRoot 成功后原生已把它切为当前根。
      Promise.resolve(api.createRoot(name, null)).then(function (res) {
        if (res && res.ok) { onCreated(res.root); return }
        btn.disabled = false
        showError(res && res.error)
      }).catch(function (e) {
        btn.disabled = false
        showError(e && e.message ? e.message : String(e))
      })
    }
    btn.addEventListener('click', submit)
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); submit() }
    })
    setTimeout(function () { input.focus() }, 0)
    return input
  }

  function showError(message) {
    var existing = document.querySelector('.wci-box .wci-err')
    var node = existing || el('div', 'wci-err')
    node.textContent = message || '未知错误'
    if (!existing) {
      var box = document.querySelector('.wci-box')
      if (box) box.appendChild(node)
    }
  }

  // pickRoot 的浮层内容：已有工作区列表（点选切换）+ 底部新建块。
  function openRootPicker() {
    return new Promise(function (resolve) {
      var settled = false
      function done(val) {
        if (settled) return
        settled = true
        ui.close()
        resolve(val)
      }
      // 用户点「取消」/遮罩 ⇒ 对齐 PC 的 canceled，writing.js 静默收束。
      var ui = openOverlay('选择沙盒内工作区', function () {
        done({ ok: false, canceled: true })
      })
      ui.body.appendChild(el('p', 'wci-sub',
        '工作区都在本应用沙盒的 workspace 容器内；点一个进入，或在下面新建。'))

      Promise.resolve(api.listRoots()).then(function (res) {
        if (!res || !res.ok) { done({ ok: false, error: (res && res.error) || '读取工作区列表失败' }); return }
        var roots = Array.isArray(res.roots) ? res.roots : []
        if (roots.length) {
          var list = el('div', 'wci-list')
          roots.forEach(function (r) {
            var item = el('button', 'wci-item')
            item.appendChild(el('span', 'wci-item-name', r.name))
            if (r.current) item.appendChild(el('span', 'wci-badge', '当前'))
            item.addEventListener('click', function () {
              if (r.current) { done({ ok: true, root: r.root }); return }
              item.disabled = true
              Promise.resolve(api.switchRoot(r.name)).then(function (sr) {
                if (sr && sr.ok) { done({ ok: true, root: sr.root }); return }
                item.disabled = false
                showError(sr && sr.error)
              }).catch(function (e) {
                item.disabled = false
                showError(e && e.message ? e.message : String(e))
              })
            })
            list.appendChild(item)
          })
          ui.body.appendChild(list)
        } else {
          ui.body.appendChild(el('p', 'wci-empty', '容器内还没有工作区，请在下面新建第一个。'))
        }

        ui.body.appendChild(el('div', 'wci-sep'))
        mountCreateBlock(ui.body, function (root) { done({ ok: true, root: root }) },
          defaultRootName())
      }).catch(function (e) {
        done({ ok: false, error: e && e.message ? e.message : String(e) })
      })
    })
  }

  // 默认名与 writing.js 空态输入框保持一致（它在 getState 后回填 w-new-root-name）。
  function defaultRootName() {
    var n = document.getElementById('w-new-root-name')
    var v = n && n.value ? n.value.trim() : ''
    return v || '我的小说'
  }

  function installSandboxWorkspace() {
    if (!api || typeof api !== 'object') return false
    api.pickRoot = function () { return openRootPicker() }
    // 「新建到指定位置…」：iPad 唯一合法父目录是容器，直接回它，跳过目录选择。
    api.pickDir = function () {
      return Promise.resolve(api.listRoots()).then(function (res) {
        if (res && res.ok && res.container) return { ok: true, dir: res.container, canceled: false }
        return { ok: false, error: (res && res.error) || '无法取得沙盒容器路径' }
      })
    }
    return true
  }

  // 文案适配：放出的入口原指「系统目录」，沙盒语境下统一说「工作区」（只改文本，不改结构）。
  function relabelWorkspaceEntries() {
    var pick = document.getElementById('w-pick-root')
    if (pick) pick.textContent = '选择已有工作区…'
  }

  // ───────────────────── 4. 「重启客户端」假死修复 ─────────────────────
  //
  // iOS 应用不能自行退出重开：原生 relaunch 只回 ok（BridgeDispatcher 的 okMap 分支），
  // 不会真的重启。writing.js 的流程是 confirm → 按钮置灰改字「正在重启…」→ api.relaunch()
  // —— 它等的是「进程退出」这个永不到来的结果，按钮就此卡死（用户只能杀进程）。
  // 壳层对策：在 document 捕获阶段拦截该键点击 —— 捕获沿 DOM 树下行，先于目标上
  // writing.js 已注册的监听触发，stopPropagation 让它根本到不了目标 —— 改为弹浮层
  // 请用户手动关开 App；按钮全程不被置灰，confirm 也不会出现。
  function showRelaunchHint() {
    var ui = openOverlay('重启客户端', null)
    ui.body.appendChild(el('p', 'wci-sub',
      'iPad 上应用不能自行重启。刚保存的设置已经落盘：请手动关闭本 App' +
      '（上滑进多任务界面后把它划掉），再重新打开即生效。'))
    var ok = el('button', 'wci-primary', '知道了')
    ok.style.width = '100%'
    ok.addEventListener('click', ui.close)
    ui.body.appendChild(ok)
  }
  document.addEventListener('click', function (e) {
    var t = e.target
    if (!(t instanceof Element)) return
    if (!t.closest('#s-restart')) return
    e.preventDefault()
    e.stopPropagation()
    showRelaunchHint()
  }, true)

  // ───────────────────── 4b. 云端会话探针 / 登录（云端作品显示修复） ─────────────────────
  //
  // cookie 按 host 隔离（spec §6.26）：登录若发生在 tailnet/直连 host，cookie 不会带给
  // Funnel 域 dsh-cloud.…；网关 auth-middleware 对不以 /api/ 开头的 clientZoneList 在无
  // cookie 时回 302→/auth/login（不是 401 JSON），sync-net 的 fetch 默认 follow 拿到登录页
  // HTML，JSON.parse 失败 ⇒ {ok:false} ⇒ indexList known:false ⇒ 云端作品卡不渲染，且无
  // 任何提示。安卓早有探针+本 host 登录，iPad 此处补齐（蓝本：android-shell.js）。
  // 做法：① redirect:'manual' 探针，opaqueredirect/302/401/403 判本 host 无会话；
  //      ② 无会话显非模态提示条（可点出登录浮层，POST /api/auth/login 让 Set-Cookie 种在本 origin）；
  //      ③ 包一层 WCSyncNet.listDrafts 闸门：探针判定无会话期间，挂起 writing.js 的清单请求，
  //         登录成功后放行 —— 挂起的那次调用拿到 200，writing.js 据此重画侧栏，云端卡出现。
  //      探针失败（离线/超时）一律 fail-open 放行原调用，绝不挡本地写作。
  var hostSessionState = null // null=未判定；true=本 host 有会话；false=无会话
  var sessionWaiters = []
  var probeInFlight = false
  var PROBE_TIMEOUT_MS = 9000

  function listPath() {
    return (window.WCSyncNet && window.WCSyncNet.LIST_PATH) || '/writing-studio/api/clientZoneList'
  }

  // fail-open：放行所有挂起者（传 false 表示「未确认会话」，由调用方自行决定是否直接打网络）。
  function releaseSessionWaiters() {
    var ws = sessionWaiters
    sessionWaiters = []
    ws.forEach(function (w) { w() })
  }

  function probeHostSession() {
    if (!gatewayConfigured()) return Promise.resolve(hostSessionState)
    probeInFlight = true
    var ctl = new AbortController()
    var timer = setTimeout(function () { ctl.abort() }, PROBE_TIMEOUT_MS)
    return fetch(listPath(), {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      signal: ctl.signal,
    }).then(function (res) {
      clearTimeout(timer)
      probeInFlight = false
      if (res.type === 'opaqueredirect' || res.status === 0 || res.status === 302 ||
          res.status === 401 || res.status === 403) {
        hostSessionState = false
      } else if (res.ok) {
        hostSessionState = true
      } // 其余状态（5xx 等）保持 null，按未知处理，不误报「需要登录」
      renderAuthBar()
      if (hostSessionState === true) releaseSessionWaiters()
      return hostSessionState
    }).catch(function () {
      clearTimeout(timer)
      probeInFlight = false
      // 离线/超时/中止：不臆断无会话，fail-open（离线时网关配置下浏览器本身也连不上）
      releaseSessionWaiters()
      renderAuthBar()
      return hostSessionState
    })
  }

  // 清单闸门：① 已**确认无会话** ⇒ 挂起至登录成功；② 会话未决（启动探针在途）⇒ 暂挂，
  // 探针一回 200 立即放行（不多绕一圈），回 302 则继续等登录；③ 探针失败/离线 ⇒ fail-open。
  // 返回 true = 已接管（此次调用延后）；false = 照常走原实现。
  function gateListDrafts(resume) {
    if (hostSessionState === false || (hostSessionState === null && probeInFlight)) {
      sessionWaiters.push(resume)
      return true
    }
    return false
  }

  function installListDraftsGate() {
    var net = window.WCSyncNet
    if (!net || typeof net.listDrafts !== 'function' || net.__wciListGate) return false
    var orig = net.listDrafts.bind(net)
    net.listDrafts = function () {
      var args = arguments
      var self = this
      return new Promise(function (resolve) {
        var resumed = false
        var resume = function () {
          if (resumed) return
          resumed = true
          resolve(orig.apply(self, args))
        }
        if (gateListDrafts(resume)) return // 无会话：等登录成功/离线后放行
        resume()
      })
    }
    net.__wciListGate = true
    return true
  }

  // ── 非模态提示条（固定在视口顶部，不属于任何栏位；登录成功即隐藏）──────────────
  var authBar = null
  function ensureAuthBar() {
    if (authBar) return authBar
    authBar = el('div', 'wci-authbar')
    var msg = el('span', 'wci-authbar-msg', '云端作品未显示：当前网关地址尚未登录')
    var btn = el('button', 'wci-authbar-btn', '登录以显示云端作品')
    btn.type = 'button'
    btn.addEventListener('click', openLoginOverlay)
    authBar.appendChild(msg)
    authBar.appendChild(btn)
    document.body.appendChild(authBar)
    return authBar
  }

  function renderAuthBar() {
    // 仅「已配网关且确认本 host 无会话」时显示；离线/未知不打扰本地写作。
    if (hostSessionState === false && gatewayConfigured()) {
      ensureAuthBar()
      authBar.hidden = false
    } else if (authBar) {
      authBar.hidden = true
    }
  }

  // ── 登录浮层（复用 wci-* 浮层；POST 成功后 Set-Cookie 自然种在当前 origin）──────
  function openLoginOverlay() {
    if (document.querySelector('.wci-login')) return
    var ui = openOverlay('登录云端', null)
    ui.box.classList.add('wci-login')
    ui.body.appendChild(el('p', 'wci-sub',
      '在本应用内登录一次（' + location.host + '），cookie 只保存在本机 WebKit 存储中；' +
      '登录后写作面板会自动列出云端作品。'))

    var form = el('div', 'wci-form')
    var nameInput = el('input')
    nameInput.type = 'text'
    nameInput.setAttribute('autocapitalize', 'none')
    nameInput.setAttribute('autocorrect', 'off')
    nameInput.placeholder = '账号'
    var passInput = el('input')
    passInput.type = 'password'
    passInput.placeholder = '密码'
    form.appendChild(nameInput)
    form.appendChild(passInput)
    var submitBtn = el('button', 'wci-primary', '登录')
    submitBtn.style.width = '100%'
    form.appendChild(submitBtn)
    ui.body.appendChild(form)

    function errBox() {
      var n = el('div', 'wci-err')
      n.style.display = 'none'
      ui.body.appendChild(n)
      return n
    }
    var err = errBox()
    function fail(msg) {
      err.textContent = msg
      err.style.display = 'block'
      submitBtn.disabled = false
    }

    function submit() {
      var name = nameInput.value.trim()
      var pass = passInput.value
      if (!name || !pass) { fail('请输入账号和密码'); return }
      err.style.display = 'none'
      submitBtn.disabled = true
      fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ name: name, password: pass }),
      }).then(function (res) {
        return res.text().then(function (raw) {
          var json = null
          try { json = raw ? JSON.parse(raw) : null } catch (e) { json = null }
          return { status: res.status, json: json }
        })
      }).then(function (r) {
        var ok = r.status >= 200 && r.status < 300 && (!r.json || r.json.ok !== false)
        if (!ok) {
          var e = r.json && r.json.error
          fail((typeof e === 'string' && e) || (e && e.message) ||
               (r.json && r.json.message) || ('登录失败（HTTP ' + r.status + '）'))
          return
        }
        passInput.value = ''
        ui.close()
        hostSessionState = true
        renderAuthBar()
        releaseSessionWaiters() // 挂起的清单请求放行 → 200 → 写作端重画侧栏显云端卡
        // 合成 online：writing.js 核心钩子（refreshToday/字数队列）与壳侧发件箱补推
        // （installOutboxDrain 绑定的 drainOutbox）都会据此回网补推。
        try { window.dispatchEvent(new Event('online')) } catch (e2) { /* 忽略 */ }
      }).catch(function () {
        fail('网络异常，请稍后再试')
      })
    }
    submitBtn.addEventListener('click', submit)
    passInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); submit() }
    })
    nameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); passInput.focus() }
    })
    setTimeout(function () { nameInput.focus() }, 60)
  }

  var cloudSessionInstalled = false
  function installCloudSession() {
    if (cloudSessionInstalled) return true
    if (!gatewayConfigured()) { cloudSessionInstalled = true; return true } // 内网不可用/信号缺失：不做云端会话逻辑
    if (!installListDraftsGate()) return false // WCSyncNet 尚未就绪，调用方轮询
    cloudSessionInstalled = true
    // 闸门必须在 writing.js init 的 getState 回调调 listDrafts 之前装好（脚本按序同步执行，
    // ipad.js 紧跟 sync-net.js，故这里同步安装即先于它）；探针随后异步跑。
    probeHostSession()
    startSessionWatch()
    window.addEventListener('online', function () {
      // 回网后重新判定（离线时 hostSessionState 可能停在 null/false）
      if (!probeInFlight) probeHostSession()
    })
    // 回前台补一刀：iOS 后台会节流定时器，切回时立即复核一次（成本仅一个 GET）。
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !probeInFlight) probeHostSession()
    })
    return true
  }

  // ── 会话探针复核（修复：探针原先只在安装/回网各跑一次）────────────────────────
  // 若首次探针因桥未就绪/弱网超时而 fail-open（hostSessionState 停在 null），旧实现
  // 再也不重试 ⇒ 永远不显示登录提示条，而清单请求持续被网关 302 ⇒ 写作端一直显示
  // 「未同步（远端未知）」且用户无自救入口。现按 30s 周期复核：
  //   · 未确认有会话（null/false）⇒ 每轮都探，尽早亮出登录条；
  //   · 已确认（true）⇒ 每 10 轮（5 分钟）复核一次，防 cookie 过期后静默失效。
  // 仅在页面可见时探（省电），探针自身有 9s 超时与 probeInFlight 去重。
  var sessionWatchTimer = 0
  var sessionWatchTick = 0
  function startSessionWatch() {
    if (sessionWatchTimer) return
    sessionWatchTimer = setInterval(function () {
      if (document.hidden || probeInFlight) return
      sessionWatchTick += 1
      if (hostSessionState !== true || sessionWatchTick % 10 === 0) probeHostSession()
    }, 30000)
  }

  // ───────────────────── 4c. 壳侧发件箱补推（outbox drain）─────────────────────
  //
  // 缺口（plan 2026-10-24-ipad-outbox-drain §0.2）：原生 writeDoc 落盘成功即
  // outbox.add，但全仓没有任何 JS 消费方；writing.js 的 online 钩子不补推正文；
  // iOS 桥无 syncPendingOps。故离线/弱网正文在回网后无人重放。这里一比一移植安卓
  // android-shell.js 的 drainOutbox/saveDraft 咽喉钩子/基线读写（spec 语义见 plan §3），
  // 裁剪掉角标/作品墙/missingSheet/nativeOnline；iOS 在线判定一律用 navigator.onLine。
  // 额外加一件安卓没有的事：持续弱网（onLine=true 但国际链路抖动、无 online 事件）下的
  // 有界退避重试（15→30→60→120→300s 封顶）。零原生、零共享核心改动。
  var draining = false
  var baselineCache = null
  var inflightSave = Object.create(null)
  var retryTimer = 0
  var retryStep = 0
  var RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 300000]

  function onlineNow() {
    return navigator.onLine !== false
  }

  function clearDrainRetry() {
    retryStep = 0
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0 }
  }

  // 到点仍不具备联网/会话条件则跳过本次（不联网不发包），但继续排下一档延时，
  // 直到条件满足且仍有条目；成功出队重置回 15s，出空即清（finishDrainRound 统一收口）。
  function scheduleDrainRetry() {
    if (!gatewayConfigured()) return
    if (retryTimer) return
    var delay = RETRY_DELAYS_MS[Math.min(retryStep, RETRY_DELAYS_MS.length - 1)]
    retryStep += 1
    retryTimer = setTimeout(function () {
      retryTimer = 0
      if (gatewayConfigured() && onlineNow() && hostSessionState !== false) {
        drainOutbox()
      } else {
        scheduleDrainRetry()
      }
    }, delay)
  }

  function latestBaseline() {
    return api.syncBaseline().then(function (br) {
      var base = (br && br.ok && br.baseline) ? br.baseline : baselineCache
      baselineCache = base || null
      return base
    }).catch(function () { return baselineCache })
  }

  // 补推成功后把响应 version 并入同步基线（读—WCSync.updateBaseline—写）。
  // 任一步失败只告警、不阻断 outbox 清理：基线丢失仅退化为内容哈希比对，不影响数据正确性。
  function applySyncedBaseline(relPath, remoteVersion) {
    if (!remoteVersion) return Promise.resolve()
    return api.syncBaseline().then(function (br) {
      var base = (br && br.ok && br.baseline) ? br.baseline : null
      var next = window.WCSync.updateBaseline(base, relPath, remoteVersion, Date.now())
      baselineCache = next
      return api.syncBaselineSet(next)
    }).then(function (wr) {
      if (!wr || !wr.ok) console.warn('基线写入失败，不阻断补推', relPath, wr && wr.error)
    }).catch(function (err) { console.warn('基线更新异常，不阻断补推', relPath, err) })
  }

  // 补推成功后的**双通道**版本回填（修复纯在线反复弹「本地与远端都改过」）：
  // drain 是 writing.js syncPush 之外的第二条上行通道。若只写持久基线（上面的
  // applySyncedBaseline），writing.js 内存里的 state.sync.baseline 仍是旧版本
  // （它只在启动 initSync 时从持久基线播种一次），下一次自动保存便会拿着过期
  // baseVersion 撞 409、被判 remote-newer/conflict 而反复弹横幅。
  // writing.js 暴露的 __wcSyncBridge.noteSavedVersion 正是「双通道版本对齐（写）」
  // 原语（send-net 已在用）：一次调用同时回填**内存+持久**基线并清横幅去重。
  // 窄桥缺失/异常（写作模块未就绪等）⇒ 退回只写持久基线，至少不回归磁盘一致性。
  // @param rel 本地 relPath（无 正文/ 前缀）；@param remoteVersion 保存响应权威版本
  function recordSyncedVersion(rel, remoteVersion) {
    if (!remoteVersion || !rel) return applySyncedBaseline(rel, remoteVersion || '')
    try {
      var bridge = window.__wcSyncBridge
      if (bridge && typeof bridge.noteSavedVersion === 'function' &&
          window.WCSync && typeof window.WCSync.toRemoteRel === 'function') {
        var remoteRel = window.WCSync.toRemoteRel(rel)
        if (remoteRel) {
          // noteSavedVersion 内部 saveSyncBaseline 会同时改内存并写盘；fire-and-forget，
          // 与 writing.js syncPush 成功路径同口径。
          return Promise.resolve(bridge.noteSavedVersion(remoteRel, remoteVersion))
            .catch(function (err) {
              console.warn('内存版本对齐失败，退回持久基线', rel, err)
              return applySyncedBaseline(rel, remoteVersion)
            })
        }
      }
    } catch (err) {
      console.warn('内存版本对齐异常，退回持久基线', rel, err)
    }
    return applySyncedBaseline(rel, remoteVersion)
  }

  // spec §6.25/§6.44（同安卓）：saveDraft 是所有上行的唯一咽喉。
  //   · 成功即 outboxRemove（writeDoc 落盘时已无条件入队，直推成功后无人移除）；
  //   · single-flight：同 rel|base|长度|djb2 哈希 的在途调用复用同一个 Promise，
  //     防回网瞬间内核直推与壳 drain 对同一文档各发一次、第二个 409 被误判冲突。
  // djb2 长文按 step=ceil(len/2000) 采样，避免大正文每次按键全量算哈希。
  function saveTextHash(text) {
    var s = String(text == null ? '' : text)
    var h = 5381
    var step = s.length > 4000 ? Math.ceil(s.length / 2000) : 1
    for (var i = 0; i < s.length; i += step) {
      h = ((h << 5) + h + s.charCodeAt(i)) | 0
    }
    return String(h)
  }
  function saveRequestKey(relPath, text, opts) {
    var o = opts || {}
    var base = o.baseVersion != null ? String(o.baseVersion) : (o.force ? 'force' : '')
    var s = String(text == null ? '' : text)
    return String(relPath) + '|' + base + '|' + s.length + '|' + saveTextHash(s)
  }
  function installSaveHook() {
    var net = window.WCSyncNet
    if (!net || typeof net.saveDraft !== 'function' || net.__wciSaveHook) return false
    var orig = net.saveDraft.bind(net)
    net.saveDraft = function (relPath, text, opts) {
      var key = saveRequestKey(relPath, text, opts)
      var going = inflightSave[key]
      if (going) return going
      going = orig(relPath, text, opts).then(function (r) {
        if (r && r.ok && relPath && api && typeof api.outboxRemove === 'function') {
          // 出队失败不影响保存结果（与安卓一致）
          return api.outboxRemove(relPath).then(function () { return r }).catch(function () { return r })
        }
        // 内核直推网络型失败（非 409 冲突）：兜底挂上退避重试，防止失败发生在两次
        // drain 之间、又没有新事件触发（plan §3.8）。
        if (r && !r.ok && !r.conflict && gatewayConfigured() &&
            onlineNow() && hostSessionState !== false) {
          scheduleDrainRetry()
        }
        return r
      })
      inflightSave[key] = going
      going.then(function () { delete inflightSave[key] }, function () { delete inflightSave[key] })
      return going
    }
    net.__wciSaveHook = true
    return true
  }

  function drainOutbox() {
    if (draining || !onlineNow()) return Promise.resolve()
    // 已确认本 host 无会话 ⇒ 不做任何上行（saveDraft 只会被 302 到登录页），由登录成功后的
    // 合成 online 事件驱动；探针未返回（null）不拦，listDrafts 闸门/索引自身 fail-closed。
    if (hostSessionState === false) return Promise.resolve()
    // 入口同步取锁（与安卓 drainOutbox 一致）。即使 listDrafts 被会话闸门挂起到登录成功，
    // 持锁也无害：挂起的这一轮会在 releaseSessionWaiters 时连同自身 waiter 一起 resume 兑现，
    // 登录合成 online 触发的并发轮被锁正确合并；而推迟取锁会在弱网"索引在途"的长窗口里
    // 放任多轮重叠各拉一次索引。
    draining = true
    var hadTransientFailure = false
    var pushedSomething = false

    function finishDrainRound() {
      draining = false
      // 以队列实际残余为准决定是否继续重试（判定性留队也会留在 outbox）。
      return api.outboxList().then(function (res) {
        var remaining = (res && res.ok && res.entries) ? res.entries.length : 0
        if (remaining > 0) {
          if (pushedSomething) retryStep = 0 // 有进展：退避重置回 15s
          if (hadTransientFailure) {
            console.info('发件箱仍有 ' + remaining + ' 条，安排有界退避重试')
            scheduleDrainRetry()
          }
        } else {
          clearDrainRetry()
        }
      }).catch(function (err) {
        console.warn('发件箱收尾读取异常', err)
        hadTransientFailure = true
        scheduleDrainRetry()
      })
    }

    // 先取一次远端索引（含回收目录墓碑）。索引拉取失败/known:false ⇒ 远端未知，
    // 整轮中止、outbox 原封不动（绝不凭单次 readDraft 404 猜删除）。
    // 注意：listDrafts 外有会话闸门，无会话时这个 Promise 会被挂起直到登录成功；
    // 本轮一直持着 draining 锁（见入口注释），放行后自然续跑。
    return window.WCSyncNet.listDrafts().then(function (lr) {
      if (!lr || !lr.ok || !lr.data) {
        console.warn('远端索引未知，本轮不补推', lr && lr.error)
        hadTransientFailure = true
        return finishDrainRound()
      }
      var index = window.WCSync.indexList(lr.data)
      if (!index.known) {
        console.warn('远端索引 known:false，本轮不补推')
        hadTransientFailure = true
        return finishDrainRound()
      }
      return api.outboxList().then(function (res) {
        var entries = (res && res.ok && res.entries) ? res.entries.slice() : []
        function next() {
          if (!entries.length) return finishDrainRound()
          var e = entries.shift()
          var rel = e.relPath
          // ① 墓碑优先：云端真删（在回收目录）⇒ 出队、不补推、不复活。
          if (index.tomb[rel]) {
            console.info('云端已删（墓碑），出队不补推', rel)
            return api.outboxRemove(rel).then(next).catch(function (err) {
              console.warn('墓碑条目出队失败，跳过', rel, err); hadTransientFailure = true; return next()
            })
          }
          return api.readDoc(rel).then(function (rd) {
            if (!rd || !rd.ok) return next() // 本地读不到：不删队，下次再试
            var hit = index.byRel[rel] || null
            var content = rd.content
            var localVersion = window.WCSync.versionOf(content)
            var localBytes
            try { localBytes = new TextEncoder().encode(content).length } catch (err) { localBytes = content.length }
            return latestBaseline().then(function (baseDoc) {
              var baselineVersion = window.WCSync.baselineVersionOf(baseDoc, rel)
              var d = window.WCSync.decidePush({
                localVersion: localVersion,
                localBytes: localBytes,
                baselineVersion: baselineVersion,
                remoteKnown: true,
                remoteExists: !!hit,
                remoteVersion: hit ? (hit.version || '') : '',
                remotelyDeleted: false,
              })
              // ② skip（内容未变/同源同内容）：更新基线后出队。
              if (d.action === 'skip') {
                return recordSyncedVersion(rel, hit ? (hit.version || '') : '').then(function () {
                  return api.outboxRemove(rel)
                }).then(next)
              }
              // ③ 远端已删（decidePush 口径）：出队、不复活。
              if (d.action === 'remote-deleted') {
                console.info('远端判定已删，出队不补推', rel)
                return api.outboxRemove(rel).then(next)
              }
              // ④ remote-newer/conflict 等非 push：留队交用户在 writing.js 处理，绝不 force、不重试。
              if (d.action !== 'push') {
                console.warn('补推未通过判定，保留待用户处理', rel, d.action, d.reason)
                return next()
              }
              // ⑤ 有基线却正文/墓碑双缺 = 服务端存储漂移：不是自动重建的授权，留队（不重试）。
              if (!hit && d.reason === 'reupload') {
                console.warn('疑似服务端存储漂移，保留不自动重建', rel)
                return next()
              }
              // ⑥ 正常 push：先更新基线再出队，否则下次打开/比对被误判冲突（spec §5.2）。
              var saveOpts = d.baseVersion ? { baseVersion: d.baseVersion } : null
              return window.WCSyncNet.saveDraft(rel, content, saveOpts).then(function (sr) {
                if (sr && sr.ok) {
                  pushedSomething = true
                  return recordSyncedVersion(rel, sr.version).then(function () {
                    return api.outboxRemove(rel)
                  }).then(next)
                }
                if (sr && sr.conflict) {
                  // 409：留队交 writing.js 冲突横幅，绝不自动 force，且不计入网络重试。
                  console.warn('补推冲突（409），保留待用户处理', rel)
                  return next()
                }
                // 网络/5xx/status 0 等：留队，计入有界退避重试。
                console.warn('补推失败（网络型），保留待重试', rel, sr && sr.error)
                hadTransientFailure = true
                return next()
              })
            })
          }).catch(function (err) {
            // 单条任何异常不阻断后续条目；桥调用抛错按网络型失败重试。
            console.warn('补推失败，跳过本条', rel, err)
            hadTransientFailure = true
            return next()
          })
        }
        return next()
      }).catch(function (err) {
        console.warn('发件箱读取异常，本轮不补推', err)
        hadTransientFailure = true
        return finishDrainRound()
      })
    }).catch(function (err) {
      console.warn('补推流程异常', err)
      hadTransientFailure = true
      return finishDrainRound()
    })
  }

  // 与 installCloudSession 同机安装（同一就绪轮询、listDrafts 闸门装好之后）。
  // 内网不可用/信号缺失 = 纯本地，无云端可推，直接幂等返回，不安装、不发任何云端请求。
  function installOutboxDrain() {
    var net = window.WCSyncNet
    if (net && net.__wciOutboxDrain) return true
    if (!gatewayConfigured()) { if (net) net.__wciOutboxDrain = true; return true }
    if (!net || !window.WCSync || !api) return false
    // 依赖的桥/核心方法必须齐备，缺任一就等下一次轮询，不在半就绪状态装钩子。
    if (typeof net.listDrafts !== 'function' || typeof net.saveDraft !== 'function' ||
        typeof api.outboxList !== 'function' || typeof api.outboxRemove !== 'function' ||
        typeof api.readDoc !== 'function' || typeof api.syncBaseline !== 'function' ||
        typeof api.syncBaselineSet !== 'function' ||
        typeof window.WCSync.indexList !== 'function' ||
        typeof window.WCSync.versionOf !== 'function' ||
        typeof window.WCSync.decidePush !== 'function' ||
        typeof window.WCSync.baselineVersionOf !== 'function' ||
        typeof window.WCSync.updateBaseline !== 'function') return false
    // 顺序铁律：先有 listDrafts 会话闸门（installCloudSession 已装），再包 saveDraft。
    if (!net.__wciListGate) return false
    if (!installSaveHook()) return false
    net.__wciOutboxDrain = true
    window.addEventListener('online', drainOutbox)
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && onlineNow()) drainOutbox()
    })
    // 安装即补推（无延时）：此时 WCSync/WCSyncNet/wcStorage 均已就绪；hostSessionState=null
    // 时 listDrafts 被闸门挂起，探针/登录成功后自然兑现；false/离线则守卫直接返回不发包。
    drainOutbox()
    return true
  }

  // BridgeJS 在 document-start 注入，wcStorage 已存在；轮询仅为防御未来注入顺序变化。
  if (!installSandboxWorkspace()) {
    var pickTries = 0
    var pickTimer = setInterval(function () {
      pickTries += 1
      if (installSandboxWorkspace() || pickTries > 50) clearInterval(pickTimer)
    }, 100)
  }

  function relabelWhenReady() {
    var tries = 0
    var timer = setInterval(function () {
      tries += 1
      var pick = document.getElementById('w-pick-root')
      if (pick) {
        relabelWorkspaceEntries()
        clearInterval(timer)
      } else if (tries > 50) {
        clearInterval(timer)
      }
    }, 100)
  }

  // 云端会话闸门 + 发件箱补推：ShellHTMLInjector 把本脚本紧跟 sync-net.js 注入，WCSyncNet 应已存在；
  // 轮询仅为防御注入顺序变化（必须赶在 writing.js init 异步拉清单之前装好）。同一个轮询里
  // 先装云端会话（listDrafts 闸门）、成功后再装发件箱补推（saveDraft 钩子），不新增第二个定时器。
  function bootstrapCloud() {
    if (!installCloudSession()) return false
    return installOutboxDrain()
  }
  if (!bootstrapCloud()) {
    var cloudTries = 0
    var cloudTimer = setInterval(function () {
      cloudTries += 1
      if (bootstrapCloud() || cloudTries > 50) clearInterval(cloudTimer)
    }, 100)
  }

  // 内网不可用/信号缺失：尽早撤掉 [DSH] iframe 的 /app#/ 请求（本脚本在解析到尾部
  // 外链时同步执行，即便 iframe 已发起一次请求，改成 about:blank 也会立即中止它）。
  neutralizeDshFrameWhenOffline()
  // 默认进[写作]页（__wcTabs 由其后的内联脚本定义，故内部轮询）。
  showWritingByDefault()
  // 入口文案适配（DOM 可能尚未解析，内部轮询）。
  relabelWhenReady()
})()
