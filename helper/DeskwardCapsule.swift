import AppKit
import Foundation

// deskward capsule — a standalone menu-bar-adjacent desktop pill plus action card.
//
// It reads the daemon snapshot, writes tiny file actions for review/open, and never
// needs a browser window to be frontmost. Nothing here is tied to another app:
// paths, identifiers, labels and strings all belong to deskward.
//
// Build:  swiftc -O helper/DeskwardCapsule.swift -o DeskwardCapsule
// Preview: ./DeskwardCapsule --render-preview assets/capsule.png

// MARK: - Snapshot

struct Snapshot: Decodable {
    struct Stats: Decodable {
        let total: Int?
        let alerts: Int?
        let waiting: Int?
        let toReview: Int?
        let executing: Int?
        let sources: Int?
        let sourcesTotal: Int?
    }

    struct Jump: Decodable {
        let kind: String?
        let app: String?
        let url: String?
        let sessionId: String?
        let tmuxPane: String?
    }

    struct Alert: Decodable {
        let id: String
        let itemId: String?
        let source: String?
        let kind: String?
        let severity: String?
        let title: String?
        let detail: String?
        let minutes: Int?
        let count: Int?
        let tool: String?
        let detectedAt: Double?
        let since: Double?
        let acked: Bool?
        let ackedAt: Double?
    }

    struct Item: Decodable {
        let id: String
        let title: String
        let source: String?
        let status: String?
        let statusText: String?
        let summary: String?
        let changedAt: Double?
        let needsReview: Bool?
        let waitingOnMe: Bool?
        let waitingKind: String?
        let waitingCount: Int?
        let snoozed: Bool?
        let alert: Alert?
        let jump: Jump?
    }

    let version: Int?
    let webUrl: String?
    let updatedAt: Double?
    let stats: Stats?
    let alerts: [Alert]?
    let items: [Item]?
}

// MARK: - Bilingual strings

enum CapsuleLanguage {
    case zh
    case en

    static func detected() -> CapsuleLanguage {
        let preferred = Locale.preferredLanguages.first ?? "en"
        return preferred.lowercased().hasPrefix("zh") ? .zh : .en
    }
}

struct CapsuleStrings {
    let language: CapsuleLanguage

    var brand: String { "deskward" }
    var waiting: String { language == .zh ? "等我" : "Waiting" }
    var review: String { language == .zh ? "待 review" : "Review" }
    var running: String { language == .zh ? "执行中" : "Running" }
    var markAllSeen: String { language == .zh ? "全部已看" : "Mark all seen" }
    var historyDesk: String { language == .zh ? "追溯已做完 → 工作台" : "History → Desk" }
    var offline: String { language == .zh ? "离线" : "Offline" }
    var openWorkbench: String { language == .zh ? "打开工作台" : "Open Workbench" }
    var resetPosition: String { language == .zh ? "重置位置" : "Reset Position" }
    var hideHour: String { language == .zh ? "隐藏 1 小时" : "Hide for 1 Hour" }
    var quit: String { language == .zh ? "退出" : "Quit" }
    var empty: String { language == .zh ? "此刻没有需要处理的事" : "Nothing needs you right now" }
    var offlineHint: String { language == .zh ? "工作台守护进程未运行" : "The deskward daemon is not running" }
    var updated: String { language == .zh ? "更新于" : "Updated" }
    var sourceCount: String { language == .zh ? "数据源" : "sources" }
    var alerts: String { language == .zh ? "异常" : "Alerts" }
    var alertSingular: String { language == .zh ? "异常" : "Alert" }
    var dismiss: String { language == .zh ? "知道了" : "Dismiss" }
    var ackedOngoing: String { language == .zh ? "异常持续 · 已知道" : "Ongoing · Dismissed" }

    func alertTitle(_ alert: Snapshot.Alert) -> String {
        if alert.kind == "stalled" {
            let minutes = alert.minutes ?? 8
            return language == .zh ? "\(minutes) 分钟无新活动" : "No activity for \(minutes)m"
        }
        if alert.kind == "looping" {
            let count = alert.count ?? 3
            return language == .zh ? "同一命令连续失败 \(count) 次" : "Same command failed \(count) times"
        }
        return alert.title ?? alerts
    }

