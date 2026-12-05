'use strict'

// ============================================================================
// 会话保活 · 本地缓存纯逻辑（2026-11-28，阶段三客户端治理）
//
// 定位：**零 DOM、零网络、零 indexedDB、可 node require、可壳页 <script>** 的 UMD 模块
//   （同 coach-ledger.js / writing-count-core.js 范式）。所有判定、信封、裁剪、竞态结论
//   都在这里，接线层 session-cache-idb.js 只负责 indexedDB 读写与 fail-soft。
//
// 两块缓存共用同一归属键 buildKey(root, relPath) = 'root|relPath'（明文，IDB 无文件名
//   安全问题，且便于按 root 前缀清库）：
//     · docs  —— 正文快照（切入即填 + 后台对账），信封带指纹/mtime/字节数；
//     · coach —— 创作教练对话（按文档隔离、切回恢复），信封带稳定 id 重排后的消息。
//
// 纪律：全部函数**不改入参**（输入先拷贝/重建）、坏数据 fail-soft 回 null/空数组、
//   自己不碰任何存储（读写归 idb 接线层），绝不抛到 selectDoc / onDocChanged。
// ============================================================================

;(function (root, factory) {
  var mod = factory()
  if (typeof module === 'object' && module && module.exports) module.exports = mod
  if (root) root.WCSessionCache = mod
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict'

  // ── 常量（一处可改，单测钉死）──────────────────────────────────────────────
  var SCHEMA_VERSION = 1                 // 信封 schema 版本，结构不兼容时升版使旧信封失效
  var DOCS_MAX = 200                     // 正文快照文档条目上限（LRU 裁剪）
  var DOC_BYTES_MAX = 2 * 1024 * 1024    // 单篇正文快照字节上限（2MB，超限不缓存）
  var COACH_DOCS_MAX = 50                // 教练对话文档条目上限
  var COACH_MSG_MAX = 200                // 单文档教练消息条数上限（只留最近 N 条收口消息）

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }
  function isNonEmptyStr(v) { return typeof v === 'string' && v.length > 0 }
  function byteLength(s) {
    // Blob/TextEncoder 属环境能力，纯模块不依赖；unescape(encodeURIComponent) 是 node/浏览器
    // 都可用的 UTF-8 字节长度口径，仅用于超限判定，不要求与平台实现逐字节一致之外的精度。
    try { return unescape(encodeURIComponent(String(s == null ? '' : s))).length }
    catch (e) { return String(s == null ? '' : s).length }
  }

  // ── 归属键 ─────────────────────────────────────────────────────────────────
  /** root 可能为 null（空态），统一兜底成 ''；relPath 是文档稳定标识，不做哈希。 */
  function buildKey(root, relPath) {
    return String(root == null ? '' : root) + '|' + String(relPath == null ? '' : relPath)
  }

  /** 某归属键是否属于指定 root（applyRoot/refreshTree 换工作区时前缀清库用）。 */
  function keyBelongsToRoot(key, root) {
    return String(key || '').indexOf(buildKey(root, '')) === 0
  }

  // ── 正文信封 ───────────────────────────────────────────────────────────────
  /**
   * 构造正文快照信封。hashFn 由接线层注入（生产用 Proof.hashText，纯同步零 IPC）；
   * 缺省回退一个 djb2+长度的同口径实现，保证纯模块在 node 单测里也能独立工作。
   * 坏入参 / 超 DOC_BYTES_MAX ⇒ 返回 null（调用方据此跳过缓存，不落坏数据）。
   */
  function defaultHash(s) {
    var str = String(s == null ? '' : s)
    var h = 5381
    for (var i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0
    return h.toString(16) + '-' + str.length
  }

  function makeDocEnvelope(input, hashFn) {
    if (!isObj(input) || !isNonEmptyStr(input.relPath)) return null
    var content = typeof input.content === 'string' ? input.content : ''
    var bytes = byteLength(content)
    if (bytes > DOC_BYTES_MAX) return null
    var hash = typeof hashFn === 'function' ? hashFn : defaultHash
    var at = typeof input.at === 'number' && isFinite(input.at) ? input.at : Date.now()
    var mtime = typeof input.mtime === 'number' && isFinite(input.mtime) ? input.mtime : 0
    return {
      schema: SCHEMA_VERSION,
      key: buildKey(input.root, input.relPath),
      root: String(input.root == null ? '' : input.root),
      relPath: input.relPath,
      content: content,
      mtime: mtime,
      fingerprint: hash(content),
      at: at,
      bytes: bytes,
    }
  }

  /** 任意来源（IDB 反序列化、旧版/脏数据）校验：结构/schema/类型/字节上限任一不符 ⇒ false。 */
  function isValidDocEnvelope(e) {
    if (!isObj(e)) return false
    if (e.schema !== SCHEMA_VERSION) return false
    if (!isNonEmptyStr(e.key) || !isNonEmptyStr(e.relPath)) return false
    if (typeof e.content !== 'string') return false
    if (!isNonEmptyStr(e.fingerprint)) return false
    if (typeof e.at !== 'number' || !isFinite(e.at) || e.at <= 0) return false
    if (typeof e.bytes !== 'number' || !isFinite(e.bytes) || e.bytes < 0) return false
    if (typeof e.mtime !== 'number' || !isFinite(e.mtime)) return false
    if (e.bytes > DOC_BYTES_MAX) return false
    return true
  }

  /**
   * 缓存信封相对磁盘真相是否过期：指纹不一致（内容变了）即 stale；
   * mtime 不一致作预检（同内容但被 touch 也认作需刷新信封）。hashFn 缺省走 defaultHash。
   */
  function isDocStale(env, disk, hashFn) {
    if (!isValidDocEnvelope(env) || !isObj(disk) || typeof disk.content !== 'string') return true
    var hash = typeof hashFn === 'function' ? hashFn : defaultHash
    if (env.fingerprint !== hash(disk.content)) return true
    if (typeof disk.mtime === 'number' && isFinite(disk.mtime) && disk.mtime !== env.mtime) return true
    return false
  }

  // ── LRU 裁剪（按时间戳升序删最旧；并列用 key 字典序兜底，结果稳定可测）──────────
  function sortByAt(list, tsField) {
    return list.slice().sort(function (a, b) {
      return (a[tsField] - b[tsField]) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    })
  }

  /** 正文条目列表裁剪到 DOCS_MAX：先滤掉坏条目，再按 at 删最旧。返回新数组，不改入参。 */
  function pruneDocs(list) {
    var valid = (Array.isArray(list) ? list : []).filter(isValidDocEnvelope)
    if (valid.length <= DOCS_MAX) return valid
    return sortByAt(valid, 'at').slice(valid.length - DOCS_MAX)
  }

  // ── seq 令牌守卫（抽自 boardLoadFor：切文档后旧异步回填必须丢弃）────────────────
  function isFreshSeq(token, currentSeq, currentRel, rel) {
    if (token !== currentSeq) return false
    if (!isNonEmptyStr(rel) || currentRel !== rel) return false
    return true
  }

  /**
   * 后台对账三态（编辑竞态核心安全结论）：
   *   · 'same'       —— 编辑器内容仍等于缓存快照，且磁盘没被外部改 ⇒ 静默，仅回写磁盘真相；
   *   · 'replace'    —— 编辑器内容仍等于缓存快照，但磁盘已更新、用户没动 ⇒ 可安全整体替换；
   *   · 'keep-input' —— 编辑器内容已不同于缓存快照（用户已输入，含 IME 组合中）⇒ 绝不替换。
   * 仅依据「编辑器当前文本 vs 缓存 content」判定用户是否动过，不依赖 dirty 标志
   * （setValue 不冒泡 input、dirty 可能未置位，文本比对才可靠）。
   */
  function canSilentlyReplace(env, editorText, disk, hashFn) {
    if (!isValidDocEnvelope(env)) return 'keep-input'
    var editor = String(editorText == null ? '' : editorText)
    if (editor !== env.content) return 'keep-input'
    return isDocStale(env, disk, hashFn) ? 'replace' : 'same'
  }

  // ── 教练对话消息 ───────────────────────────────────────────────────────────
  function isValidMessage(m) {
    if (!isObj(m)) return false
    if (m.role !== 'user' && m.role !== 'assistant') return false
    if (m.kind !== 'text' && m.kind !== 'suggestions') return false
    if (typeof m.text !== 'string') return false
    return true
  }

  /**
   * 收口待持久化的运行态消息：
   *   · 剔除 streaming:true 的未收口泡（可能是断流残留的半截回复，恢复后让新流接续，不固化）；
   *   · 剔除既无文本又无建议项的空占位；
   *   · failed 泡保留（带 failed 标记，给用户可见的失败痕迹）；
   *   · suggestions 卡只保留结构合法的 items。
   * 返回新数组，不改入参。
   */
  function normalizeCoachMessages(messages) {
    var out = []
    var list = Array.isArray(messages) ? messages : []
    for (var i = 0; i < list.length; i++) {
      var m = list[i]
      if (!isValidMessage(m)) continue
      if (m.streaming === true) continue
      var items = Array.isArray(m.items) ? m.items : null
      if (m.kind === 'text' && !m.text) continue
      if (m.kind === 'suggestions' && (!items || items.length === 0)) continue
      var copy = {
        role: m.role,
        kind: m.kind,
        text: m.text,
        streaming: false,
        failed: m.failed === true,
      }
      // 保留调用方（reindex/merge）已赋的稳定 id；normalize 自身不造 id（造 id 是 reindex 的职责）。
      if (isNonEmptyStr(m.id)) copy.id = m.id
      if (items) {
        copy.items = items.filter(isObj).map(function (it) {
          // 只保留下游渲染/去重需要的字段，避免把运行态临时字段固化进 IDB。
          var n = { id: isNonEmptyStr(it.id) ? it.id : '' }
          ;['title', 'ruleId', 'reason', 'explanation', 'suggestion', 'replacement'].forEach(function (k) {
            if (typeof it[k] === 'string') n[k] = it[k]
          })
          if (it.applied === true) n.applied = true
          if (it.failed) n.failed = typeof it.failed === 'string' ? it.failed : true
          return n
        }).filter(function (it) { return it.title || it.ruleId || it.suggestion || it.replacement || it.explanation })
        if (copy.items.length === 0) continue
      }
      out.push(copy)
    }
    return out
  }

  /**
   * 用「relPath + 序号」重造稳定 id，替代运行态 'a-'+length+Date.now() 的易变 id
   * （后者在 hydrate 后重开会让同一条消息拿到不同 id，无法跨次去重）。
   * 输入应为 normalize 后的消息；id 形如 relPath + '#m' + 两位序号（序号前补零仅为可读，不参与解析）。
   * 返回带稳定 id 的新数组。
   */
  function reindexMessages(messages, relPath) {
    var base = String(relPath == null ? '' : relPath)
    return normalizeCoachMessages(messages).map(function (m, i) {
      var copy = Object.assign({}, m)
      copy.id = base + '#m' + i
      if (Array.isArray(copy.items)) {
        copy.items = copy.items.map(function (it, j) {
          var n = Object.assign({}, it)
          // 建议项自身无 id 时用「消息稳定 id + 项序号」补一个，供 mergeCoachMessages 按 item.id 去重。
          if (!isNonEmptyStr(n.id)) n.id = copy.id + '#i' + j
          return n
        })
      }
      return copy
    })
  }

  /**
   * 合并缓存消息与新到消息（重连/relay 补帧可能与缓存尾部重叠）：
   *   · 按稳定 id 去重、保序（缓存在前，新到的追加；同 id 取 incoming 最新态）；
   *   · 对没有稳定 id 的消息按 kind+role+text 兜底去重；
   *   · suggestions 卡内部再按 item.id 去重（保序，applied/failed 态以 incoming 为准）。
   * 不改入参。
   */
  function mergeCoachMessages(cached, incoming) {
    var seen = Object.create(null)
    var out = []
    function pushMsg(m) {
      if (!isValidMessage(m)) return
      var identity = isNonEmptyStr(m.id)
        ? 'id:' + m.id
        : 'sig:' + m.role + '|' + m.kind + '|' + m.text
      if (seen[identity]) {
        if (!isNonEmptyStr(m.id)) return
        // 同稳定 id：用 incoming 覆盖缓存态（可能带新的 applied/failed）。
        for (var k = 0; k < out.length; k++) {
          if (out[k].id === m.id) { out[k] = m; return }
        }
        return
      }
      seen[identity] = 1
      out.push(m)
    }
    normalizeCoachMessages(cached).forEach(pushMsg)
    normalizeCoachMessages(incoming).forEach(pushMsg)
    // suggestions 卡内按 item.id 去重
    return out.map(function (m) {
      if (m.kind !== 'suggestions' || !Array.isArray(m.items)) return m
      var itemSeen = Object.create(null)
      var items = []
      m.items.forEach(function (it) {
        var ik = isNonEmptyStr(it.id) ? it.id : JSON.stringify(it)
        if (itemSeen[ik]) return
        itemSeen[ik] = 1
        items.push(it)
      })
      var copy = Object.assign({}, m)
      copy.items = items
      return copy
    }).slice(-COACH_MSG_MAX)
  }

  /**
   * 构造教练对话信封。messages 会先 normalize + reindex 收口，再裁到 COACH_MSG_MAX。
   * 空消息 ⇒ 返回 null（没有值得持久化的内容）。
   */
  function makeCoachEnvelope(input) {
    if (!isObj(input) || !isNonEmptyStr(input.relPath)) return null
    var reindexed = reindexMessages(input.messages, input.relPath)
    if (reindexed.length === 0) return null
    var trimmed = reindexed.slice(-COACH_MSG_MAX)
    var updatedAt = typeof input.updatedAt === 'number' && isFinite(input.updatedAt)
      ? input.updatedAt : Date.now()
    return {
      schema: SCHEMA_VERSION,
      key: buildKey(input.root, input.relPath),
      root: String(input.root == null ? '' : input.root),
      relPath: input.relPath,
      messages: trimmed,
      // sessionId 随身份挂牌/新会话变化，仅作信封辅助字段，不当主键（主键是 root|relPath）。
      sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
      lastTurn: typeof input.lastTurn === 'number' && isFinite(input.lastTurn) ? input.lastTurn : 0,
      updatedAt: updatedAt,
    }
  }

  function isValidCoachEnvelope(e) {
    if (!isObj(e)) return false
    if (e.schema !== SCHEMA_VERSION) return false
    if (!isNonEmptyStr(e.key) || !isNonEmptyStr(e.relPath)) return false
    if (!Array.isArray(e.messages)) return false
    if (typeof e.updatedAt !== 'number' || !isFinite(e.updatedAt) || e.updatedAt <= 0) return false
    if (e.messages.length > COACH_MSG_MAX) return false
    return e.messages.every(isValidMessage)
  }

  /** 教练条目列表裁剪到 COACH_DOCS_MAX：先滤坏条目，再按 updatedAt 删最旧。 */
  function pruneCoach(list) {
    var valid = (Array.isArray(list) ? list : []).filter(isValidCoachEnvelope)
    if (valid.length <= COACH_DOCS_MAX) return valid
    return sortByAt(valid, 'updatedAt').slice(valid.length - COACH_DOCS_MAX)
  }

  return {
    // 常量
    SCHEMA_VERSION: SCHEMA_VERSION,
    DOCS_MAX: DOCS_MAX,
    DOC_BYTES_MAX: DOC_BYTES_MAX,
    COACH_DOCS_MAX: COACH_DOCS_MAX,
    COACH_MSG_MAX: COACH_MSG_MAX,
    // key
    buildKey: buildKey,
    keyBelongsToRoot: keyBelongsToRoot,
    // 正文
    defaultHash: defaultHash,
    makeDocEnvelope: makeDocEnvelope,
    isValidDocEnvelope: isValidDocEnvelope,
    isDocStale: isDocStale,
    pruneDocs: pruneDocs,
    isFreshSeq: isFreshSeq,
    canSilentlyReplace: canSilentlyReplace,
    // 教练
    normalizeCoachMessages: normalizeCoachMessages,
    reindexMessages: reindexMessages,
    mergeCoachMessages: mergeCoachMessages,
    makeCoachEnvelope: makeCoachEnvelope,
    isValidCoachEnvelope: isValidCoachEnvelope,
    pruneCoach: pruneCoach,
  }
})
