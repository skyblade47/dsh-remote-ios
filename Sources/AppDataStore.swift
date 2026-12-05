import Foundation
import CryptoKit

final class AppDataStore {
    static let defaultPort: Int64 = 18080
    static let proofCacheMax = 200
    // 单篇校对结果条目上限；分片校对支持 10 万字后建议条目会超过旧的 500，放宽到 2000。
    static let proofItemsMax = 2000
    static let defaultDailyGoal: Int64 = 1000
    static let defaultReminderTime = "20:00"
    static let defaultIntents = ["错字/病句检查", "结构诊断", "续写"]

    private static let reminderTimePattern =
        try! NSRegularExpression(pattern: "^([01]\\d|2[0-3]):[0-5]\\d$")
    private static let sessionPattern =
        try! NSRegularExpression(pattern: "^session-[A-Za-z0-9._-]{6,}$")
    // Phase 5：用户手输的是应急 Funnel https 网关（主线走 localhost 反代，不经此配置）；
    // 正则与 GatewayURL.normalize 同口径，只收 https，消除「正则放行 http / 归一化拒绝 http」的不一致。
    private static let gatewayPattern =
        try! NSRegularExpression(pattern: "^https://[^\\s/]+.*")

    private let dataDir: URL
    private let lock = NSLock()
    private var tmpSeq: Int64 = 0

    /// 网关经设置弹层保存后的应用钩子（App 侧安装：落 UserDefaults + 通知壳以新 origin
    /// 重建）。放在 store 层只是「上报一件已落盘的事实」，store 不依赖 App/SwiftUI；
    /// 测试里可替换为捕获闭包或留空（留空 = 纯写 config.json 的旧行为）。
    static var onGatewaySaved: ((String) -> Void)?

    init(dataDir: URL) {
        self.dataDir = dataDir
    }

    // MARK: - getState

    func getState() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let cfg = readConfig()
        let root = cfg["workspaceRoot"] as? String
        let rootStr = (root?.isEmpty == false) ? root : nil

