import Flutter
import UIKit
import UniformTypeIdentifiers

/// The iOS half of `MobilePlatform` in Dart.
final class StarlinkChannel: NSObject, UIDocumentPickerDelegate {
  static let shared = StarlinkChannel()

  private var channel: FlutterMethodChannel?
  private var picking: FlutterResult?
  private let worker = DispatchQueue(label: "app.starlink.files", qos: .userInitiated)

  func attach(messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "app.starlink/native", binaryMessenger: messenger)
    channel.setMethodCallHandler { [weak self] call, result in self?.handle(call, result) }
    self.channel = channel
    NotificationCenter.default.addObserver(
      self, selector: #selector(announceShared),
      name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  /// The share extension cannot open the app, so the app looks for new files
  /// whenever it comes to the front.
  @objc private func announceShared() {
    if !SharedInbox.isEmpty { channel?.invokeMethod("shared", arguments: nil) }
  }

  func send(_ method: String) {
    channel?.invokeMethod(method, arguments: nil)
  }

  private func handle(_ call: FlutterMethodCall, _ result: @escaping FlutterResult) {
    switch call.method {
    case "deviceInfo":
      let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      result(["name": UIDevice.current.name, "downloadDir": documents.path])
    case "takeShared":
      worker.async {
        let paths = SharedInbox.take(into: Self.outgoing())
        DispatchQueue.main.async { result(paths) }
      }
    case "pickFolder":
      pickFolder(result)
    case "updateActivity":
      let values = call.arguments as? [String: Any]
      BackgroundTransfers.shared.update(active: values?["active"] as? Bool ?? false)
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  /// A new folder for copies the engine may read at any time.
  private static func outgoing() -> URL {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent("outgoing", isDirectory: true)
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  private func pickFolder(_ result: @escaping FlutterResult) {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    guard picking == nil, let host = scene?.windows.first?.rootViewController else {
      result([String]())
      return
    }
    picking = result
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
    picker.delegate = self
    host.present(picker, animated: true)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    picking?([String]())
    picking = nil
  }

  func documentPicker(
    _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
  ) {
    let result = picking
    picking = nil
    worker.async {
      // Access to the picked folder ends with this block, so copy it.
      var paths = [String]()
      var problem: Error?
      for url in urls {
        let allowed = url.startAccessingSecurityScopedResource()
        defer { if allowed { url.stopAccessingSecurityScopedResource() } }
        let target = Self.outgoing().appendingPathComponent(url.lastPathComponent)
        do {
          try FileManager.default.copyItem(at: url, to: target)
          paths.append(target.path)
        } catch {
          problem = error
        }
      }
      DispatchQueue.main.async {
        if let problem {
          result?(
            FlutterError(
              code: "copy",
              message: "The folder could not be read: \(problem.localizedDescription)",
              details: nil))
        } else {
          result?(paths)
        }
      }
    }
  }
}