    func alertDetail(_ alert: Snapshot.Alert) -> String {
        let source = alert.source ?? ""
        if alert.kind == "looping" {
            return [source, alert.tool ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
        }
        let minutes = alert.minutes ?? max(0, Int((Date().timeIntervalSince1970 * 1000 - (alert.since ?? 0)) / 60_000))
        return language == .zh ? "\(source) · \(minutes) 分钟前" : "\(source) · \(minutes)m ago"
    }
}

var capsuleStrings = CapsuleStrings(language: CapsuleLanguage.detected())

// MARK: - Paths

private let capsuleFileManager = FileManager.default
private let supportDir: URL = {
    if let override = ProcessInfo.processInfo.environment["DESKWARD_HOME"], !override.isEmpty {
        return URL(fileURLWithPath: override, isDirectory: true)
    }
    return FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/deskward", isDirectory: true)
}()
private let snapshotURL = supportDir.appendingPathComponent("status.json")
private let actionsDir = supportDir.appendingPathComponent("actions", isDirectory: true)
private let positionURL = supportDir.appendingPathComponent("window-pos.json")
private let customSchemesURL = supportDir.appendingPathComponent("custom-schemes.json")

private let loopbackWorkbenchPattern = #"^http://127\.0\.0\.1:\d{1,5}/$"#
private let codexThreadPattern = #"^codex://threads/[A-Za-z0-9_-]{1,128}(\?hostId=[A-Za-z0-9:._%-]{1,200})?$"#
private let allowedApps: Set<String> = [
    "DeepSeek Harness", "Cursor", "Antigravity", "ChatGPT",
    "iTerm", "Warp", "Ghostty", "Terminal", "Visual Studio Code",
]
// Private adapters may declare their own app targets; the capsule forwards those
// to the daemon, which validates them against `custom.apps` before launching.
private let forwardableAppPattern = #"^[A-Za-z0-9 ._-]{1,64}$"#
private var customThreadSchemes: Set<String> = []

// MARK: - Snapshot / actions

func loadSnapshot() -> Snapshot? {
    guard let data = try? Data(contentsOf: snapshotURL) else { return nil }
    return try? JSONDecoder().decode(Snapshot.self, from: data)
}

func snapshotIsStale(_ snapshot: Snapshot?, now: Date = Date()) -> Bool {
    guard let snapshot else { return true }
    let updated = (snapshot.updatedAt ?? 0) / 1000
    guard updated > 0 else { return true }
    return now.timeIntervalSince1970 - updated > 15
}

func writeAction(_ payload: [String: Any]) {
    do {
        try capsuleFileManager.createDirectory(at: actionsDir, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let name = "\(stamp)-\(UUID().uuidString).json"
        let final = actionsDir.appendingPathComponent(name)
        let temporary = actionsDir.appendingPathComponent(".\(name).tmp")
        let data = try JSONSerialization.data(withJSONObject: payload, options: [])
        try data.write(to: temporary, options: [.atomic])
        try capsuleFileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temporary.path)
        try capsuleFileManager.moveItem(at: temporary, to: final)
    } catch {}
}

func reloadCustomSchemes() {
    guard let data = try? Data(contentsOf: customSchemesURL),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let schemes = object["schemes"] as? [String] else {
        customThreadSchemes = []
        return
    }
    customThreadSchemes = Set(schemes.filter {
        $0.range(of: #"^[a-z][a-z0-9-]{1,30}$"#, options: .regularExpression) != nil
    })
}

func isAllowedJumpURL(_ value: String) -> Bool {
    guard !value.isEmpty, value.count <= 2048,
          value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return false }
    if value.range(of: #"^https?://\S+$"#, options: [.regularExpression, .caseInsensitive]) != nil { return true }
    if value.range(of: codexThreadPattern, options: .regularExpression) != nil { return true }
    for scheme in customThreadSchemes {
        let pattern = #"^\#(scheme)://threads/[A-Za-z0-9_-]{1,128}$"#
        if value.range(of: pattern, options: .regularExpression) != nil { return true }
    }
    return false
}

func isLoopbackWorkbenchURL(_ value: String?) -> Bool {
    guard let value, !value.isEmpty, value.count <= 128 else { return false }
    return value.range(of: loopbackWorkbenchPattern, options: .regularExpression) != nil
}

func openURL(_ value: String) {
    guard isAllowedJumpURL(value), let url = URL(string: value) else { return }
    NSWorkspace.shared.open(url)
}

@discardableResult
func openApp(_ name: String) -> Bool {
    guard allowedApps.contains(name) else { return false }
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    task.arguments = ["-a", name]
    do {
        try task.run()
        return true
    } catch {
        return false
    }
}

func openWorkbench() {
    guard let snapshot = loadSnapshot(), isLoopbackWorkbenchURL(snapshot.webUrl),
          let url = URL(string: snapshot.webUrl!) else { return }
    NSWorkspace.shared.open(url)
}

// MARK: - Drawing helpers

private func isDarkAppearance() -> Bool {
    NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
}

private func surfaceColor() -> NSColor {
    NSColor(name: nil) { appearance in
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return dark
            ? NSColor(calibratedWhite: 0.155, alpha: 0.99)
            : NSColor(calibratedWhite: 1.0, alpha: 0.99)
    }
}

private func hairlineColor() -> NSColor {
    NSColor(name: nil) { appearance in
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return dark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.085)
    }
}

private func subtleFillColor() -> NSColor {
    NSColor(name: nil) { appearance in
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return dark ? NSColor.white.withAlphaComponent(0.07) : NSColor.black.withAlphaComponent(0.045)
    }
}

private func accent(_ name: String) -> NSColor {
    switch name {
    case "wait": return .systemRed
    case "review": return .systemOrange
    case "run": return .systemGreen
    case "alert": return .systemOrange
    default: return .secondaryLabelColor
    }
}

private func drawText(_ value: String, in rect: NSRect, font: NSFont, color: NSColor,
                      align: NSTextAlignment = .left) {
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineBreakMode = .byTruncatingTail
    paragraph.alignment = align
    (value as NSString).draw(in: rect, withAttributes: [
        .font: font,
        .foregroundColor: color,
        .paragraphStyle: paragraph,
    ])
}

private func drawDot(_ rect: NSRect, color: NSColor) {
    color.setFill()
    NSBezierPath(ovalIn: rect).fill()
}

// MARK: - Pill

final class PillView: NSView {
    var snapshot: Snapshot?
    var offline = false
    var onToggle: (() -> Void)?
    var onMenu: ((NSEvent) -> Void)?
    var onDragEnd: (() -> Void)?

    private var downScreen: NSPoint?
    private var startOrigin: NSPoint?

    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func metrics() -> [(label: String, count: Int, kind: String)] {
        guard let snapshot, !offline, let stats = snapshot.stats else { return [] }
        var values: [(String, Int, String)] = []
        if let waiting = stats.waiting, waiting > 0 { values.append((capsuleStrings.waiting, waiting, "wait")) }
        if let alerts = stats.alerts, alerts > 0 {
            values.append((alerts == 1 ? capsuleStrings.alertSingular : capsuleStrings.alerts, alerts, "alert"))
        }
        if let review = stats.toReview, review > 0 { values.append((capsuleStrings.review, review, "review")) }
        if let running = stats.executing, running > 0 { values.append((capsuleStrings.running, running, "run")) }
        return values
    }

