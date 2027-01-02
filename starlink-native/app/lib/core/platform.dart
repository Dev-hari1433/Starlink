import 'dart:async';
import 'dart:typed_data';

import '../src/rust/api/types.dart';

/// Something the user chose to send.
class StagedItem {
  const StagedItem.path(
    String this.path, {
    required this.label,
    this.size,
    this.isCopy = false,
  }) : data = null,
       isImage = false;
  const StagedItem.text(Uint8List this.data, {required this.label})
    : path = null,
      size = null,
      isCopy = false,
      isImage = false;
  const StagedItem.image(Uint8List this.data, {required this.label})
    : path = null,
      size = null,
      isCopy = false,
      isImage = true;

  final String? path;
  final Uint8List? data;
  final String label;
  final int? size;
  final bool isImage;

  /// The app had to copy it into its own storage. Goes away once it is sent.
  final bool isCopy;

  Payload toPayload() => Payload(
    path: path,
    name: isImage ? 'screenshot.png' : 'clipboard.txt',
    data: data ?? Uint8List(0),
  );
}

/// What the background service and the tray show.
class ActivitySummary {
  const ActivitySummary({
    required this.active,
    required this.title,
    required this.text,
    required this.percent,
    required this.paused,
  });

  static const idle = ActivitySummary(
    active: false,
    title: '',
    text: '',
    percent: 0,
    paused: false,
  );

  final bool active;
  final String title;
  final String text;
  final int percent;
  final bool paused;

  @override
  bool operator ==(Object other) =>
      other is ActivitySummary &&
      active == other.active &&
      title == other.title &&
      text == other.text &&
      percent == other.percent &&
      paused == other.paused;

  @override
  int get hashCode => Object.hash(active, title, text, percent, paused);
}

/// Commands that arrive from outside the window.
sealed class PlatformEvent {
  const PlatformEvent();
}

/// Files from a share sheet, the Explorer menu or a second start of the app.
class FilesArrived extends PlatformEvent {
  const FilesArrived(this.items);
  final List<StagedItem> items;
}

class PauseRequested extends PlatformEvent {
  const PauseRequested();
}

class ResumeRequested extends PlatformEvent {
  const ResumeRequested();
}

class CancelRequested extends PlatformEvent {
  const CancelRequested();
}

/// The direct network that [PlatformServices.startBoost] opened has ended.
class BoostEnded extends PlatformEvent {
  const BoostEnded();
}

/// Mobile data can be used next to Wi-Fi, or no longer can (`null`).
class MobileNetworkChanged extends PlatformEvent {
  const MobileNetworkChanged(this.handle);
  final int? handle;
}

/// A Wi-Fi network of this phone for another device to join.
class BoostNetwork {
  const BoostNetwork({
    required this.name,
    required this.password,
    required this.frequencyMhz,
  });

  final String name;
  final String password;

  /// Zero when Android does not say.
  final int frequencyMhz;
}

/// Everything the app needs from the operating system.
abstract class PlatformServices {
  bool get isDesktop;
  bool get canScan;

  /// Whether the Explorer entry can be managed here.
  bool get hasExplorerMenu;

  /// Whether this device can offer a Wi-Fi network of its own.
  bool get canBoost;

  /// Whether mobile data can be used next to Wi-Fi.
  bool get hasMobileData;

  Stream<PlatformEvent> get events;

  Future<List<StagedItem>> pickFiles();
  Future<List<StagedItem>> pickFolder();
  Future<String?> pickSaveFolder();

  /// Whether the folder for received files can be changed.
  bool get canPickSaveFolder;

  /// Deletes the copy behind an item with [StagedItem.isCopy].
  Future<void> releaseCopy(String path);
  Future<List<StagedItem>> describe(List<String> paths);

  /// The clipboard as something to send. `null` when it is empty.
  Future<StagedItem?> readClipboard();
  Future<void> copyText(String text);

  /// Puts a received clipboard file back on the clipboard.
  Future<void> copyFileContent(String path);
  Future<String?> readText(String path);

  Future<void> openFolder(String path);
  Future<void> shareFiles(List<String> paths);
  Future<void> openLink(Uri link);

  Future<void> notify({required int id, required String title, String? body});
  Future<void> updateActivity(ActivitySummary summary);
  Future<void> setExplorerMenu(bool enabled);

  /// Opens a network for one computer. Throws what the person should do when
  /// that fails.
  Future<BoostNetwork> startBoost();
  Future<void> stopBoost();

  /// Keeps mobile data up next to Wi-Fi. Answers with [MobileNetworkChanged].
  Future<void> useMobileData(bool wanted);

  /// The Wi-Fi this device is on. `null` without one, or when unknown.
  Future<WifiView?> wifiLink();
}
