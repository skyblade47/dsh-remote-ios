import XCTest
@testable import DSHRemote

final class AssetManifestTests: XCTestCase {
    func testWhitelistContainsThirtyAssets() {
        XCTAssertEqual(AssetManifest.names.count, 30)
        XCTAssertTrue(AssetManifest.isAsset("writing-count-core.js"))
        XCTAssertTrue(AssetManifest.isAsset("sensitive-words.js"))
        XCTAssertTrue(AssetManifest.isAsset("sensitive.js"))
        XCTAssertTrue(AssetManifest.isAsset("search-core.js"))
        XCTAssertTrue(AssetManifest.isAsset("ipad.css"))
        XCTAssertTrue(AssetManifest.isAsset("ipad.js"))
        // 悬浮流式对话三件套（2026-11-15 自 PC writing-client 移植）
        XCTAssertTrue(AssetManifest.isAsset("coach-chat-core.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-chat-net.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-chat-boot.js"))
        // 创作教练 · 选中浮动 AI 工具条三件套（2026-11-18 自 PC writing-client 移植）
        XCTAssertTrue(AssetManifest.isAsset("coach-toolbar.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-role.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-toolbar-net.js"))
        // 创作教练 F5–F8 四件套（2026-12-05 自 PC 对齐）
        XCTAssertTrue(AssetManifest.isAsset("coach-suggestion-audit.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-ledger.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-poll-core.js"))
        XCTAssertTrue(AssetManifest.isAsset("coach-actions.js"))
        // 会话保活（教练对话按文档持久化）
        XCTAssertTrue(AssetManifest.isAsset("session-cache-core.js"))
        XCTAssertTrue(AssetManifest.isAsset("session-cache-ios.js"))
    }

    func testContentTypeByExtension() {
        XCTAssertEqual(AssetManifest.contentType("writing.js"), "text/javascript; charset=utf-8")
        XCTAssertEqual(AssetManifest.contentType("writing.css"), "text/css; charset=utf-8")
        XCTAssertEqual(AssetManifest.contentType("ping"), "application/json; charset=utf-8")
        XCTAssertEqual(AssetManifest.contentType("x.bin"), "application/octet-stream")
    }

    func testPingIsNotABundleAsset() {
        XCTAssertFalse(AssetManifest.isAsset("ping"))
        XCTAssertTrue(AssetManifest.isAsset("writing.js"))
        XCTAssertFalse(AssetManifest.isAsset("../writing.js"))
    }
}
