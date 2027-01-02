import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:pasteboard/pasteboard.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'format.dart';
import 'platform.dart';

/// The parts that work the same on desktops and phones.
abstract class SharedPlatform implements PlatformServices {
  static const _previewBytes = 64 * 1024;

  final eventSink = StreamController<PlatformEvent>.broadcast();
  final _notifications = FlutterLocalNotificationsPlugin();

  @override
  Stream<PlatformEvent> get events => eventSink.stream;

  /// Notifications stay away while the person looks at the app.
  bool get isInForeground;

  /// Brings the app to the front after a tap on a notification.
  void onNotificationTap() {}

  Future<void> startNotifications() async {
    const apple = DarwinInitializationSettings();
    await _notifications.initialize(
      settings: const InitializationSettings(
        android: AndroidInitializationSettings('ic_stat_starlink'),
        iOS: apple,
        macOS: apple,
        linux: LinuxInitializationSettings(defaultActionName: 'Open'),
        windows: WindowsInitializationSettings(
          appName: 'Starlink',
          appUserModelId: 'Starlink.App',
          guid: '5f1c0f0e-6f0b-4f43-9d0e-3b8a0a6e7c21',
        ),
      ),
      onDidReceiveNotificationResponse: (_) => onNotificationTap(),
    );
    await _notifications
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.requestNotificationsPermission();
  }

  @override
  Future<void> notify({
    required int id,
    required String title,
    String? body,
  }) async {
    if (isInForeground) return;
    try {
      await _notifications.show(
        id: id,
        title: title,
        body: body,
        notificationDetails: const NotificationDetails(
          android: AndroidNotificationDetails(
            'offers',
            'Offers and results',
            importance: Importance.high,
            priority: Priority.high,
          ),
        ),
      );
    } on Object {
      // A desktop without a notification service still works.
    }
  }

  @override
  Future<void> releaseCopy(String path) async {}

  @override
  Future<List<StagedItem>> describe(List<String> paths) async {
    final items = <StagedItem>[];
    for (final path in paths) {
      final type = await FileSystemEntity.type(path);
      if (type == FileSystemEntityType.notFound) continue;
      final isFile = type == FileSystemEntityType.file;
      items.add(
        StagedItem.path(
          path,
          label: fileName(path),
          size: isFile ? await File(path).length() : null,
        ),
      );
    }
    return items;
  }

  @override
  Future<StagedItem?> readClipboard() async {
    final text = await Pasteboard.text;
    if (text != null && text.trim().isNotEmpty) {
      final label = text.trim().split('\n').first;
      return StagedItem.text(utf8.encode(text), label: label);
    }
    final image = await Pasteboard.image;
    if (image != null && image.isNotEmpty) {
      return StagedItem.image(image, label: 'Screenshot');
    }
    return null;
  }

  @override
  Future<void> copyText(String text) =>
      Clipboard.setData(ClipboardData(text: text));

  @override
  Future<void> copyFileContent(String path) async {
    if (!_isImage(path)) {
      return copyText(await File(path).readAsString());
    }
    if (isDesktop) {
      await Pasteboard.writeFiles([path]);
    } else {
      await Pasteboard.writeImage(await File(path).readAsBytes());
    }
  }

  @override
  Future<String?> readText(String path) async {
    if (_isImage(path)) return null;
    final file = File(path);
    if (!await file.exists()) return 'This note was moved or deleted.';
    final bytes = await file
        .openRead(0, _previewBytes)
        .fold(<int>[], (all, part) => all..addAll(part));
    return utf8.decode(bytes, allowMalformed: true);
  }

  @override
  Future<void> shareFiles(List<String> paths) async {
    await SharePlus.instance.share(
      ShareParams(files: [for (final path in paths) XFile(path)]),
    );
  }

  @override
  Future<void> openLink(Uri link) async {
    await launchUrl(link, mode: LaunchMode.externalApplication);
  }

  static bool _isImage(String path) => path.toLowerCase().endsWith('.png');
}
