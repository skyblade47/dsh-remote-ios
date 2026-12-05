import XCTest
@testable import DSHRemote

final class BridgeDispatcherTests: XCTestCase {

    var root: URL!
    var dispatcher: BridgeDispatcher!
    var container: URL!
    var multi: BridgeDispatcher!
    var pomoFile: URL { root.appendingPathComponent("番茄钟记录.md") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("BridgeTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        dispatcher = try BridgeDispatcher(dataDir: root.appendingPathComponent("data"),
                                          workspaceRoot: root,
                                          appVersion: "0.1.0-test",
                                          now: { Date(timeIntervalSince1970: 1_790_000_000) })
        container = root.appendingPathComponent("wsbox", isDirectory: true)
        multi = try BridgeDispatcher(dataDir: root.appendingPathComponent("mdata"),
                                     workspaceRoot: container,
                                     multiWorkspace: true,
                                     appVersion: "0.1.0-test",
                                     now: { Date(timeIntervalSince1970: 1_790_000_000) })
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
        try super.tearDownWithError()
    }

    @discardableResult
    func call(_ method: String, _ args: [Any] = []) -> [String: Any] {
        dispatcher.dispatch(method, args: args)
    }

    func callJson(_ method: String, _ argsJson: String) -> [String: Any] {
        dispatcher.dispatch(method, argsJson: argsJson)
    }

    /// createRoot 第二参（parentDir）置空实参：与桥侧「未传/传 null」等价，
    /// 显式包装为 Any，消除 nil 字面量进 [Any] 的隐式可选包装警告。
    var nullParent: Any { Optional<String>.none as Any }

    // MARK: - getState

    func testGetStateOverridesSandboxAndPlatform() {
        let s = call("getState")
        XCTAssertEqual(s["ok"] as? Bool, true)
        XCTAssertEqual(s["platform"] as? String, "ipad")
        XCTAssertEqual(s["root"] as? String, root.path)
        XCTAssertEqual(s["rootExists"] as? Bool, true)
        XCTAssertEqual(s["appVersion"] as? String, "0.1.0-test")
        XCTAssertEqual(s["settings"] == nil, false)
    }

    // MARK: - 工作区写入 + outbox 自动入队

    func testWriteDocEnqueuesOutbox() {
        let r = call("writeDoc", ["作品A/第一章.md", "正文"])
        XCTAssertEqual(r["ok"] as? Bool, true)
        let box = call("outboxList")
        let items = box["entries"] as? [[String: Any]]
        XCTAssertEqual(items?.count, 1)
        XCTAssertEqual(items?[0]["relPath"] as? String, "作品A/第一章.md")
    }

    func testWriteDocSyncAlsoEnqueues() {
        XCTAssertEqual(call("writeDocSync", ["a.md", "x"])["ok"] as? Bool, true)
        XCTAssertEqual(call("outboxList")["entries"] == nil, false)
        XCTAssertEqual((call("outboxList")["entries"] as? [[String: Any]])?.count, 1)
    }

    func testWriteDocFailureDoesNotEnqueue() {
        let r = call("writeDoc", ["/绝对.md", "x"])
        XCTAssertEqual(r["ok"] as? Bool, false)
        XCTAssertEqual((call("outboxList")["entries"] as? [[String: Any]])?.count, 0)
    }

    func testOutboxRemove() {
        call("writeDoc", ["a.md", "x"])
        XCTAssertEqual(call("outboxRemove", ["a.md"])["ok"] as? Bool, true)
        XCTAssertEqual((call("outboxList")["entries"] as? [[String: Any]])?.count, 0)
    }

    // MARK: - 工作区只读方法透传

    func testWorkspaceRoundTripThroughDispatcher() {
        XCTAssertEqual(call("createWork", ["作品B"])["ok"] as? Bool, true)
        XCTAssertEqual(call("createDoc", ["作品B", "第二章"])["ok"] as? Bool, true)
        let ws = call("listWorkspace")
        XCTAssertEqual(ws["ok"] as? Bool, true)
        let read = call("readDoc", ["作品B/第二章.md"])
        XCTAssertEqual(read["ok"] as? Bool, true)
    }

    // MARK: - 草稿经沙盒 root