    func collapsedText() -> NSAttributedString {
        if offline || snapshot == nil {
            return NSAttributedString(string: "\(capsuleStrings.brand) · \(capsuleStrings.offline)", attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .regular),
                .foregroundColor: NSColor.secondaryLabelColor,
            ])
        }
        let values = metrics()
        if values.isEmpty {
            return NSAttributedString(string: capsuleStrings.brand, attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: NSColor.secondaryLabelColor,
            ])
        }
        let text = NSMutableAttributedString()
        text.append(NSAttributedString(string: capsuleStrings.brand, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
            .foregroundColor: NSColor.labelColor,
        ]))
        for value in values {
            text.append(NSAttributedString(string: "  ·  ", attributes: [
                .font: NSFont.systemFont(ofSize: 10.5),
                .foregroundColor: NSColor.tertiaryLabelColor,
            ]))
            let isAlert = value.kind == "alert"
            text.append(NSAttributedString(string: "\(value.count) ", attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: isAlert ? accent("alert") : NSColor.labelColor,
            ]))
            text.append(NSAttributedString(string: value.label, attributes: [
                .font: NSFont.systemFont(ofSize: 11.5),
                .foregroundColor: isAlert ? accent("alert") : NSColor.secondaryLabelColor,
            ]))
        }
        return text
    }

    func preferredWidth() -> CGFloat {
        if offline || snapshot == nil { return 150 }
        return min(430, max(150, ceil(collapsedText().size().width + 54)))
    }

    override func draw(_ dirtyRect: NSRect) {
        let body = bounds.insetBy(dx: 1, dy: 1)
        let path = NSBezierPath(roundedRect: body, xRadius: 16, yRadius: 16)
        surfaceColor().setFill()
        path.fill()
        hairlineColor().setStroke()
        path.lineWidth = 1
        path.stroke()

        let color: NSColor
        if offline || snapshot == nil {
            color = .tertiaryLabelColor
        } else if (snapshot?.stats?.waiting ?? 0) > 0 {
            color = accent("wait")
        } else if (snapshot?.stats?.alerts ?? 0) > 0 {
            color = accent("alert")
        } else if (snapshot?.stats?.toReview ?? 0) > 0 {
            color = accent("review")
        } else if (snapshot?.stats?.executing ?? 0) > 0 {
            color = accent("run")
        } else {
            color = .secondaryLabelColor
        }
        drawDot(NSRect(x: 15, y: bounds.midY - 3.5, width: 7, height: 7), color: color)
        let text = collapsedText()
        text.draw(at: NSPoint(x: 29, y: (bounds.height - text.size().height) / 2))
    }

    override func mouseDown(with event: NSEvent) {
        downScreen = NSEvent.mouseLocation
        startOrigin = window?.frame.origin
    }

    override func mouseDragged(with event: NSEvent) {
        guard let down = downScreen, let start = startOrigin, let window else { return }
        let point = NSEvent.mouseLocation
        let dx = point.x - down.x
        let dy = point.y - down.y
        guard hypot(dx, dy) > 4 else { return }
        window.setFrameOrigin(NSPoint(x: start.x + dx, y: start.y + dy))
    }

    override func mouseUp(with event: NSEvent) {
        guard let down = downScreen else { return }
        downScreen = nil
        startOrigin = nil
        let point = NSEvent.mouseLocation
        if hypot(point.x - down.x, point.y - down.y) <= 4 {
            onToggle?()
        } else {
            onDragEnd?()
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onMenu?(event)
    }
}

// MARK: - Card

enum CardAction {
    case review(Snapshot.Item)
    case open(Snapshot.Item)
    case reviewAll
    case desk
    case ackAlert(Snapshot.Alert)
}

private struct CardRow {
    let item: Snapshot.Item
    let kind: String
    let rect: NSRect
    let checkRect: NSRect?
}

final class CardView: NSView {
    var snapshot: Snapshot?
    var offline = false
    var hiddenReviews = Set<String>()
    var hiddenAlerts = Set<String>()
    var onAction: ((CardAction) -> Void)?
    var onHeight: (() -> Void)?

    private var rows: [CardRow] = []
    private var alertRects: [(alert: Snapshot.Alert, rect: NSRect, ack: NSRect)] = []
    private var sectionRects: [(title: String, kind: String, total: Int, rect: NSRect)] = []
    private var allSeenRect: NSRect?
    private var deskRect: NSRect?
    private var contentHeight: CGFloat = 180

    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private var visibleItems: [Snapshot.Item] {
        (snapshot?.items ?? []).filter { $0.snoozed != true }
    }

    private var reviewRows: [Snapshot.Item] {
        visibleItems.filter { ($0.needsReview ?? false) && !hiddenReviews.contains($0.id) }
    }

    private var waitingRows: [Snapshot.Item] {
        visibleItems.filter { ($0.waitingOnMe ?? false) || $0.status == "waiting" }
    }

    private var runningRows: [Snapshot.Item] {
        visibleItems.filter { $0.status == "running" }
    }

    private var alertRows: [Snapshot.Alert] {
        (snapshot?.alerts ?? []).filter { $0.acked != true && !hiddenAlerts.contains($0.id) }
    }

    func preferredHeight(width: CGFloat) -> CGFloat {
        _ = layout(width: width)
        return contentHeight
    }