        var s: [String: Any] = [:]
        s["ok"] = true
        s["root"] = rootStr ?? NSNull()
        s["rootExists"] = rootStr != nil && FileManager.default.fileExists(atPath: rootStr!)
        s["pomodoro"] = mergePomodoro(cfg["pomodoro"], nil)
        s["settings"] = settingsConfig(cfg)
        s["ui"] = (cfg["ui"] as? [String: Any]).map { deepCopy($0) } ?? [String: Any]()
        s["proofread"] = normalizeProofread(cfg["proofread"])
        // 四权限 → 会话挂牌（缺省全空 ⇒ 单会话挂牌，与 PC main.js 同口径）
        s["coachRole"] = normalizeCoachRole(cfg["coachRole"])
        s["writingPrefs"] = normalizeWritingPrefs(cfg["writingPrefs"] as? [String: Any])
        // 记录板（笔记/待办/预览缓存，按 relPath 分文档）。2026-11-13 前原生白名单漏接 board，
        // 导致 iPad 端 saveConfig({board}) 被静默丢弃、重启即丢；补齐后与 PC main.js 同口径。
        s["board"] = normalizeBoard(cfg["board"])
        s["draftsDir"] = dataDir.appendingPathComponent("drafts").path
        return s
    }

    // MARK: - 当前沙盒工作区（多工作区模式）

    /// 读取上次选中的容器内子工作区名；未设置/为空返回 nil。
    func currentWorkspaceName() -> String? {
        lock.lock()
        defer { lock.unlock() }
        let n = (readConfig()["currentWorkspace"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (n?.isEmpty == false) ? n : nil
    }

    /// 持久化当前工作区名；name 为 nil/空时清除该键（回到"未选择"首启态）。
    @discardableResult
    func setCurrentWorkspaceName(_ name: String?) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        var cfg = readConfig()
        let n = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let n = n, !n.isEmpty {
            cfg["currentWorkspace"] = n
        } else {
            cfg.removeValue(forKey: "currentWorkspace")
        }
        do {
            try writeConfig(cfg)
            return ["ok": true]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    // MARK: - saveConfig

    func saveConfig(_ patch: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let prev = readConfig()
        var next = prev
        var savedGateway: String? = nil

        if patch["pomodoro"] != nil {
            next["pomodoro"] = mergePomodoro(prev["pomodoro"], patch["pomodoro"])
        }
        if patch["ui"] != nil {
            var ui = (prev["ui"] as? [String: Any]).map { $0 } ?? [:]
            if let patchUi = patch["ui"] as? [String: Any] {
                for (k, v) in patchUi {
                    if k == "split", let ps = v as? [String: Any] {
                        var split = (ui["split"] as? [String: Any]) ?? [:]
                        if ps["ratio"] != nil {
                            split["ratio"] = clampDouble(ps["ratio"], 0.2, 0.8, 0.5)
                        }
                        if ps["on"] != nil { split["on"] = Self.strictBool(ps["on"]) }
                        ui["split"] = split
                    } else {
                        ui[k] = v
                    }
                }
            }
            next["ui"] = ui
        }
        if patch["proofread"] != nil {
            next["proofread"] = normalizeProofread(patch["proofread"])
        }
        // 四权限 → 会话挂牌：prev 打底，sessions 子层也要合并（只改一个身份不能丢掉其他身份），
        // 最后整体白名单归一化（非法/空白 sessionId 不落盘）。
        if patch["coachRole"] != nil {
            var merged = asMap(prev["coachRole"])
            for (k, v) in asMap(patch["coachRole"]) {
                if k == "sessions" {
                    var sessions = asMap(merged["sessions"])
                    for (rk, rv) in asMap(v) { sessions[rk] = rv }
                    merged["sessions"] = sessions
                } else {
                    merged[k] = v
                }
            }
            next["coachRole"] = normalizeCoachRole(merged)
        }
        if patch["send"] != nil {
            let p = asMap(patch["send"])
            next["send"] = ["intents": normalizeIntentList(p["intents"])]
        }
        if patch["autosave"] != nil {
            let p = asMap(patch["autosave"])
            next["autosave"] = ["debounceMs": clampLong(p["debounceMs"], 200, 10000, 1000)]
        }
        if patch["drafts"] != nil {
            next["drafts"] = mergeDrafts(prev["drafts"], patch["drafts"])
        }
        if patch["theme"] != nil {
            let theme = Self.stringOf(patch["theme"])
            next["theme"] = ["auto", "light", "dark"].contains(theme) ? theme : "auto"
        }
        if patch["general"] != nil {
            let pg = asMap(patch["general"])
            next["general"] = [
                "autoStart": Self.strictBool(pg["autoStart"]),
                "tray": !Self.falseBool(pg["tray"])
            ]
        }
        if patch["editor"] != nil {
            next["editor"] = normalizedKnownEditor(asMap(patch["editor"]))
        }
        if patch["preview"] != nil {
            next["preview"] = normalizedKnownPreview(asMap(patch["preview"]))
        }
        if patch["remote"] != nil {
            var remote = asMap(prev["remote"])
            let pr = asMap(patch["remote"])
            if let mode = pr["mode"] {
                remote["mode"] = (mode as? String == "manual" || mode as? String == "auto")
                    ? mode : "auto"
            }
            if pr["gateway"] != nil {
                let gw = Self.stringOf(pr["gateway"]).trimmingJava()
                if !Self.gatewayPattern.hasMatch(gw) {
                    return fail("BadRequest: gateway 必须是 https:// 地址（主线走内网节点，无需手输）")
                }
                remote["gateway"] = gw
                savedGateway = gw
            }
            if pr["port"] != nil {
                remote["port"] = clampLong(pr["port"], 1024, 65535, Self.defaultPort)
            }
            next["remote"] = remote
        }
        if patch["writingPrefs"] != nil {
            next["writingPrefs"] = mergeWritingPrefs(prev["writingPrefs"], patch["writingPrefs"])
        }
        if patch["board"] != nil {
            // 按 relPath 顶级键粒度合并，单文档 patch 不会覆盖他文档；逐条校验与 PC mergeBoard 同口径。
            next["board"] = mergeBoard(prev["board"], patch["board"])
        }

        do {
            try writeConfig(next)
        } catch {
            return fail(error.localizedDescription)
        }

        // 网关已校验并落盘 ⇒ 上报 App 侧（写 UserDefaults + 通知壳重建 origin）；
        // 仍在锁内同步调用，钩子里若有重活应自行 async（App 侧实现即如此）。
        if let gw = savedGateway { Self.onGatewaySaved?(gw) }

        var configView: [String: Any] = [:]
        configView["pomodoro"] = next["pomodoro"] ?? NSNull()
        configView["ui"] = next["ui"] ?? NSNull()
        configView["proofread"] = next["proofread"] ?? NSNull()
        configView["coachRole"] = next["coachRole"] ?? NSNull()
        configView["writingPrefs"] = next["writingPrefs"] ?? NSNull()

        return [
            "ok": true,
            "config": configView,
            "settings": settingsConfig(next)
        ]
    }

    // MARK: - 首启迁移

    /// 老版本经顶部原生条配置的网关只在 UserDefaults，config.json 里没有 ⇒ 回填一次，
    /// 让设置弹层的「网关地址」显示当前生效值。config 已有值时不动（以 config 为准）。
    /// 回填的是用户手输 Funnel 应急地址：按 GatewayURL 归一化（仅 https），失败不回填。
    func seedGatewayIfEmpty(_ gatewayRaw: String) {
        let gw = gatewayRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !gw.isEmpty, let origin = try? GatewayURL.normalize(gw) else { return }
        lock.lock()
        defer { lock.unlock() }
        var cfg = readConfig()
        var remote = asMap(cfg["remote"])
        let existing = Self.stringOf(remote["gateway"]).trimmingJava()
        guard existing.isEmpty else { return }
        remote["gateway"] = origin
        cfg["remote"] = remote
        try? writeConfig(cfg)
    }

    // MARK: - 草稿

    func writeDraft(root: String, relPath: String, content: String?) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        guard let content = content else { return fail("内容必须是字符串") }
        let maxBytes = draftsLimits(readConfig()).maxBytes
        let bytes = Array(content.utf8)
        if Int64(bytes.count) > maxBytes {
            return fail("草稿过大（\(bytes.count) > \(maxBytes) 字节），未写草稿")
        }
        let key = Self.draftKeyFor(root: root, relPath: relPath)
        let dir = dataDir.appendingPathComponent("drafts")
        do {
            try mkdirs(dir)
            let md = dir.appendingPathComponent(key + ".md")
            try atomicWrite(md, Data(bytes))
            let mtime = mtimeMillis(md)

            let segs = Self.stringOf(relPath).replacingOccurrences(of: "\\", with: "/")
                .components(separatedBy: "/")
            var meta: [String: Any] = [:]
            meta["key"] = key
            meta["root"] = Self.stringOf(root)
            meta["relPath"] = Self.stringOf(relPath)
            meta["work"] = segs.count > 1 ? segs[0] : ""
            meta["name"] = segs[segs.count - 1]
            meta["savedAt"] = nowMillis()
            meta["draftMtime"] = mtime
            meta["bytes"] = Int64(bytes.count)
            try writeWhole(dir.appendingPathComponent(key + ".json"),
                           text: jsonStringify(meta))
            pruneDrafts(draftsLimits(readConfig()))
            return ["ok": true, "key": key, "mtime": mtime, "bytes": Int64(bytes.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func readDraft(root: String, relPath: String) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let md = dataDir.appendingPathComponent("drafts")
            .appendingPathComponent(Self.draftKeyFor(root: root, relPath: relPath) + ".md")
        do {
            return ["ok": true, "content": try readText(md)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func clearDraft(root: String, relPath: String) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.draftKeyFor(root: root, relPath: relPath)
        let dir = dataDir.appendingPathComponent("drafts")
        var cleared: Int64 = 0
        for name in [key + ".md", key + ".json"] {
            let f = dir.appendingPathComponent(name)
            if FileManager.default.fileExists(atPath: f.path) {
                do {
                    try FileManager.default.removeItem(at: f)
                    cleared += 1
                } catch { }
            }
        }
        return ["ok": true, "cleared": cleared]
    }

    func draftsUsage() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let limits = draftsLimits(readConfig())
        let dir = dataDir.appendingPathComponent("drafts")
        var files: Int64 = 0
        var bytes: Int64 = 0
        let list = (try? FileManager.default.contentsOfDirectory(at: dir,
                                                                 includingPropertiesForKeys: nil)) ?? []
        for f in list where f.lastPathComponent.hasSuffix(".md") {
            files += 1
            bytes += Int64((try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return [
            "ok": true,
            "dir": dir.path,
            "files": files,
            "bytes": bytes,
            "limitFiles": limits.maxFiles,
            "limitBytes": limits.maxTotalBytes
        ]
    }

    func listPendingDrafts(root: String) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let dir = dataDir.appendingPathComponent("drafts")
        var out: [[String: Any]] = []
        let list = (try? FileManager.default.contentsOfDirectory(at: dir,
                                                                 includingPropertiesForKeys: nil)) ?? []
        for f in list where f.lastPathComponent.hasSuffix(".json") {
            guard let text = try? readText(f),
                  let parsed = try? jsonParse(text),
                  let meta = parsed as? [String: Any] else { continue }
            guard let relPath = meta["relPath"] as? String, safeRelPath(relPath) else { continue }
            let metaRoot = Self.stringOf(meta["root"])
            guard metaRoot == root else { continue }

            let md = dir.appendingPathComponent(Self.draftKeyFor(root: metaRoot, relPath: relPath) + ".md")
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: md.path, isDirectory: &isDir),
                  !isDir.boolValue else { continue }
            let draftMtime = mtimeMillis(md)
            let draftBytes = Int64((try? md.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)

            let formal = URL(fileURLWithPath: root)
                .appendingPathComponent(relPath.replacingOccurrences(of: "/", with: "/"))
            var fDir: ObjCBool = false
            let formalExists = FileManager.default.fileExists(atPath: formal.path, isDirectory: &fDir)
                && !fDir.boolValue
            let formalMtime = formalExists ? mtimeMillis(formal) : 0
            if formalExists && draftMtime <= formalMtime {
                _ = clearDraftLocked(metaRoot, relPath)
                continue
            }
            out.append([
                "relPath": relPath,
                "work": meta["work"] ?? "",
                "name": meta["name"] ?? "",
                "savedAt": meta["savedAt"] ?? 0,
                "draftMtime": draftMtime,
                "bytes": draftBytes,
                "formalExists": formalExists,
                "formalMtime": formalMtime
            ])
        }
        out.sort { int64($0["draftMtime"]) > int64($1["draftMtime"]) }
        return ["ok": true, "root": root, "drafts": out]
    }

    // MARK: - 校对缓存

    func proofSave(root: String, payload: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let relObj = payload["relPath"]
        let rel = (relObj as? String)?.trimmingJava() ?? ""
        if rel.isEmpty { return fail("BadRequest: 缺 relPath") }

        var items: [Any] = []
        if let raw = payload["items"] as? [Any] {
            for it in raw {
                if items.count >= Self.proofItemsMax { break }
                items.append(it)
            }
        }
        var rec: [String: Any] = [:]
        rec["relPath"] = rel
        rec["at"] = nowMillis()
        rec["docHash"] = (payload["docHash"] as? String) ?? ""
        rec["requestId"] = (payload["requestId"] as? String) ?? ""
        rec["items"] = items

        let dir = dataDir.appendingPathComponent("proofread")
        do {
            try mkdirs(dir)
            try writeWhole(dir.appendingPathComponent(
                Self.proofCacheKey(forRoot: root, relPath: rel) + ".json"),
                text: jsonStringify(rec))
            proofPrune()
            return ["ok": true, "count": Int64(items.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func proofLoad(root: String, relPath: String?) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let rel = (relPath ?? "").trimmingJava()
        if rel.isEmpty { return fail("BadRequest: 缺 relPath") }
        let f = dataDir.appendingPathComponent("proofread")
            .appendingPathComponent(Self.proofCacheKey(forRoot: root, relPath: rel) + ".json")
        var report: Any = NSNull()
        if let text = try? readText(f),
           let parsed = try? jsonParse(text),
           let map = parsed as? [String: Any],
           map["items"] is [Any] {
            report = map
        }
        return ["ok": true, "report": report]
    }

    // MARK: - 创作教练「固定到记录板」（对齐 PC main.js：按文档隔离、不进工作区）

    static let coachPinMax = 200       // 目录下最多保留的文档文件数
    static let coachPinFileMax = 200   // 单文档最多保留条数
    static let coachChatFileMax = 50   // 教练对话最多保留的文档数（对齐 session-cache-core COACH_DOCS_MAX）

    private func coachPinDir() -> URL { dataDir.appendingPathComponent("coach-pins") }
    private func coachChatDir() -> URL { dataDir.appendingPathComponent("coach-chat") }

    func coachPinSave(root: String, payload: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let rel = (payload["relPath"] as? String)?.trimmingJava() ?? ""
        if rel.isEmpty { return fail("BadRequest: 缺 relPath") }
        let text = (payload["text"] as? String)?.trimmingJava() ?? ""
        if text.isEmpty { return fail("BadRequest: 固定内容为空") }

        let file = coachPinDir().appendingPathComponent(
            Self.proofCacheKey(forRoot: root, relPath: rel) + ".json")
        var pins: [Any] = []
        if let raw = try? readText(file),
           let parsed = try? jsonParse(raw),
           let map = parsed as? [String: Any],
           let old = map["pins"] as? [Any] {
            pins = old
        }
        let id = (payload["id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            ?? "pin-\(nowMillis())"
        var pinnedAt = nowMillis()
        if let n = payload["pinnedAt"] as? NSNumber { pinnedAt = n.int64Value }
        let pin: [String: Any] = [
            "id": id,
            "relPath": rel,
            "role": (payload["role"] as? String) ?? "assistant",
            "text": text,
            "sessionId": (payload["sessionId"] as? String) ?? "",
            "pinnedAt": pinnedAt,
        ]
        pins.append(pin)
        if pins.count > Self.coachPinFileMax {
            pins = Array(pins.suffix(Self.coachPinFileMax))
        }
        do {
            let record: [String: Any] = ["relPath": rel, "pins": pins]
            try writeWhole(file, text: try jsonStringify(record))
            pruneDir(coachPinDir(), max: Self.coachPinMax)
            return ["ok": true, "count": Int64(pins.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func coachPinLoad(root: String, relPath: String?) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let rel = (relPath ?? "").trimmingJava()
        if rel.isEmpty { return fail("BadRequest: 缺 relPath") }
        let file = coachPinDir().appendingPathComponent(
            Self.proofCacheKey(forRoot: root, relPath: rel) + ".json")
        var pins: [Any] = []
        if let raw = try? readText(file),
           let parsed = try? jsonParse(raw),
           let map = parsed as? [String: Any],
           let list = map["pins"] as? [Any] {
            pins = list
        }
        return ["ok": true, "pins": pins]
    }

    // MARK: - 教练对话按文档持久化（对齐 PC session-cache-idb 的 coach store）

    func coachChatSave(_ envelope: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let key = (envelope["key"] as? String)?.trimmingJava() ?? ""
        if key.isEmpty { return fail("BadRequest: 缺 key") }
        guard envelope["messages"] is [Any] else { return fail("BadRequest: 缺 messages") }
        guard let array = envelope["messages"] as? [Any], !array.isEmpty else {
            return fail("BadRequest: messages 为空")
        }
        let file = coachChatDir().appendingPathComponent(
            String(Self.sha1Hex(key).prefix(40)) + ".json")
        do {
            try writeWhole(file, text: try jsonStringify(envelope))
            pruneDir(coachChatDir(), max: Self.coachChatFileMax)
            return ["ok": true]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func coachChatLoad(_ key: String) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let k = key.trimmingJava()
        if k.isEmpty { return fail("BadRequest: 缺 key") }
        let file = coachChatDir().appendingPathComponent(
            String(Self.sha1Hex(k).prefix(40)) + ".json")
        var envelope: Any = NSNull()
        if let raw = try? readText(file),
           let parsed = try? jsonParse(raw),
           let map = parsed as? [String: Any],
           (map["key"] as? String) == k {
            envelope = map
        }
        return ["ok": true, "envelope": envelope]
    }

    /// 目录级 LRU 剪枝：按 mtime 升序删最旧，保留 max 个文件（与 proofPrune 同口径）。
    private func pruneDir(_ dir: URL, max: Int) {
        let files = ((try? FileManager.default.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasSuffix(".json") }
        if files.count <= max { return }
        let sorted = files.sorted { mtimeMillis($0) < mtimeMillis($1) }
        for f in sorted.prefix(files.count - max) { tryDelete(f) }
    }

    // MARK: - baseline / last-session

    func readBaseline() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let f = dataDir.appendingPathComponent("sync").appendingPathComponent("baseline.json")
        var parsed: Any?
        if let text = try? readText(f), let p = try? jsonParse(text) {
            parsed = (p as? [String: Any]) != nil ? p : nil
        }
        let baseline: [String: Any]
        if let m = parsed as? [String: Any] {
            baseline = m
        } else {
            baseline = ["version": Int64(1), "items": [String: Any]()]
        }
        return ["ok": true, "baseline": baseline]
    }

    func writeBaseline(_ map: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let f = dataDir.appendingPathComponent("sync").appendingPathComponent("baseline.json")
        do {
            try mkdirs(f.deletingLastPathComponent())
            let bytes = Data(try jsonStringify(map).utf8)
            try atomicWrite(f, bytes)
            return ["ok": true, "bytes": Int64(bytes.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    // §8 离线待办队列（与 PC main.js wc:sync-pending-ops* 同口径）：**只做 IO、不做逻辑**——
    // 归并/去重/重放全在渲染层（writing.js drainSyncPendingOps），这里只整体读写
    // `sync/pending-ops.json`。缺文件/坏 JSON 宽容回空数组（同 PC readSyncPendingOps），
    // 绝不让渲染层报错；补上后 iPad 的待推远端动作跨重启不再丢。
    func readPendingOps() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let f = dataDir.appendingPathComponent("sync").appendingPathComponent("pending-ops.json")
        var ops: [Any] = []
        if let text = try? readText(f), let p = try? jsonParse(text), let arr = p as? [Any] {
            ops = arr
        }
        return ["ok": true, "ops": ops]
    }

    func writePendingOps(_ raw: Any?) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        guard let ops = raw as? [Any] else {
            return fail("BadRequest: pending-ops 必须是数组")
        }
        let f = dataDir.appendingPathComponent("sync").appendingPathComponent("pending-ops.json")
        do {
            try mkdirs(f.deletingLastPathComponent())
            let bytes = Data(try jsonStringify(ops).utf8)
            try atomicWrite(f, bytes)
            return ["ok": true, "bytes": Int64(bytes.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func writeLastSession(_ rec: [String: Any]) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let f = dataDir.appendingPathComponent("last-session.json")
        do {
            try mkdirs(f.deletingLastPathComponent())
            let bytes = Data(try jsonStringify(rec).utf8)
            try atomicWrite(f, bytes)
            return ["ok": true, "bytes": Int64(bytes.count)]
        } catch {
            return fail(error.localizedDescription)
        }
    }

    func readLastSession() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let f = dataDir.appendingPathComponent("last-session.json")
        var record: Any = NSNull()
        if let text = try? readText(f),
           let parsed = try? jsonParse(text),
           let map = parsed as? [String: Any] {
            record = map
        }
        return ["ok": true, "record": record]
    }

    // MARK: - 哈希（静态纯函数）

    static func hash12(_ text: String?) -> String {
        String(sha1Hex(text ?? "").prefix(12))
    }

    static func draftKeyFor(root: String, relPath: String) -> String {
        String(sha1Hex(stringOf(root) + "\n" + stringOf(relPath)).prefix(24))
    }

    static func proofCacheKey(forRoot root: String, relPath: String) -> String {
        String(sha1Hex(stringOf(root) + "|" + stringOf(relPath)).prefix(40))
    }

    static func sha1Hex(_ input: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - 配置归一化

    private struct DraftLimits {
        let maxFiles: Int64
        let maxBytes: Int64
        let maxTotalBytes: Int64
    }

    private func draftsLimits(_ cfg: [String: Any]) -> DraftLimits {
        let d = asMap(cfg["drafts"])
        return DraftLimits(
            maxFiles: clampLong(d["maxFiles"], 1, 10000, 200),
            maxBytes: clampLong(d["maxBytes"], 1024, 256 * 1024 * 1024, 5 * 1024 * 1024),
            maxTotalBytes: clampLong(d["maxTotalBytes"], 1024 * 1024,
                                     4 * 1024 * 1024 * 1024, 128 * 1024 * 1024)
        )
    }

    private func mergePomodoro(_ prevObj: Any?, _ patchObj: Any?) -> [String: Any] {
        var merged = asMap(prevObj)
        if let patch = patchObj as? [String: Any] {
            for (k, v) in patch { merged[k] = v }
        }
        return [
            "focusMin": clampLong(merged["focusMin"], 1, 180, 25),
            "breakMin": clampLong(merged["breakMin"], 1, 60, 5),
            "autoNext": !Self.falseBool(merged["autoNext"])
        ]
    }

    private func mergeDrafts(_ prevObj: Any?, _ patchObj: Any?) -> [String: Any] {
        let prev = asMap(prevObj)
        let patch = asMap(patchObj)
        let old = draftsLimits(prev)
        let maxFiles = patch["maxFiles"] != nil
            ? clampLong(patch["maxFiles"], 1, 10000, 1) : old.maxFiles
        let maxBytes = patch["maxBytes"] != nil
            ? clampLong(patch["maxBytes"], 1024, 256 * 1024 * 1024, 1024)
            : old.maxBytes
        let maxTotal = patch["maxTotalBytes"] != nil
            ? clampLong(patch["maxTotalBytes"], 1024 * 1024,
                        4 * 1024 * 1024 * 1024, 1024 * 1024) : old.maxTotalBytes
        let notify: Bool
        if patch["notifyOnStartup"] != nil {
            notify = !Self.falseBool(patch["notifyOnStartup"])
        } else {
            notify = !Self.falseBool(prev["notifyOnStartup"])
        }
        return ["maxFiles": maxFiles, "maxBytes": maxBytes,
                "maxTotalBytes": maxTotal, "notifyOnStartup": notify]
    }

    private func settingsConfig(_ cfg: [String: Any]) -> [String: Any] {
        var s: [String: Any] = [:]
        s["autosave"] = ["debounceMs": clampLong(asMap(cfg["autosave"])["debounceMs"],
                                                 200, 10000, 1000)]
        let dl = draftsLimits(cfg)
        s["drafts"] = [
            "maxFiles": dl.maxFiles,
            "maxBytes": dl.maxBytes,
            "maxTotalBytes": dl.maxTotalBytes,
            "notifyOnStartup": !Self.falseBool(asMap(cfg["drafts"])["notifyOnStartup"])
        ]
        let theme = cfg["theme"]
        s["theme"] = (theme as? String).map { ["auto", "light", "dark"].contains($0) ? $0 : "auto" }
            ?? "auto"
        let pg = asMap(cfg["general"])
        s["general"] = [
            "autoStart": Self.strictBool(pg["autoStart"]),
            "tray": !Self.falseBool(pg["tray"])
        ]
        let sendRaw = asMap(cfg["send"])["intents"]
        s["send"] = ["intents": sendRaw == nil ? type(of: self).defaultIntents
                                          : normalizeIntentList(sendRaw)]
        s["editor"] = normalizedKnownEditor(asMap(cfg["editor"]))
        s["preview"] = normalizedKnownPreview(asMap(cfg["preview"]))

        let pr = asMap(cfg["remote"])
        let gwStr = (pr["gateway"] as? String)?.trimmingJava() ?? ""
        s["remote"] = [
            "mode": (pr["mode"] as? String == "manual") ? "manual" : "auto",
            "gateway": Self.gatewayPattern.hasMatch(gwStr) ? gwStr : "",
            "port": clampLong(pr["port"], 1024, 65535, Self.defaultPort)
        ]
        return s
    }

    private func normalizedKnownEditor(_ e: [String: Any]) -> [String: Any] {
        var out = e
        out["fontSize"] = clampFontSize(e["fontSize"])
        let family = e["fontFamily"] as? String
        out["fontFamily"] = ["kai", "mono", "serif", "sans", "dsh"].contains(family) ? family : "kai"
        out["lineHeight"] = clampOptionalDouble(e["lineHeight"], 1.4, 2.4, digits: 2)
        out["letterSpacing"] = clampOptionalDouble(e["letterSpacing"], 0, 0.1, digits: 3)
        out["measure"] = clampOptionalLong(e["measure"], 20, 48)
        let preset = e["colorPreset"] as? String
        out["colorPreset"] = ["default", "sepia", "green"].contains(preset) ? preset : "default"
        return out
    }

    private func normalizedKnownPreview(_ p: [String: Any]) -> [String: Any] {
        var out = p
        out["fontSize"] = clampFontSize(p["fontSize"])
        out["lineHeight"] = clampOptionalDouble(p["lineHeight"], 1.4, 2.4, digits: 2)
        let family = p["fontFamily"] as? String
        out["fontFamily"] = ["auto", "mono", "serif", "sans"].contains(family) ? family : "auto"
        out["paraSpacing"] = normalizeParaSpacing(p["paraSpacing"])
        out["indent"] = clampLong(p["indent"], 0, 2, 0)
        return out
    }

    private func normalizeParaSpacing(_ v: Any?) -> Any {
        guard let v = v else { return "auto" }
        if let s = v as? String {
            if s.isEmpty || s == "auto" { return "auto" }
            let n = toDouble(s)
            if !n.isFinite || n < 0 { return "auto" }
            return round(Swift.min(2, n), digits: 2)
        }
        if v is NSNumber {
            let n = toDouble(v)
            if !n.isFinite || n < 0 { return "auto" }
            return round(Swift.min(2, n), digits: 2)
        }
        return "auto"
    }

    private func normalizeProofread(_ raw: Any?) -> [String: Any] {
        let o = asMap(raw)
        let s = (o["sessionId"] as? String)?.trimmingJava() ?? ""
        let valid = Self.sessionPattern.hasMatch(s) ? s : ""
        return ["sessionId": valid]
    }

    // MARK: - 创作教练四权限 → 会话挂牌（2026-11-13 P3，对齐 PC coach-role.js normalizeConfig）
    // 四身份 + 默认会话；每个 sessionId 复用 sessionPattern 校验，非法/空白回落空串（= 单会话挂牌）。
    // 只做白名单清洗，不创建/归档/删除会话；未知键一律剔除。
    private static let coachRoleIds = ["reader", "editor", "discussor", "instructor"]

    private func normalizeCoachRole(_ raw: Any?) -> [String: Any] {
        let o = asMap(raw)
        func clean(_ v: Any?) -> String {
            let s = (v as? String)?.trimmingJava() ?? ""
            return Self.sessionPattern.hasMatch(s) ? s : ""
        }
        var sessions: [String: Any] = [:]
        let rawSessions = asMap(o["sessions"])
        for role in Self.coachRoleIds {
            let sid = clean(rawSessions[role])
            if !sid.isEmpty { sessions[role] = sid }
        }
        return [
            "defaultSessionId": clean(o["defaultSessionId"]),
            "sessions": sessions
        ]
    }

    private func normalizeWritingPrefs(_ raw: [String: Any]?) -> [String: Any] {
        let goalNumber = raw.map { toDouble($0["dailyGoal"]) } ?? .nan
        let dailyGoal: Int64 = goalNumber.isFinite
            ? Swift.min(100000, Swift.max(0, Int64((goalNumber).rounded())))
            : Self.defaultDailyGoal
        let enabled = raw?["reminderEnabled"]
        let time = raw?["reminderTime"] as? String
        return [
            "dailyGoal": dailyGoal,
            "reminderEnabled": enabled == nil ? true : Self.strictBool(enabled),
            "reminderTime": (time.map { Self.reminderTimePattern.hasMatch($0) } ?? false)
                ? time! : Self.defaultReminderTime
        ]
    }

    private func mergeWritingPrefs(_ prevObj: Any?, _ patchObj: Any?) -> [String: Any] {
        let prev = asMap(prevObj)
        let patch = asMap(patchObj)
        var out = normalizeWritingPrefs(prev)
        if patch["dailyGoal"] != nil {
            let n = toDouble(patch["dailyGoal"])
            if n.isFinite {
                out["dailyGoal"] = Swift.min(100000, Swift.max(0, Int64(n.rounded())))
            }
        }
        if patch["reminderEnabled"] != nil {
            out["reminderEnabled"] = Self.strictBool(patch["reminderEnabled"])
        }
        if let t = patch["reminderTime"] as? String, Self.reminderTimePattern.hasMatch(t) {
            out["reminderTime"] = t
        }
        return out
    }

    // MARK: - 记录板（笔记/待办/预览缓存，按 relPath 双层映射，对齐 PC main.js mergeBoard）

    /// 记录板上限（逐字对齐 PC main.js 常量）。
    /// 单条笔记文本最多 2 万字；单篇文档待办最多 200 条；单条待办文本最多 500 字。
    private static let boardNoteMax = 20_000
    private static let boardTodoMax = 200
    private static let boardTodoTextMax = 500
    private static let boardTabs: Set<String> = ["notes", "todos", "proof", "preview"]

    /// 整板归一化（对齐 PC normalizeBoard）：顶层四槽 version/activeTab/notes/todos/previewCache，
    /// notes/todos/previewCache 均为「relPath → 值」的字典，非对象入参归一为空板。
    private func normalizeBoard(_ raw: Any?) -> [String: Any] {
        let o = asMap(raw)
        let tab = o["activeTab"] as? String
        return [
            "version": Int64(1),
            "activeTab": tab.map { Self.boardTabs.contains($0) ? $0 : "notes" } ?? "notes",
            "notes": asMap(o["notes"]),
            "todos": asMap(o["todos"]),
            "previewCache": asMap(o["previewCache"])
        ]
    }

    /// 笔记单条值（对齐 PC sanitizeBoardNote）：`{text, updatedAt}`；text 截断 2 万字，
    /// 非字符串 text 或坏 rel 键返回 nil（调用方丢弃该条）。
    private func sanitizeBoardNote(rel: String, _ v: Any?) -> [String: Any]? {
        let o = asMap(v)
        guard let text = o["text"] as? String, !rel.isEmpty else { return nil }
        let ts = toDouble(o["updatedAt"])
        let cut = text.count > Self.boardNoteMax ? String(text.prefix(Self.boardNoteMax)) : text
        return ["text": cut, "updatedAt": ts.isFinite ? ts : Double(nowMillis())]
    }

    /// 待办单条（对齐 PC sanitizeBoardTodo）：`{id,text,done,createdAt,updatedAt}`；
    /// id/text 缺一则丢弃；text 截断 500 字。
    private func sanitizeBoardTodo(_ v: Any?) -> [String: Any]? {
        let o = asMap(v)
        guard let id = o["id"] as? String, !id.isEmpty, let text = o["text"] as? String else {
            return nil
        }
        let c = toDouble(o["createdAt"])
        let u = toDouble(o["updatedAt"])
        let now = Double(nowMillis())
        let cut = text.count > Self.boardTodoTextMax ? String(text.prefix(Self.boardTodoTextMax)) : text
        return [
            "id": id,
            "text": cut,
            "done": Self.strictBool(o["done"]),
            "createdAt": c.isFinite ? c : now,
            "updatedAt": u.isFinite ? u : now
        ]
    }

    /// 把 patch.board 合并进现值并归一化（对齐 PC mergeBoard）。
    /// 🔴 notes/todos 按顶级键（relPath）粒度合并：一次 patch 只含当前文档一条，
    /// 绝不覆盖其它文档；值再按单条规则校验，待办单文档最多 200 条。
    private func mergeBoard(_ prevObj: Any?, _ patchObj: Any?) -> [String: Any] {
        let prev = normalizeBoard(prevObj)
        let p = asMap(patchObj)

        var notes = asMap(prev["notes"])
        let pn = asMap(p["notes"])
        for (rel, val) in pn {
            let key = rel.trimmingJava()
            if let n = sanitizeBoardNote(rel: key, val) { notes[key] = n }
        }

        var todos = asMap(prev["todos"])
        let pt = asMap(p["todos"])
        for (rel, val) in pt {
            let key = rel.trimmingJava()
            guard !key.isEmpty, let arr = val as? [Any] else { continue }
            var list: [[String: Any]] = []
            for item in arr {
                if let t = sanitizeBoardTodo(item) { list.append(t) }
                if list.count >= Self.boardTodoMax { break }
            }
            todos[key] = list
        }

        // previewCache 直接按顶级键并入（与 PC Object.assign 同口径，不逐项校验）。
        var previewCache = asMap(prev["previewCache"])
        for (k, v) in asMap(p["previewCache"]) { previewCache[k] = v }

        let prevTab = (prev["activeTab"] as? String) ?? "notes"
        let activeTab: String
        if let t = p["activeTab"] as? String, Self.boardTabs.contains(t) {
            activeTab = t
        } else {
            activeTab = prevTab
        }

        return [
            "version": Int64(1),
            "activeTab": activeTab,
            "notes": notes,
            "todos": todos,
            "previewCache": previewCache
        ]
    }

    private func normalizeIntentList(_ v: Any?) -> [String] {
        let items: [Any]
        if let strs = v as? [String] {
            items = strs
        } else if let arr = v as? [Any] {
            items = arr
        } else if let s = v as? String {
            return parseIntents(s)
        } else {
            return []
        }
        var joined = ""
        for o in items { joined += normalizeIntent(o) + "\n" }
        return parseIntents(joined)
    }

    private func normalizeIntent(_ v: Any?) -> String {
        // 逐字对齐 Java：replaceAll("[\\r\\n]+", " ")——连续换行折叠成一个空格
        // （不能拆成三次单字符替换，否则 "\r\n\r\n" 会变成两个空格而蓝本是一个）
        let collapsed = Self.stringOf(v).replacingOccurrences(
            of: #"[\r\n]+"#, with: " ", options: .regularExpression)
        let s = collapsed.trimmingJava()
        return s.count > 40 ? String(s.prefix(40)) : s
    }

    private func parseIntents(_ text: String) -> [String] {
        let s = text.count > 2000 ? String(text.prefix(2000)) : text
        var out: [String] = []
        for line in s.components(separatedBy: "\n") {
            let v = normalizeIntent(line)
            if v.isEmpty || out.contains(v) { continue }
            out.append(v)
            if out.count >= 20 { break }
        }
        return out
    }

    // MARK: - 剪枝

    private func pruneDrafts(_ limits: DraftLimits) {
        let dir = dataDir.appendingPathComponent("drafts")
        let files = ((try? FileManager.default.contentsOfDirectory(at: dir,
                                                                   includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasSuffix(".md") }
        if files.isEmpty { return }
        let sorted = files.sorted { mtimeMillis($0) < mtimeMillis($1) }
        var total: Int64 = 0
        for f in sorted {
            total += Int64((try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        if Int64(sorted.count) <= limits.maxFiles && total <= limits.maxTotalBytes { return }

        var n = sorted.count
        var sum = total
        var over = 0
        while n > 1 && over < sorted.count
                && (Int64(n) > limits.maxFiles || sum > limits.maxTotalBytes) {
            sum -= Int64((try? sorted[over].resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            n -= 1
            over += 1
        }
        for i in 0..<over {
            let old = sorted[i]
            tryDelete(old)
            let jsonPath = old.path.replacingOccurrences(of: ".md$", with: ".json",
                                                         options: .regularExpression)
            tryDelete(URL(fileURLWithPath: jsonPath))
        }
    }

    private func proofPrune() {
        let dir = dataDir.appendingPathComponent("proofread")
        let files = ((try? FileManager.default.contentsOfDirectory(at: dir,
                                                                   includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasSuffix(".json") }
        if files.count <= Self.proofCacheMax { return }
        let sorted = files.sorted { mtimeMillis($0) < mtimeMillis($1) }
        let removeCount = sorted.count - Self.proofCacheMax
        for i in 0..<removeCount { tryDelete(sorted[i]) }
    }

    private func tryDelete(_ f: URL) {
        try? FileManager.default.removeItem(at: f)
    }

    // MARK: - 数值工具

    private func clampLong(_ v: Any?, _ lo: Int64, _ hi: Int64, _ dflt: Int64) -> Int64 {
        let n = toDouble(v)
        guard n.isFinite else { return dflt }
        return Swift.min(hi, Swift.max(lo, Int64(n.rounded())))
    }

    private func clampDouble(_ v: Any?, _ lo: Double, _ hi: Double, _ dflt: Double) -> Double {
        let n = toDouble(v)
        guard n.isFinite else { return dflt }
        return Swift.min(hi, Swift.max(lo, n))
    }

    private func clampFontSize(_ v: Any?) -> Int64 {
        let n = toDouble(v)
        guard n.isFinite, n > 0 else { return 0 }
        return Swift.min(32, Swift.max(10, Int64(n.rounded())))
    }

    private func clampOptionalDouble(_ v: Any?, _ lo: Double, _ hi: Double, digits: Int) -> Double {
        let n = toDouble(v)
        guard n.isFinite, n > 0 else { return 0 }
        return round(Swift.min(hi, Swift.max(lo, n)), digits: digits)
    }

    private func clampOptionalLong(_ v: Any?, _ lo: Int64, _ hi: Int64) -> Int64 {
        let n = toDouble(v)
        guard n.isFinite, n > 0 else { return 0 }
        return Swift.min(hi, Swift.max(lo, Int64(n.rounded())))
    }

    private func toDouble(_ v: Any?) -> Double {
        if let n = v as? NSNumber {
            return CFNumberIsFloatType(n as CFNumber) ? n.doubleValue : Double(n.int64Value)
        }
        if let s = v as? String {
            return Double(s.trimmingJava()) ?? .nan
        }
        return .nan
    }

    private func round(_ n: Double, digits: Int) -> Double {
        let f = pow(10.0, Double(digits))
        return (n * f).rounded() / f
    }

    private static func strictBool(_ v: Any?) -> Bool {
        (v as? Bool) == true
    }

    private static func falseBool(_ v: Any?) -> Bool {
        (v as? Bool) == false
    }

    // MARK: - 基础工具

    private func asMap(_ o: Any?) -> [String: Any] {
        guard let m = o as? [String: Any] else { return [:] }
        return m
    }

    private static func stringOf(_ o: Any?) -> String {
        if let s = o as? String { return s }
        if let o = o { return String(describing: o) }
        return ""
    }

    private func int64(_ o: Any?) -> Int64 {
        (o as? NSNumber)?.int64Value ?? 0
    }

    private func deepCopy(_ m: [String: Any]) -> [String: Any] {
        guard let data = try? JSONSerialization.data(withJSONObject: m, options: [.fragmentsAllowed]),
              let copy = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return m
        }
        return copy
    }

    private func fail(_ error: String) -> [String: Any] {
        ["ok": false, "error": error]
    }

    private func safeRelPath(_ relPath: String) -> Bool {
        if relPath.isEmpty { return false }
        let segs = relPath.replacingOccurrences(of: "\\", with: "/")
            .components(separatedBy: "/")
        return !segs.contains { $0.isEmpty || $0 == "." || $0 == ".." }
    }

    private func clearDraftLocked(_ root: String, _ relPath: String) -> [String: Any] {
        let key = Self.draftKeyFor(root: root, relPath: relPath)
        let dir = dataDir.appendingPathComponent("drafts")
        var cleared: Int64 = 0
        for name in [key + ".md", key + ".json"] {
            let f = dir.appendingPathComponent(name)
            if FileManager.default.fileExists(atPath: f.path) {
                do { try FileManager.default.removeItem(at: f); cleared += 1 } catch { }
            }
        }
        return ["ok": true, "cleared": cleared]
    }

    // MARK: - 配置 IO

    private func readConfig() -> [String: Any] {
        let f = dataDir.appendingPathComponent("config.json")
        if let text = try? readText(f),
           let parsed = try? jsonParse(text),
           let m = parsed as? [String: Any] {
            return m
        }
        return [:]
    }

    private func writeConfig(_ cfg: [String: Any]) throws {
        let f = dataDir.appendingPathComponent("config.json")
        try mkdirs(f.deletingLastPathComponent())
        try writeWhole(f, text: try jsonStringify(cfg))
    }

    // MARK: - JSON / IO

    private func jsonParse(_ text: String) throws -> Any {
        let data = Data(text.utf8)
        let obj = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return obj
    }

    private func jsonStringify(_ v: Any) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed])
        return String(decoding: data, as: UTF8.self)
    }

    private func mkdirs(_ d: URL) throws {
        if !FileManager.default.fileExists(atPath: d.path) {
            do {
                try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
            } catch {
                throw PathGuard.bad("目录创建失败: \(d.path)")
            }
        }
    }

    private func writeWhole(_ f: URL, text: String) throws {
        try atomicWrite(f, Data(text.utf8))
    }

    private func atomicWrite(_ target: URL, _ bytes: Data) throws {
        try mkdirs(target.deletingLastPathComponent())
        tmpSeq += 1
        let tmp = target.deletingLastPathComponent()
            .appendingPathComponent(target.lastPathComponent + ".tmp-\(tmpSeq)")
        do {
            try bytes.write(to: tmp, options: .atomic)
            if FileManager.default.fileExists(atPath: target.path) {
                try FileManager.default.removeItem(at: target)
            }
            try FileManager.default.moveItem(at: tmp, to: target)
        } catch {
            do {
                try bytes.write(to: target, options: .atomic)
                try? FileManager.default.removeItem(at: tmp)
            } catch {
                throw PathGuard.bad("写入失败: \(error.localizedDescription)")
            }
        }
    }

    private func readText(_ f: URL) throws -> String {
        let raw: Data
        do {
            raw = try Data(contentsOf: f)
        } catch {
            throw PathGuard.bad("读取失败: \(error.localizedDescription)")
        }
        var s = String(decoding: raw, as: UTF8.self)
        if s.first == "\u{FEFF}" { s.removeFirst() }
        return s
    }

    private func mtimeMillis(_ u: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: u.path),
              let date = attrs[.modificationDate] as? Date else { return 0 }
        return Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    private func nowMillis() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }
}

private extension String {
    func trimmingJava() -> String {
        var scalars = Substring(self).unicodeScalars
        while let first = scalars.first, first.value <= 0x20 { scalars.removeFirst() }
        while let last = scalars.last, last.value <= 0x20 { scalars.removeLast() }
        return String(scalars)
    }
}

private extension NSRegularExpression {
    func hasMatch(_ s: String) -> Bool {
        firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }
}
