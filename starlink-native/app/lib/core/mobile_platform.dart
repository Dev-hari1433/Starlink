import 'dart:async';
import 'dart:convert';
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
  bool get canBoost => Platform.isAndroid;
  @override
  bool get hasMobileData => Platform.isAndroid;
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
      case 'boostEnded':
        eventSink.add(const BoostEnded());
      case 'mobileNetwork':
        eventSink.add(MobileNetworkChanged(call.arguments as int?));
    }
    return null;
  }

  Future<List<StagedItem>> _items(String method) async {
    final found = await _channel.invokeListMethod<Object>(method) ?? const [];
    final items = <StagedItem>[];
    for (final item in found) {
      switch (item) {
        // iOS: a file the app can read.
        case final String path:
          items.addAll(await describe([path]));
        case {'text': final String text}:
          final label = text.trim().split('\n').first;
          items.add(StagedItem.text(utf8.encode(text), label: label));
        case {
          'path': final String path,
          'label': final String label,
          'size': final int? size,
          'copy': final bool isCopy,
        }:
          items.add(
            StagedItem.path(path, label: label, size: size, isCopy: isCopy),
          );
      }
    }
    return items;
  }

  @override
  Future<void> releaseCopy(String path) async {
    if (Platform.isAndroid) {
      await _channel.invokeMethod<void>('releaseFile', path);
    }
  }

  @override
  Future<List<StagedItem>> pickFiles() async {
    if (Platform.isAndroid) return _items('pickFiles');
    final files = await selector.openFiles();
    return describe([for (final file in files) file.path]);
  }

  @override
  Future<List<StagedItem>> pickFolder() => _items('pickFolder');

  @override
  bool get canPickSaveFolder => Platform.isAndroid;

  @override
  Future<String?> pickSaveFolder() async {
    if (!Platform.isAndroid) return null;
    try {
      return await _channel.invokeMethod<String>('pickSaveFolder');
    } on PlatformException catch (error) {
      throw Exception(error.message ?? 'Android gave no reason.');
    }
  }

  /// Hands over the received files themselves, not copies of them.
  @override
  Future<void> shareFiles(List<String> paths) async {
    if (Platform.isAndroid &&
        await _channel.invokeMethod<bool>('shareFiles', paths) == true) {
      return;
    }
    await super.shareFiles(paths);
  }

  @override
  Future<void> openFolder(String path) async {
    if (Platform.isAndroid) {
      final isFolder = await FileSystemEntity.isDirectory(path);
      final folder = isFolder ? path : File(path).parent.path;
      await _channel.invokeMethod<void>('openFolder', folder);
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
  Future<BoostNetwork> startBoost() async {
    try {
      final network = await _channel.invokeMapMethod<String, Object>(
        'startBoost',
      );
      return BoostNetwork(
        name: network!['name']! as String,
        password: network['password']! as String,
        frequencyMhz: network['frequency']! as int,
      );
    } on PlatformException catch (error) {
      throw Exception(error.message ?? 'Android gave no reason.');
    }
  }

  @override
  Future<void> stopBoost() => _channel.invokeMethod<void>('stopBoost');

  @override
  Future<void> useMobileData(bool wanted) async {
    if (!Platform.isAndroid) return;
    await _channel.invokeMethod<void>('useMobileData', wanted);
  }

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