    @discardableResult
    private func layout(width: CGFloat) -> CGFloat {
        rows = []
        alertRects = []
        sectionRects = []
        allSeenRect = nil
        deskRect = nil
        let padding: CGFloat = 14
        var y: CGFloat = 10
        y += 30
        if offline {
            y += 40
        } else {
            let appendItems: ((String, [Snapshot.Item], String, Int) -> Void) = { [self] title, items, kind, total in
                guard !items.isEmpty else { return }
                sectionRects.append((title, kind, total,
                                     NSRect(x: padding, y: y, width: width - padding * 2, height: 16)))
                y += 20
                for item in items {
                    let rect = NSRect(x: padding, y: y, width: width - padding * 2, height: 42)
                    let check = kind == "review"
                        ? NSRect(x: width - 42, y: y + 9, width: 24, height: 24)
                        : nil
                    rows.append(CardRow(item: item, kind: kind, rect: rect, checkRect: check))
                    y += 42
                }
            }
            appendItems(capsuleStrings.waiting, Array(waitingRows.prefix(3)), "wait", waitingRows.count)

            let alerts = Array(alertRows.prefix(3))
            if !alerts.isEmpty {
                sectionRects.append((capsuleStrings.alerts, "alert", alertRows.count,
                                     NSRect(x: padding, y: y, width: width - padding * 2, height: 16)))
                y += 20
                for alert in alerts {
                    let rect = NSRect(x: padding, y: y, width: width - padding * 2, height: 42)
                    let ack = NSRect(x: width - padding - 62, y: y + 9, width: 62, height: 24)
                    alertRects.append((alert, rect, ack))
                    y += 42
                }
            }

            appendItems(capsuleStrings.review, Array(reviewRows.prefix(8)), "review", reviewRows.count)
            appendItems(capsuleStrings.running, Array(runningRows.prefix(4)), "run", runningRows.count)

            if waitingRows.isEmpty && alertRows.isEmpty && reviewRows.isEmpty && runningRows.isEmpty {
                y += 34
            }
        }
        y += 14
        if !offline {
            if !reviewRows.isEmpty {
                allSeenRect = NSRect(x: padding, y: y, width: 92, height: 28)
            }
            deskRect = NSRect(x: width - padding - 168, y: y, width: 168, height: 28)
        }
        y += 38
        contentHeight = max(96, y)
        return contentHeight
    }

    override func draw(_ dirtyRect: NSRect) {
        let width = bounds.width
        _ = layout(width: width)
        let body = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: body, xRadius: 15, yRadius: 15)
        surfaceColor().setFill()
        path.fill()
        hairlineColor().setStroke()
        path.lineWidth = 1
        path.stroke()

        drawText(capsuleStrings.brand, in: NSRect(x: 14, y: 10, width: 200, height: 18),
                 font: NSFont.systemFont(ofSize: 13, weight: .semibold), color: .labelColor)
        drawHeaderStatus(width: width)

