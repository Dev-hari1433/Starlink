import 'dart:async';
import 'dart:typed_data';

import '../src/rust/api/types.dart';

/// Something the user chose to send.
class StagedItem {
  const StagedItem.path(String this.path, {required this.label, this.size})
    : data = null,
      isImage = false;
  const StagedItem.text(Uint8List this.data, {required this.label})
    : path = null,
      size = null,
      isImage = false;
  const StagedItem.image(Uint8List this.data, {required this.label})
    : path = null,
      size = null,
      isImage = true;

  final String? path;
  final Uint8List? data;
  final String label;
  final int? size;
  final bool isImage;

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

/// Everything the app needs from the operating system.
abstract class PlatformServices {
  bool get isDesktop;
  bool get canScan;

  /// Whether the Explorer entry can be managed here.
  bool get hasExplorerMenu;

  Stream<PlatformEvent> get events;

  Future<List<StagedItem>> pickFiles();
  Future<List<StagedItem>> pickFolder();
  Future<String?> pickSaveFolder();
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

  /// The Wi-Fi this device is on. `null` without one, or when unknown.
  Future<WifiView?> wifiLink();
}
