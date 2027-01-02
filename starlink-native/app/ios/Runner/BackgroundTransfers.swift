import BackgroundTasks
import UIKit

/// Asks iOS for time to go on when the app leaves the screen. iOS decides how
/// much it gives; a transfer that is cut off continues from its checkpoint.
final class BackgroundTransfers {
  static let shared = BackgroundTransfers()
  static let identifier = "app.starlink.starlinkApp.transfer"

  private var active = false
  private var assertion = UIBackgroundTaskIdentifier.invalid
  private var running: BGTask?

  /// Must run before the app has finished launching.
  func register() {
    BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.identifier, using: .main) {
      [weak self] task in self?.run(task)
    }
    NotificationCenter.default.addObserver(
      self, selector: #selector(enteredBackground),
      name: UIApplication.didEnterBackgroundNotification, object: nil)
  }

  func update(active: Bool) {
    self.active = active
    if active {
      begin()
    } else {
      BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
      running?.setTaskCompleted(success: true)
      running = nil
      end()
    }
  }

  @objc private func enteredBackground() {
    guard active else { return }
    let request = BGProcessingTaskRequest(identifier: Self.identifier)
    request.requiresNetworkConnectivity = true
    try? BGTaskScheduler.shared.submit(request)
  }

  private func run(_ task: BGTask) {
    guard active else {
      task.setTaskCompleted(success: true)
      return
    }
    running = task
    task.expirationHandler = { [weak self] in
      self?.running?.setTaskCompleted(success: false)
      self?.running = nil
    }
  }

  private func begin() {
    guard assertion == .invalid else { return }
    assertion = UIApplication.shared.beginBackgroundTask(withName: "transfer") { [weak self] in
      self?.end()
    }
  }

  private func end() {
    guard assertion != .invalid else { return }
    UIApplication.shared.endBackgroundTask(assertion)
    assertion = .invalid
  }
}
