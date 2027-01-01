import 'dart:async';
import 'dart:io';

import 'package:file_selector/file_selector.dart' as selector;
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:url_launcher/url_launcher.dart';

import '../src/rust/api/types.dart';
import 'platform.dart';
import 'shared_platform.dart';

/// Android and iOS. The other half is `StarlinkChannel.kt` and
/// `StarlinkChannel.swift`.
class MobilePlatform extends SharedPlatform {
  MobilePlatform() {
    _channel.setMethodCallHandler(_onCall);
  }

  static const _channel = MethodChannel('app.starlink/native');

  @override
  bool get isDesktop => false;
  @override
  bool get canScan => true;
  @override
  bool get hasExplorerMenu => false;
  @override
  bool get isInForeground =>
      WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;

  /// Name of the device and the folder for received files.
  Future<({String name, String downloadDir})> deviceInfo() async {
    final info = await _channel.invokeMapMethod<String, String>('deviceInfo');
    return (name: info!['name']!, downloadDir: info['downloadDir']!);
  }

  /// Files shared from other apps before Dart was listening.
  Future<void> takeShared() async {
    final files = await _items('takeShared');
    if (files.isNotEmpty) eventSink.add(FilesArrived(files));
  }

  Future<Object?> _onCall(MethodCall call) async {
    switch (call.method) {
      case 'shared':
        await takeShared();
      case 'pause':
        eventSink.add(const PauseRequested());
      case 'resume':
        eventSink.add(const ResumeRequested());
      case 'cancel':
        eventSink.add(const CancelRequested());
    }
    return null;
  }

  Future<List<StagedItem>> _items(String method) async {
    final paths = await _channel.invokeListMethod<String>(method);
    return describe(paths ?? const []);
  }

  @override
  Future<List<StagedItem>> pickFiles() async {
    if (Platform.isAndroid) return _items('pickFiles');
    final files = await selector.openFiles();
    return describe([for (final file in files) file.path]);
  }

  @override
  Future<List<StagedItem>> pickFolder() => _items('pickFolder');

  /// Phones save to one fixed, visible place.
  @override
  Future<String?> pickSaveFolder() async => null;

  @override
  Future<void> openFolder(String path) async {
    if (Platform.isAndroid) {
      await _channel.invokeMethod<void>('openDownloads');
    } else {
      final dir = File(path).parent.path;
      await launchUrl(Uri(scheme: 'shareddocuments', path: dir));
    }
  }

  @override
  Future<void> updateActivity(ActivitySummary summary) =>
      _channel.invokeMethod<void>('updateActivity', {
        'active': summary.active,
        'title': summary.title,
        'text': summary.text,
        'percent': summary.percent,
        'paused': summary.paused,
      });

  @override
  Future<void> setExplorerMenu(bool enabled) async {}

  @override
  Future<WifiView?> wifiLink() async {
    if (!Platform.isAndroid) return null;
    final link = await _channel.invokeMapMethod<String, int>('wifiLink');
    final megabits = link?['megabits'] ?? 0;
    return link == null
        ? null
        : WifiView(
            frequencyMhz: link['frequency'],
            megabits: megabits > 0 ? megabits : null,
          );
  }
}