    func testDraftUsesSandboxRootAndRoundTrips() {
        let w = call("writeDraft", ["作品A/x.md", "草稿内容"])
        XCTAssertEqual(w["ok"] as? Bool, true)
        let r = call("readDraft", ["作品A/x.md"])
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertTrue((r["content"] as? String ?? "").contains("草稿内容"))
        XCTAssertEqual(call("clearDraft", ["作品A/x.md"])["ok"] as? Bool, true)
    }

    func testDraftsUsageAndPending() {
        XCTAssertEqual(call("draftsUsage")["ok"] as? Bool, true)
        XCTAssertEqual(call("listPendingDrafts")["ok"] as? Bool, true)
    }

    // MARK: - 配置 / 会话 / 校对 / 基线

    func testSaveConfigAndProofAndBaseline() {
        XCTAssertEqual(call("saveConfig", [["pomodoro": ["focusMin": 500]]])["ok"] as? Bool,
                       true)
        XCTAssertEqual((call("getState")["pomodoro"] as? [String: Any])?["focusMin"] as? Int64,
                       180)
        XCTAssertEqual(call("proofSave", [["relPath": "a.md", "items": []]])["ok"] as? Bool,
                       true)
        XCTAssertEqual(call("proofLoad", ["a.md"])["ok"] as? Bool, true)
        XCTAssertEqual(call("getLastSession")["ok"] as? Bool, true)
        XCTAssertEqual(call("syncBaseline")["ok"] as? Bool, true)
        XCTAssertEqual(call("syncBaselineSet", [["version": 1, "items": [:]]])["ok"] as? Bool,
                       true)
    }

    // MARK: - hash12

    func testHash12Bridge() {
        let r = call("hash12", ["abc"])
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual(r["hash"] as? String, "a9993e364706")
        let empty = call("hash12", [])
        XCTAssertEqual(empty["hash"] as? String, "da39a3ee5e6b")
    }

    // MARK: - appendPomodoro

    func testAppendPomodoroWritesFirstLine() throws {
        let r = call("appendPomodoro", [["focusMin": 25, "doc": "第一章"]])
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual(r["line"] as? Int64, 1)
        XCTAssertEqual(r["file"] as? String, pomoFile.path)
        let text = try String(contentsOf: pomoFile, encoding: .utf8)
        XCTAssertTrue(text.hasPrefix("1. "))
        XCTAssertTrue(text.contains("· 专注 25 分钟 · 第一章"))
        XCTAssertTrue(text.hasSuffix("\n"))
    }

    func testAppendPomodoroDefaultsFocusAndNoDoc() throws {
        call("appendPomodoro", [[:]])
        let text = try String(contentsOf: pomoFile, encoding: .utf8)
        XCTAssertTrue(text.contains("· 专注 25 分钟"))
        XCTAssertFalse(text.contains("· 专注 25 分钟 ·"))
    }

    func testAppendPomodoroIncrementsLines() {
        call("appendPomodoro", [[:]])
        let r2 = call("appendPomodoro", [[:]])
        XCTAssertEqual(r2["line"] as? Int64, 2)
    }

    func testAppendPomodoroRejectsNonMapPayload() {
        let r = call("appendPomodoro", [42])
        XCTAssertEqual(r["ok"] as? Bool, false)
        XCTAssertTrue((r["error"] as? String ?? "").contains("payload 必须是对象"))
    }

    // MARK: - 生命周期 no-op 与 iOS 裁剪方法

    func testLifecycleCallbacksAreOkNoOps() {
        for m in ["reportDirty", "onFlushRequest", "flushDone", "relaunch",
                  "scheduleReminder", "cancelReminder", "getDeviceId",
                  "notifyWriting", "nativeOnline"] {
            let r = call(m)
            XCTAssertEqual(r["ok"] as? Bool, true, "方法 \(m) 应为宽容 no-op")
            XCTAssertNil(r["error"])
        }
    }

    // MARK: - 不支持的目录/导入方法（由 ipad.js 适配层覆盖，原生不做系统选择器）

    func testPickAndImportAreNotSupported() {
        for m in ["pickRoot", "pickDir", "pickImportFiles", "pickImportDir",
                  "importInto", "onImportProgress"] {
            let r = call(m)
            XCTAssertEqual(r["ok"] as? Bool, false, "方法 \(m) 原生应保持 NotSupported")
            XCTAssertTrue((r["error"] as? String ?? "").hasPrefix("NotSupported:"))
        }
    }