        if offline {
            drawText(capsuleStrings.offlineHint, in: NSRect(x: 14, y: 38, width: width - 28, height: 18),
                     font: NSFont.systemFont(ofSize: 11.5), color: .secondaryLabelColor)
            drawText(capsuleStrings.openWorkbench, in: NSRect(x: 14, y: 60, width: width - 28, height: 18),
                     font: NSFont.systemFont(ofSize: 12, weight: .medium), color: .controlAccentColor)
        } else {
            for section in sectionRects {
                drawText("\(section.title)  \(section.total)", in: section.rect,
                         font: NSFont.systemFont(ofSize: 10.5, weight: .semibold), color: accent(section.kind))
            }
            for row in rows {
                let item = row.item
                drawDot(NSRect(x: 15, y: row.rect.minY + 10, width: 7, height: 7), color: accent(row.kind))
                let titleWidth = row.checkRect == nil ? row.rect.width - 36 : row.rect.width - 66
                drawText(item.title, in: NSRect(x: 28, y: row.rect.minY + 6, width: titleWidth, height: 18),
                          font: NSFont.systemFont(ofSize: 12.5, weight: .medium), color: .labelColor)
                let baseSubtitle = item.summary ?? item.statusText ?? item.source ?? ""
                let dismissed = row.kind != "alert" && item.alert?.acked == true
                let subtitle = dismissed ? "\(capsuleStrings.ackedOngoing) · \(baseSubtitle)" : baseSubtitle
                drawText(subtitle, in: NSRect(x: 28, y: row.rect.minY + 24, width: titleWidth, height: 15),
                          font: NSFont.systemFont(ofSize: 10.5),
                          color: dismissed ? accent("alert") : .secondaryLabelColor)
                if let check = row.checkRect {
                    let circle = NSBezierPath(ovalIn: check.insetBy(dx: 1, dy: 1))
                    subtleFillColor().setFill()
                    circle.fill()
                    hairlineColor().setStroke()
                    circle.lineWidth = 1
                    circle.stroke()
                    drawText("✓", in: check.insetBy(dx: 5, dy: 3),
                             font: NSFont.systemFont(ofSize: 13, weight: .semibold),
                             color: .systemGreen, align: .center)
                }
            }
            for entry in alertRects {
                drawDot(NSRect(x: 15, y: entry.rect.minY + 10, width: 7, height: 7), color: accent("alert"))
                drawText(capsuleStrings.alertTitle(entry.alert),
                          in: NSRect(x: 28, y: entry.rect.minY + 6, width: entry.rect.width - 102, height: 18),
                          font: NSFont.systemFont(ofSize: 12.5, weight: .medium), color: .labelColor)
                drawText(capsuleStrings.alertDetail(entry.alert),
                          in: NSRect(x: 28, y: entry.rect.minY + 24, width: entry.rect.width - 102, height: 15),
                          font: NSFont.systemFont(ofSize: 10.5), color: .secondaryLabelColor)
                let button = NSBezierPath(roundedRect: entry.ack, xRadius: 7, yRadius: 7)
                subtleFillColor().setFill()
                button.fill()
                hairlineColor().setStroke()
                button.lineWidth = 1
                button.stroke()
                drawText(capsuleStrings.dismiss,
                          in: NSRect(x: entry.ack.minX + 6, y: entry.ack.minY + 5, width: entry.ack.width - 12, height: 15),
                          font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                          color: accent("alert"), align: .center)
            }
            if waitingRows.isEmpty && alertRows.isEmpty && reviewRows.isEmpty && runningRows.isEmpty {
                drawText(capsuleStrings.empty, in: NSRect(x: 14, y: 58, width: width - 28, height: 18),
                          font: NSFont.systemFont(ofSize: 12), color: .secondaryLabelColor)
            }
            drawButton(capsuleStrings.markAllSeen, rect: allSeenRect, emphasized: false)
            drawButton(capsuleStrings.historyDesk, rect: deskRect, emphasized: true)
        }
    }

    private func drawHeaderStatus(width: CGFloat) {
        guard let snapshot, !offline else { return }
        let stamp = (snapshot.updatedAt ?? 0) / 1000
        let age = max(0, Int(Date().timeIntervalSince1970 - stamp))
        let sources = snapshot.stats?.sources ?? 0
        let total = snapshot.stats?.sourcesTotal ?? 0
        let value = "\(sources)/\(total) \(capsuleStrings.sourceCount) · \(age)s"
        drawText(value, in: NSRect(x: width - 250, y: 11, width: 236, height: 16),
                 font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular),
                 color: .tertiaryLabelColor, align: .right)
    }

    private func drawButton(_ title: String, rect: NSRect?, emphasized: Bool) {
        guard let rect else { return }
        let path = NSBezierPath(roundedRect: rect, xRadius: 7, yRadius: 7)
        if emphasized {
            NSColor.controlAccentColor.withAlphaComponent(0.13).setFill()
        } else {
            subtleFillColor().setFill()
        }
        path.fill()
        hairlineColor().setStroke()
        path.lineWidth = 1
        path.stroke()
        drawText(title, in: NSRect(x: rect.minX + 8, y: rect.minY + 8, width: rect.width - 16, height: 15),
                 font: NSFont.systemFont(ofSize: 11, weight: .medium),
                 color: emphasized ? .controlAccentColor : .labelColor, align: .center)
    }

    override func mouseUp(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if offline {
            if bounds.contains(point) { onAction?(.desk) }
            return
        }
        for entry in alertRects where entry.ack.contains(point) {
            hiddenAlerts.insert(entry.alert.id)
            onAction?(.ackAlert(entry.alert))
            needsDisplay = true
            onHeight?()
            return
        }
        for row in rows {
            if let check = row.checkRect, check.contains(point) {
                hiddenReviews.insert(row.item.id)
                onAction?(.review(row.item))
                needsDisplay = true
                onHeight?()
                return
            }
            if row.rect.contains(point) {
                onAction?(.open(row.item))
                return
            }
        }
        if allSeenRect?.contains(point) == true {
            for item in reviewRows { hiddenReviews.insert(item.id) }
            onAction?(.reviewAll)
            needsDisplay = true
            onHeight?()
            return
        }
        if deskRect?.contains(point) == true {
            onAction?(.desk)
        }
    }
}

// MARK: - Panel

