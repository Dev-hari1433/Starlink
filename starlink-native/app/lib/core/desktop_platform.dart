import 'dart:async';
import 'dart:io';
import 'dart:ui' show Size;

import 'package:file_selector/file_selector.dart' as selector;
import 'package:tray_manager/tray_manager.dart';
import 'package:window_manager/window_manager.dart';

import '../src/rust/api/engine.dart' as engine;
import '../src/rust/api/types.dart';
import 'explorer_menu.dart';
import 'platform.dart';
import 'shared_platform.dart';

/// Windows, macOS and Linux.
class DesktopPlatform extends SharedPlatform {
  TrayIcon? _tray;
  Menu? _menu;

  /// Called by "Quit" in the tray menu before the process ends.
  Future<void> Function()? onQuit;

  Window? get _window =>
      WindowManager.instance.getCurrent() ??
      WindowManager.instance.getAll().firstOrNull;

  @override
  bool get isDesktop => true;
  @override
  bool get canScan => Platform.isMacOS;
  @override
  bool get hasExplorerMenu =>
      Platform.isWindows &&
      !ExplorerMenu.isPackaged(Platform.resolvedExecutable);
  @override
  bool get isInForeground =>
      (_window?.isVisible ?? false) && (_window?.isFocused ?? false);
  @override
  void onNotificationTap() => showWindow();

  void showWindow() => _window
    ?..show()
    ..restore()
    ..focus();

  /// Keeps receiving in the tray after the window is closed. Without a tray,
  /// closing the window ends the app as usual.
  void startTray() {
    final window = _window;
    final tray = TrayIcon.create();
    final menu = Menu.create();
    if (window == null || tray == null || menu == null) return;
    window.minimumSize = const Size(400, 560).toNative();
    tray
      ..icon = ImageAsset.fromAsset('assets/tray.png')
      ..setTooltip('Starlink')
      ..addListener((event) {
        if (event is TrayIconClickedEvent) showWindow();
      });
    void entry(String label, void Function() action) {
      final item = MenuItem.createWithLabelAndType(label, MenuItemType.normal);
      if (item == null) return;
      item.addListener((event) {
        if (event is MenuItemClickedEvent) action();
      });
      menu.addItem(item);
    }

    entry('Open Starlink', showWindow);
    entry('Quit', () => unawaited(quit()));
    tray
      ..setContextMenu(menu)
      ..setContextMenuTrigger(ContextMenuTrigger.rightClicked);
    if (!tray.setVisible(true)) return;
    _tray = tray;
    _menu = menu;
    window.addListener((event) {
      if (event is WindowCloseRequestedEvent) {
        event.request.cancel();
        window.hide();
      }
    });
  }

  Future<void> quit() async {
    _tray?.setVisible(false);
    await onQuit?.call();
    exit(0);
  }

  @override
  Future<List<StagedItem>> pickFiles() async {
    final files = await selector.openFiles();
    return describe([for (final file in files) file.path]);
  }

  @override
  Future<List<StagedItem>> pickFolder() async {
    final path = await selector.getDirectoryPath();
    return path == null ? const [] : describe([path]);
  }

  @override
  bool get canPickSaveFolder => true;

  @override
  Future<String?> pickSaveFolder() =>
      selector.getDirectoryPath(confirmButtonText: 'Save here');

  @override
  Future<void> openFolder(String path) async {
    final isDir = FileSystemEntity.isDirectorySync(path);
    if (Platform.isWindows) {
      final native = path.replaceAll('/', r'\');
      await Process.start('explorer.exe', [isDir ? native : '/select,$native']);
    } else if (Platform.isMacOS) {
      await Process.start('open', isDir ? [path] : ['-R', path]);
    } else {
      await Process.start('xdg-open', [isDir ? path : File(path).parent.path]);
    }
  }

  @override
  Future<void> updateActivity(ActivitySummary summary) async =>
      _tray?.setTooltip(
        summary.active ? '${summary.title}, ${summary.percent}%' : 'Starlink',
      );

  @override
  Future<WifiView?> wifiLink() => engine.wifiLink();

  @override
  bool get canBoost => false;
  @override
  bool get hasMobileData => false;
  @override
  Future<BoostNetwork> startBoost() => throw UnsupportedError('phones only');
  @override
  Future<void> stopBoost() async {}
  @override
  Future<void> useMobileData(bool wanted) async {}

  @override
  Future<void> setExplorerMenu(bool enabled) => enabled
      ? ExplorerMenu.register(Platform.resolvedExecutable)
      : ExplorerMenu.unregister();

  /// Keeps the native menu alive for as long as the tray shows it.
  bool get hasTray => _tray != null && _menu != null;
}