    // MARK: - 沙盒内多工作区

    @discardableResult
    func mcall(_ method: String, _ args: [Any] = []) -> [String: Any] {
        multi.dispatch(method, args: args)
    }

    func testMultiWorkspaceStartsWithoutCurrentRoot() {
        let s = mcall("getState")
        XCTAssertEqual(s["ok"] as? Bool, true)
        XCTAssertTrue(s["root"] is NSNull, "首启未选/建工作区时 root 应为 null")
        XCTAssertEqual(s["rootExists"] as? Bool, false)
        let r = mcall("listRoots")
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual(r["container"] as? String, container.path)
        XCTAssertEqual((r["roots"] as? [[String: Any]])?.count, 0)
    }

    func testCreateRootMakesChildUnderContainer() {
        let r = mcall("createRoot", ["小说集", nullParent])
        XCTAssertEqual(r["ok"] as? Bool, true)
        let child = container.appendingPathComponent("小说集", isDirectory: true)
        XCTAssertEqual(r["root"] as? String, child.path)
        XCTAssertNotNil(r["parentSource"] as? String)
        var isDir: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: child.path, isDirectory: &isDir))
        XCTAssertTrue(isDir.boolValue)
        // 创建后即成为当前根
        XCTAssertEqual(mcall("getState")["root"] as? String, child.path)
        // 容器枚举可见
        let list = mcall("listRoots")
        let names = (list["roots"] as? [[String: Any]])?.compactMap { $0["name"] as? String }
        XCTAssertEqual(names, ["小说集"])
    }

    func testCreateRootRejectsDuplicateAndBadName() {
        XCTAssertEqual(mcall("createRoot", ["小说集", nullParent])["ok"] as? Bool, true)
        let dup = mcall("createRoot", ["小说集", nullParent])
        XCTAssertEqual(dup["ok"] as? Bool, false)
        XCTAssertTrue((dup["error"] as? String ?? "").contains("已存在"))
        let bad = mcall("createRoot", ["a/b", nullParent])
        XCTAssertEqual(bad["ok"] as? Bool, false)
        XCTAssertFalse((bad["error"] as? String ?? "").isEmpty)
        // 失败不改变当前根
        XCTAssertEqual(mcall("getState")["root"] as? String,
                       container.appendingPathComponent("小说集").path)
    }

    func testCreateRootIgnoresParentDirInsideSandbox() {
        // iPad 沙盒不接受外部父目录；parentDir 仅作为自由描述，根始终落在容器内
        let r = mcall("createRoot", ["随笔", "/some/host/path"])
        XCTAssertEqual(r["ok"] as? Bool, true)
        XCTAssertEqual(r["root"] as? String,
                       container.appendingPathComponent("随笔").path)
    }

    func testSwitchRootMovesAllIoToNewRoot() throws {
        XCTAssertEqual(mcall("createRoot", ["甲", nullParent])["ok"] as? Bool, true)
        XCTAssertEqual(mcall("writeDoc", ["作品/甲.md", "甲正文"])["ok"] as? Bool, true)
        XCTAssertEqual(mcall("writeDraft", ["作品/甲.md", "甲草稿"])["ok"] as? Bool, true)
        mcall("appendPomodoro", [[:]])

        XCTAssertEqual(mcall("createRoot", ["乙", nullParent])["ok"] as? Bool, true)
        // 新根下看不到旧根的作品
        let ws = mcall("listWorkspace")
        XCTAssertEqual((ws["works"] as? [[String: Any]])?.count, 0)
        // 文档落在乙根
        XCTAssertEqual(mcall("writeDoc", ["作品/乙.md", "乙正文"])["ok"] as? Bool, true)
        let read = mcall("readDoc", ["作品/乙.md"])
        XCTAssertEqual(read["ok"] as? Bool, true)
        XCTAssertEqual(read["content"] as? String, "乙正文")
        // 草稿按根隔离：乙根下读不到甲根的草稿
        let draft = mcall("readDraft", ["作品/甲.md"])
        XCTAssertEqual(draft["ok"] as? Bool, false)
        // 番茄钟记录按根各写一份（甲根在切换前已记一次，乙根这里再记一次）
        mcall("appendPomodoro", [[:]])
        // 番茄钟记录落在乙根
        let pomoB = container.appendingPathComponent("乙").appendingPathComponent("番茄钟记录.md")
        XCTAssertTrue(FileManager.default.fileExists(atPath: pomoB.path))
        let pomoA = container.appendingPathComponent("甲").appendingPathComponent("番茄钟记录.md")
        XCTAssertTrue(FileManager.default.fileExists(atPath: pomoA.path))

        // 切回甲：作品与草稿都还在
        let sw = mcall("switchRoot", ["甲"])
        XCTAssertEqual(sw["ok"] as? Bool, true)
        XCTAssertEqual(sw["root"] as? String,
                       container.appendingPathComponent("甲").path)
        let wsA = mcall("listWorkspace")
        let namesA = (wsA["works"] as? [[String: Any]])?.compactMap { $0["name"] as? String }
        XCTAssertEqual(namesA, ["作品"])
        let draftA = mcall("readDraft", ["作品/甲.md"])
        XCTAssertEqual(draftA["ok"] as? Bool, true)
        XCTAssertTrue((draftA["content"] as? String ?? "").contains("甲草稿"))
    }

    func testSwitchRootRejectsUnknownAndStays() {
        XCTAssertEqual(mcall("createRoot", ["甲", nullParent])["ok"] as? Bool, true)
        let r = mcall("switchRoot", ["不存在"])
        XCTAssertEqual(r["ok"] as? Bool, false)
        XCTAssertEqual(mcall("getState")["root"] as? String,
                       container.appendingPathComponent("甲").path)
    }

    func testCurrentRootPersistsAcrossDispatcherRebuild() throws {
        XCTAssertEqual(mcall("createRoot", ["长期", nullParent])["ok"] as? Bool, true)
        XCTAssertEqual(mcall("writeDoc", ["作品/x.md", "内容"])["ok"] as? Bool,
                       true)
        let rebuilt = try BridgeDispatcher(dataDir: root.appendingPathComponent("mdata"),
                                           workspaceRoot: container,
                                           multiWorkspace: true,
                                           appVersion: "0.1.0-test")
        let s = rebuilt.dispatch("getState", args: [])
        XCTAssertEqual(s["root"] as? String,
                       container.appendingPathComponent("长期").path)
        let ws = rebuilt.dispatch("listWorkspace", args: [])
        XCTAssertEqual((ws["works"] as? [[String: Any]])?.count, 1)
        let read = rebuilt.dispatch("readDoc", args: ["作品/x.md"])
        XCTAssertEqual(read["content"] as? String, "内容")
    }

    func testSingleRootModeRejectsMultiRootApis() {
        // 单根模式（旧测试构造）不暴露多工作区 API
        XCTAssertEqual(call("createRoot", ["x", nullParent])["ok"] as? Bool, false)
        XCTAssertEqual(call("switchRoot", ["x"])["ok"] as? Bool, false)
        XCTAssertEqual(call("listRoots")["ok"] as? Bool, false)
    }

    // MARK: - 未知方法 / 空方法名 / JSON 入参

    func testUnknownMethodFails() {
        let r = call("noSuchMethod")
        XCTAssertEqual(r["ok"] as? Bool, false)
        XCTAssertEqual(r["error"] as? String, "未知方法: noSuchMethod")
    }

    func testEmptyMethodNameFails() {
        XCTAssertEqual(call("")["error"] as? String, "未知方法: ")
    }

    func testArgsJsonArrayParsed() {
        let r = callJson("writeDoc", "[\"j.md\",\"通过 JSON\"]")
        XCTAssertEqual(r["ok"] as? Bool, true)
    }

    func testArgsJsonNonArrayFailsWithPrefix() {
        let r = callJson("getState", "{\"a\":1}")
        XCTAssertTrue((r["error"] as? String ?? "").hasPrefix("参数必须是 JSON 数组"))
    }

    func testArgsJsonCorruptFailsWithPrefix() {
        let r = callJson("getState", "[1,2")
        XCTAssertTrue((r["error"] as? String ?? "").hasPrefix("参数必须是 JSON 数组"))
    }

    func testArgsJsonNullBecomesEmptyArgs() {
        XCTAssertEqual(callJson("getState", "null")["ok"] as? Bool, true)
    }

    // MARK: - 底层 throws 不外泄

    func testThrowingStoreMethodBecomesFailMap() {
        let r = call("readDoc", ["../逃逸.md"])
        XCTAssertEqual(r["ok"] as? Bool, false)
        XCTAssertFalse((r["error"] as? String ?? "").isEmpty)
    }

    // MARK: - 创作教练：固定到记录板（按文档隔离）

    func testCoachPinSaveAndLoadRoundTrip() {
        let save = call("coachPinSave",
                        [["relPath": "作品A/第一章.md", "text": "固定一条", "role": "assistant"] as [String: Any]])
        XCTAssertEqual(save["ok"] as? Bool, true)
        XCTAssertEqual(save["count"] as? Int64, 1)
        // 另一篇文档读不到这条
        let other = call("coachPinLoad", ["作品A/第二章.md"])
        XCTAssertEqual((other["pins"] as? [Any])?.count, 0)
        let load = call("coachPinLoad", ["作品A/第一章.md"])
        XCTAssertEqual(load["ok"] as? Bool, true)
        let pins = load["pins"] as? [[String: Any]]
        XCTAssertEqual(pins?.count, 1)
        XCTAssertEqual(pins?.first?["text"] as? String, "固定一条")
    }

    func testCoachPinRejectsBadPayload() {
        XCTAssertEqual(call("coachPinSave", [["text": "x"] as [String: Any]])["ok"] as? Bool, false)
        XCTAssertEqual(call("coachPinSave",
                            [["relPath": "a.md", "text": "   "] as [String: Any]])["ok"] as? Bool, false)
        XCTAssertEqual(call("coachPinLoad", [""])["ok"] as? Bool, false)
    }

    // MARK: - 创作教练：对话按文档持久化

    func testCoachChatSaveAndLoadRoundTrip() {
        let env: [String: Any] = [
            "schema": 1,
            "key": "root|作品A/第一章.md",
            "relPath": "作品A/第一章.md",
            "messages": [["role": "assistant", "kind": "text", "text": "你好", "streaming": false]],
            "updatedAt": 1_790_000_000_000,
        ]
        XCTAssertEqual(call("coachChatSave", [env])["ok"] as? Bool, true)
        let load = call("coachChatLoad", ["root|作品A/第一章.md"])
        let saved = load["envelope"] as? [String: Any]
        XCTAssertEqual((saved?["messages"] as? [Any])?.count, 1)
        // 别的文档没有缓存 ⇒ NSNull，不报错
        let none = call("coachChatLoad", ["root|作品A/第二章.md"])
        XCTAssertEqual(none["ok"] as? Bool, true)
        XCTAssertTrue(none["envelope"] is NSNull)
    }

    func testCoachChatRejectsBadPayload() {
        XCTAssertEqual(call("coachChatSave", [[String: Any]()])["ok"] as? Bool, false)
        XCTAssertEqual(call("coachChatSave",
                            [["key": "k", "messages": [Any]()] as [String: Any]])["ok"] as? Bool, false)
        XCTAssertEqual(call("coachChatLoad", [""])["ok"] as? Bool, false)
    }

    // MARK: - §8 离线待办队列（落盘）

    func testSyncPendingOpsRoundTripAndBadArgs() {
        // 缺文件宽容回空数组（与 PC 同口径）
        let first = call("syncPendingOps")
        XCTAssertEqual(first["ok"] as? Bool, true)
        XCTAssertEqual((first["ops"] as? [Any])?.count, 0)
        let ops: [[String: Any]] = [
            ["op": "archive", "rel": "作品A/一章.md", "at": 1_790_000_000_000],
            ["op": "purge", "rel": "作品A/二章.md", "at": 1_790_000_000_001],
        ]
        XCTAssertEqual(call("syncPendingOpsSet", [ops])["ok"] as? Bool, true)
        let back = call("syncPendingOps")
        XCTAssertEqual((back["ops"] as? [Any])?.count, 2)
        // 空数组 = 清空；坏参（非数组 / 缺参）回 BadRequest
        XCTAssertEqual(call("syncPendingOpsSet", [[] as [Any]])["ok"] as? Bool, true)
        XCTAssertEqual((call("syncPendingOps")["ops"] as? [Any])?.count, 0)
        XCTAssertEqual(call("syncPendingOpsSet", ["not-an-array"])["ok"] as? Bool, false)
        XCTAssertEqual(call("syncPendingOpsSet")["ok"] as? Bool, false)
    }
}