final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var pillWindow: NSWindow!
    private var pillView: PillView!
    private var cardWindow: KeyablePanel?
    private var cardView: CardView?
    private var timer: Timer?
    private var hiddenUntil: Date?
    private var offline = false
    private var snapshot: Snapshot?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        let size = NSSize(width: 200, height: 34)
        let frame = NSRect(origin: defaultOrigin(for: size), size: size)
        pillWindow = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        pillWindow.level = .floating
        pillWindow.isOpaque = false
        pillWindow.backgroundColor = .clear
        pillWindow.hasShadow = true
        pillWindow.hidesOnDeactivate = false
        pillWindow.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        pillView = PillView(frame: NSRect(origin: .zero, size: size))
        pillView.onToggle = { [weak self] in self?.toggleCard() }
        pillView.onMenu = { [weak self] event in self?.showMenu(event) }
        pillView.onDragEnd = { [weak self] in
            self?.clampPill()
            self?.savePosition()
        }
        pillWindow.contentView = pillView
        pillWindow.orderFrontRegardless()

        if let saved = loadPosition() {
            pillWindow.setFrameOrigin(saved)
        }
        reloadCustomSchemes()
        refresh()
        installMonitors()
        timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    private func defaultOrigin(for size: NSSize) -> NSPoint {
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return .zero }
        let visible = screen.visibleFrame
        return NSPoint(x: visible.midX - size.width / 2, y: visible.maxY - size.height - 8)
    }

    private func loadPosition() -> NSPoint? {
        guard let data = try? Data(contentsOf: positionURL),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Double],
              let x = object["x"], let y = object["y"] else { return nil }
        return NSPoint(x: x, y: y)
    }

    private func savePosition() {
        guard let origin = pillWindow?.frame.origin else { return }
        try? capsuleFileManager.createDirectory(at: supportDir, withIntermediateDirectories: true,
                                         attributes: [.posixPermissions: 0o700])
        let data = try? JSONSerialization.data(withJSONObject: ["x": origin.x, "y": origin.y])
        if let data {
            try? data.write(to: positionURL, options: [.atomic])
            try? capsuleFileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: positionURL.path)
        }
    }

    private func refresh() {
        reloadCustomSchemes()
        if let until = hiddenUntil, until > Date() {
            pillWindow.orderOut(nil)
            closeCard()
            return
        }
        hiddenUntil = nil
        let next = loadSnapshot()
        snapshot = next
        offline = snapshotIsStale(next)
        pillView.snapshot = next
        pillView.offline = offline
        pillView.needsDisplay = true
        resizePill()
        pillWindow.orderFrontRegardless()
        if let cardView {
            cardView.snapshot = next
            cardView.offline = offline
            cardView.needsDisplay = true
            resizeCard()
        }
    }

    private func clampPill() {
        guard let pillWindow else { return }
        let screen = pillWindow.screen ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        var frame = pillWindow.frame
        frame.origin.x = min(max(frame.origin.x, visible.minX + 6), visible.maxX - frame.width - 6)
        frame.origin.y = min(max(frame.origin.y, visible.minY + 6), visible.maxY - frame.height - 6)
        pillWindow.setFrame(frame, display: true)
    }

    private func resizePill() {
        guard let pillWindow else { return }
        let width = pillView.preferredWidth()
        var frame = pillWindow.frame
        frame.size.width = width
        let screen = pillWindow.screen ?? NSScreen.main ?? NSScreen.screens.first
        if let visible = screen?.visibleFrame {
            frame.origin.x = min(max(frame.origin.x, visible.minX + 6), visible.maxX - width - 6)
            frame.origin.y = min(max(frame.origin.y, visible.minY + 6), visible.maxY - frame.height - 6)
        }
        pillWindow.setFrame(frame, display: true)
        pillView.frame = NSRect(origin: .zero, size: frame.size)
    }

    private func toggleCard() {
        if cardWindow?.isVisible == true {
            closeCard()
        } else {
            showCard()
        }
    }

    private func showCard() {
        guard pillWindow != nil else { return }
        let width: CGFloat = 390
        let panel = cardWindow ?? KeyablePanel(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 180),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        let view = cardView ?? CardView(frame: NSRect(x: 0, y: 0, width: width, height: 180))
        view.snapshot = snapshot
        view.offline = offline
        view.onAction = { [weak self] action in self?.handle(action) }
        view.onHeight = { [weak self] in self?.resizeCard() }
        panel.contentView = view
        cardWindow = panel
        cardView = view
        resizeCard()
        panel.orderFrontRegardless()
        panel.makeKey()
    }

    private func resizeCard() {
        guard let panel = cardWindow, let view = cardView, let pillWindow else { return }
        let width: CGFloat = 390
        let height = view.preferredHeight(width: width)
        let pill = pillWindow.frame
        let screen = pillWindow.screen ?? NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var y = pill.midY > visible.midY ? pill.minY - height - 8 : pill.maxY + 8
        y = min(max(y, visible.minY + 6), visible.maxY - height - 6)
        var x = pill.midX - width / 2
        x = min(max(x, visible.minX + 6), visible.maxX - width - 6)
        panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
        view.frame = NSRect(origin: .zero, size: NSSize(width: width, height: height))
    }

    private func closeCard() {
        cardWindow?.orderOut(nil)
        cardWindow = nil
        cardView = nil
    }

    private func handle(_ action: CardAction) {
        switch action {
        case .review(let item):
            writeAction(["type": "review", "id": item.id])
        case .reviewAll:
            writeAction(["type": "review-all"])
        case .ackAlert(let alert):
            writeAction(["type": "ack-alert", "alertId": alert.id])
        case .open(let item):
            guard let jump = item.jump, let kind = jump.kind else {
                openWorkbench()
                closeCard()
                return
            }
            switch kind {
            case "url":
                if let url = jump.url, isAllowedJumpURL(url) {
                    openURL(url)
                } else {
                    openWorkbench()
                }
            case "app":
                if let app = jump.app, allowedApps.contains(app) {
                    openApp(app)
                } else if let app = jump.app,
                          app.range(of: forwardableAppPattern, options: .regularExpression) != nil {
                    writeAction(["type": "open", "jump": ["kind": "app", "app": app]])
                } else {
                    openWorkbench()
                }
            case "terminal":
                // Terminal host activation needs tmux + AppKit focus; the daemon
                // owns that allowlisted execution path.
                var payload: [String: Any] = ["kind": "terminal"]
                if let app = jump.app { payload["app"] = app }
                if let pane = jump.tmuxPane { payload["tmuxPane"] = pane }
                writeAction(["type": "open", "jump": payload])
            default:
                openWorkbench()
            }
            closeCard()
        case .desk:
            openWorkbench()
            closeCard()
        }
    }

    private func installMonitors() {
        NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] _ in
            guard let self, self.cardWindow?.isVisible == true else { return }
            let point = NSEvent.mouseLocation
            let inCard = self.cardWindow?.frame.contains(point) ?? false
            let inPill = self.pillWindow.frame.contains(point)
            if !inCard && !inPill { self.closeCard() }
        }
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            if event.keyCode == 53 {
                self?.closeCard()
                return nil
            }
            return event
        }
    }

    private func showMenu(_ event: NSEvent) {
        let menu = NSMenu()
        menu.addItem(withTitle: capsuleStrings.openWorkbench, action: #selector(openDesk), keyEquivalent: "")
        menu.addItem(withTitle: capsuleStrings.resetPosition, action: #selector(resetPosition), keyEquivalent: "")
        menu.addItem(withTitle: capsuleStrings.hideHour, action: #selector(hideForHour), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: capsuleStrings.quit, action: #selector(quit), keyEquivalent: "q")
        for item in menu.items where item.action != nil { item.target = self }
        NSMenu.popUpContextMenu(menu, with: event, for: pillView)
    }

    @objc private func openDesk() {
        openWorkbench()
    }

    @objc private func resetPosition() {
        guard let pillWindow else { return }
        pillWindow.setFrameOrigin(defaultOrigin(for: pillWindow.frame.size))
        savePosition()
    }

    @objc private func hideForHour() {
        hiddenUntil = Date().addingTimeInterval(3600)
        closeCard()
        pillWindow.orderOut(nil)
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}

// MARK: - Offscreen demo rendering

private func demoSnapshot() -> Snapshot {
    func item(_ id: String, _ title: String, _ summary: String, _ source: String,
              status: String = "idle", needsReview: Bool = false,
              waiting: Bool = false, kind: String? = nil,
              alert: Snapshot.Alert? = nil) -> Snapshot.Item {
        Snapshot.Item(
            id: id,
            title: title,
            source: source,
            status: status,
            statusText: nil,
            summary: summary,
            changedAt: Date().timeIntervalSince1970 * 1000 - 120_000,
            needsReview: needsReview,
            waitingOnMe: waiting,
            waitingKind: kind,
            waitingCount: waiting ? 1 : nil,
            snoozed: false,
            alert: alert,
            jump: Snapshot.Jump(kind: "url", app: nil, url: "https://example.com/deskward-demo", sessionId: nil, tmuxPane: nil)
        )
    }
    let now = Date().timeIntervalSince1970 * 1000
    let stalled = Snapshot.Alert(
        id: "stalled:dsh:demo:6:demo", itemId: "dsh:demo:6", source: "DSH",
        kind: "stalled", severity: "warn", title: "No activity",
        detail: "No activity for 9m", minutes: 9, count: nil, tool: nil,
        detectedAt: now - 60_000, since: now - 9 * 60_000, acked: false, ackedAt: nil
    )
    let ackedLoop = Snapshot.Alert(
        id: "looping:codex:demo:4:demo", itemId: "codex:demo:4", source: "Codex",
        kind: "looping", severity: "warn", title: "Repeated failure",
        detail: "Same command failed 3 times", minutes: nil, count: 3, tool: "Bash",
        detectedAt: now - 300_000, since: now - 400_000, acked: true, ackedAt: now - 200_000
    )
    let items: [Snapshot.Item] = [
        item("dsh:demo:1", "Review the parser migration checklist",
             "Two unchecked items block the release candidate", "DSH", waiting: true, kind: "question"),
        item("claude:demo:2", "Approve the fixture upgrade for the billing suite",
             "Permission requested to install a local test dependency", "Claude Code",
             waiting: true, kind: "approval"),
        item("dsh:demo:3", "Port settings drawer to the new shell",
             "All 41 component tests pass and the drawer is keyboard reachable", "DSH", needsReview: true),
        item("codex:demo:4", "Raise billing module coverage above 85%",
             "Coverage report generated at 87.4% for the billing module", "Codex", needsReview: true,
             alert: ackedLoop),
        item("gemini:demo:5", "Parser bumped, changelog updated",
             "Tests green after the 2.17.0 dependency bump", "Gemini CLI", needsReview: true),
        item("dsh:demo:6", "Draft the release checklist",
             "Validating the CI matrix and the release signing step", "DSH", status: "running",
             alert: stalled),
    ]
    return Snapshot(
        version: 1,
        webUrl: "http://127.0.0.1:17325/",
        updatedAt: Date().timeIntervalSince1970 * 1000 - 2_000,
        stats: Snapshot.Stats(total: 6, alerts: 1, waiting: 2, toReview: 3, executing: 1, sources: 4, sourcesTotal: 7),
        alerts: [stalled],
        items: items
    )
}

/**
 * Draw one view straight into a 2x bitmap.
 *
 * `cacheDisplay` renders through the view's backing scale, which is 1x for these
 * window-less views, so the text used to be upscaled and looked soft with pale
 * centers. Drawing directly with font smoothing disabled keeps every glyph a
 * solid, crisp 2x raster. The flipped-context flag plus the CTM flip keeps text
 * upright for our flipped views.
 */
private func rasterize(_ view: NSView, scale: CGFloat) -> NSImage? {
    let bounds = view.bounds
    guard bounds.width > 0, bounds.height > 0 else { return nil }
    let pixelWidth = Int((bounds.width * scale).rounded())
    let pixelHeight = Int((bounds.height * scale).rounded())
    guard pixelWidth > 0, pixelHeight > 0,
          let representation = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelWidth,
            pixelsHigh: pixelHeight,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
          ) else { return nil }
    representation.size = bounds.size
    guard let base = NSGraphicsContext(bitmapImageRep: representation) else { return nil }
    let context = NSGraphicsContext(cgContext: base.cgContext, flipped: view.isFlipped)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.shouldAntialias = true
    context.imageInterpolation = NSImageInterpolation.high
    let cg = context.cgContext
    cg.setAllowsFontSmoothing(false)
    cg.setShouldSmoothFonts(false)
    cg.setShouldAntialias(true)
    NSColor.clear.setFill()
    NSBezierPath(rect: bounds).fill()
    if view.isFlipped {
        cg.translateBy(x: 0, y: bounds.height)
        cg.scaleBy(x: 1, y: -1)
    }
    view.draw(bounds)
    NSGraphicsContext.restoreGraphicsState()
    let image = NSImage(size: bounds.size)
    image.addRepresentation(representation)
    return image
}

func renderPreview(to path: String) -> Bool {
    NSApplication.shared.setActivationPolicy(.accessory)
    guard let appearance = NSAppearance(named: .aqua) else { return false }
    var ok = true
    appearance.performAsCurrentDrawingAppearance {
        capsuleStrings = CapsuleStrings(language: .en)
        let snapshot = demoSnapshot()

        let pill = PillView(frame: NSRect(x: 0, y: 0, width: 200, height: 34))
        pill.snapshot = snapshot
        pill.offline = false
        pill.appearance = appearance
        let pillWidth = pill.preferredWidth()
        pill.frame = NSRect(x: 0, y: 0, width: pillWidth, height: 34)

        let cardWidth: CGFloat = 390
        let card = CardView(frame: NSRect(x: 0, y: 0, width: cardWidth, height: 120))
        card.snapshot = snapshot
        card.offline = false
        card.appearance = appearance
        let cardHeight = card.preferredHeight(width: cardWidth)
        card.frame = NSRect(x: 0, y: 0, width: cardWidth, height: cardHeight)

        guard let pillImage = rasterize(pill, scale: 2),
              let cardImage = rasterize(card, scale: 2) else {
            ok = false
            return
        }

        let scale: CGFloat = 2
        let canvasWidth: CGFloat = 1200
        let gap: CGFloat = 28
        let contentHeight = pill.bounds.height + gap + card.bounds.height
        let canvasHeight = max(760, contentHeight + 140)

        guard let canvas = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(canvasWidth * scale),
            pixelsHigh: Int(canvasHeight * scale),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            ok = false
            return
        }
        // Set the logical size BEFORE creating the context: the context derives
        // its scale from it, which is what makes the 2x canvas crisp.
        canvas.size = NSSize(width: canvasWidth, height: canvasHeight)
        guard let context = NSGraphicsContext(bitmapImageRep: canvas) else {
            ok = false
            return
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = NSImageInterpolation.high

        let fullRect = NSRect(x: 0, y: 0, width: canvasWidth, height: canvasHeight)
        NSGradient(colors: [
            NSColor(calibratedRed: 0.973, green: 0.977, blue: 0.985, alpha: 1.0),
            NSColor(calibratedRed: 0.933, green: 0.943, blue: 0.961, alpha: 1.0),
        ])?.draw(in: fullRect, angle: -90)

        // Two soft studio lights: one cool accent, one neutral, both fully
        // inside the canvas so the composition never looks cropped.
        NSColor.controlAccentColor.withAlphaComponent(0.05).setFill()
        NSBezierPath(ovalIn: NSRect(x: canvasWidth * 0.58, y: canvasHeight * 0.46,
                                    width: canvasWidth * 0.56, height: canvasWidth * 0.56)).fill()
        NSColor.white.withAlphaComponent(0.55).setFill()
        NSBezierPath(ovalIn: NSRect(x: canvasWidth * 0.06, y: canvasHeight * 0.05,
                                    width: canvasWidth * 0.42, height: canvasWidth * 0.42)).fill()

        // Integer point origins keep the 2x bitmaps pixel-aligned when composited.
        let contentTop = ((canvasHeight - contentHeight) / 2).rounded()
        let cardRect = NSRect(x: ((canvasWidth - card.bounds.width) / 2).rounded(),
                              y: contentTop,
                              width: card.bounds.width,
                              height: card.bounds.height)
        let pillRect = NSRect(x: ((canvasWidth - pill.bounds.width) / 2).rounded(),
                              y: contentTop + card.bounds.height + gap,
                              width: pill.bounds.width,
                              height: pill.bounds.height)

        func drawWithShadow(_ image: NSImage, in rect: NSRect, radius: CGFloat, offsetY: CGFloat) {
            let shadow = NSShadow()
            shadow.shadowColor = NSColor(calibratedWhite: 0.12, alpha: 0.20)
            shadow.shadowBlurRadius = radius
            shadow.shadowOffset = NSSize(width: 0, height: offsetY)
            NSGraphicsContext.saveGraphicsState()
            shadow.set()
            image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1.0, respectFlipped: true, hints: nil)
            NSGraphicsContext.restoreGraphicsState()
        }

        drawWithShadow(cardImage, in: cardRect, radius: 28, offsetY: -14)
        drawWithShadow(pillImage, in: pillRect, radius: 22, offsetY: -8)

        NSGraphicsContext.restoreGraphicsState()

        guard let png = canvas.representation(using: .png, properties: [:]) else {
            ok = false
            return
        }
        do {
            let url = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            try png.write(to: url, options: [.atomic])
        } catch {
            ok = false
        }
    }
    return ok
}

// MARK: - Entry point

let arguments = CommandLine.arguments
if let previewIndex = arguments.firstIndex(of: "--render-preview") {
    let output = arguments.count > previewIndex + 1
        ? arguments[previewIndex + 1]
        : "assets/capsule.png"
    let success = renderPreview(to: output)
    if success {
        print("deskward capsule preview written to \(output)")
        exit(0)
    }
    FileHandle.standardError.write(Data("deskward capsule preview failed\n".utf8))
    exit(1)
}

if let verifyIndex = arguments.firstIndex(of: "--verify-alpha") {
    guard arguments.count > verifyIndex + 1 else {
        FileHandle.standardError.write(Data("usage: DeskwardCapsule --verify-alpha <png>\n".utf8))
        exit(2)
    }
    let path = arguments[verifyIndex + 1]
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        FileHandle.standardError.write(Data("could not read \(path)\n".utf8))
        exit(2)
    }
    let width = image.width
    let height = image.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let space = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let context = CGContext(
        data: &pixels,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: space,
        bitmapInfo: info
    ) else {
        exit(2)
    }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var minimum = 255
    var transparent = 0
    for index in stride(from: 3, to: pixels.count, by: 4) {
        let alpha = Int(pixels[index])
        if alpha < minimum { minimum = alpha }
        if alpha != 255 { transparent += 1 }
    }
    print("deskward capsule alpha: min=\(minimum) nonOpaque=\(transparent) pixels=\(width)x\(height)")
    exit(minimum == 255 ? 0 : 1)
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.run()
