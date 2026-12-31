import Foundation

/// The folder that the share extension and the app have in common. Each share
/// is one folder, renamed into place when it is complete.
enum SharedInbox {
  static let group = "group.app.starlink.starlinkApp"

  private static var root: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("inbox", isDirectory: true)
  }

  private static func complete() -> [URL] {
    guard let root else { return [] }
    let found = try? FileManager.default.contentsOfDirectory(
      at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)
    return found ?? []
  }

  static var isEmpty: Bool { complete().isEmpty }

  /// Moves everything that was shared into `folder` and returns the paths.
  static func take(into folder: URL) -> [String] {
    let files = FileManager.default
    var paths = [String]()
    for share in complete() {
      let target = folder.appendingPathComponent(share.lastPathComponent, isDirectory: true)
      guard (try? files.moveItem(at: share, to: target)) != nil else { continue }
      let items = try? files.contentsOfDirectory(at: target, includingPropertiesForKeys: nil)
      paths += (items ?? []).map(\.path)
    }
    return paths
  }

  /// Starts a share. The app does not see it before `finish`.
  static func begin() throws -> URL {
    guard let root else { throw CocoaError(.fileNoSuchFile) }
    let folder = root.appendingPathComponent(".\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  static func finish(_ folder: URL) throws {
    let name = String(folder.lastPathComponent.dropFirst())
    let target = folder.deletingLastPathComponent().appendingPathComponent(name)
    try FileManager.default.moveItem(at: folder, to: target)
  }

  static func discard(_ folder: URL) {
    try? FileManager.default.removeItem(at: folder)
  }
}
