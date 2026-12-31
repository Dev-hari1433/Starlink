import UIKit
import UniformTypeIdentifiers

/// Copies what another app shares into the App Group, where Starlink picks it
/// up the next time it opens.
final class ShareViewController: UIViewController {
  private let label = UILabel()

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    label.text = "Getting your files ready"
    label.font = .preferredFont(forTextStyle: .headline)
    label.adjustsFontForContentSizeCategory = true
    label.textAlignment = .center
    label.numberOfLines = 0
    label.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(label)
    NSLayoutConstraint.activate([
      label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      label.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      label.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
    ])
    collect()
  }

  private func collect() {
    let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
    let providers = items.flatMap { $0.attachments ?? [] }
    let folder: URL
    do {
      folder = try SharedInbox.begin()
    } catch {
      finish("Starlink could not store the files.", failed: true)
      return
    }
    let group = DispatchGroup()
    let queue = DispatchQueue(label: "app.starlink.share")
    var copied = 0
    for provider in providers {
      group.enter()
      _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.item.identifier) { url, _ in
        // The file is gone once this block returns, so copy it here.
        queue.sync {
          if let url, Self.copy(url, into: folder) { copied += 1 }
        }
        group.leave()
      }
    }
    group.notify(queue: .main) { [weak self] in
      if copied == providers.count, copied > 0, (try? SharedInbox.finish(folder)) != nil {
        self?.finish("Ready. Open Starlink to choose who gets it.", failed: false)
      } else {
        SharedInbox.discard(folder)
        self?.finish("Some of these items could not be read.", failed: true)
      }
    }
  }

  private static func copy(_ url: URL, into folder: URL) -> Bool {
    let files = FileManager.default
    var target = folder.appendingPathComponent(url.lastPathComponent)
    var number = 2
    while files.fileExists(atPath: target.path) {
      let base = url.deletingPathExtension().lastPathComponent
      let name = "\(base) \(number)"
      target = folder.appendingPathComponent(name).appendingPathExtension(url.pathExtension)
      number += 1
    }
    return (try? files.copyItem(at: url, to: target)) != nil
  }

  private func finish(_ message: String, failed: Bool) {
    label.text = message
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
      if failed {
        self?.extensionContext?.cancelRequest(withError: CocoaError(.fileReadUnknown))
      } else {
        self?.extensionContext?.completeRequest(returningItems: nil)
      }
    }
  }
}
