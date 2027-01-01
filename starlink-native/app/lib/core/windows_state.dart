import 'dart:io';

import 'package:shared_preferences_windows/shared_preferences_windows.dart';

/// Everything the app keeps on Windows lives in `%LOCALAPPDATA%\Starlink`:
/// never next to the program, and never in a profile that roams.
class WindowsState {
  const WindowsState(this.dir);

  final Directory dir;

  static WindowsState? locate(Map<String, String> environment) {
    final local = environment['LOCALAPPDATA'];
    return local == null || local.isEmpty
        ? null
        : WindowsState(Directory('$local\\Starlink'));
  }

  Directory get engine =>
      Directory('${dir.path}${Platform.pathSeparator}engine');

  SharedPreferencesWindowsOptions get preferences =>
      SharedPreferencesWindowsOptions(
        fileName: '${dir.path}${Platform.pathSeparator}settings',
      );

  /// Takes over what versions before 1.0 kept in [old]: the identity that other
  /// devices trust, unfinished transfers and the settings.
  Future<void> adopt(Directory old) async {
    final separator = Platform.pathSeparator;
    await dir.create(recursive: true);
    try {
      final engineBefore = Directory('${old.path}${separator}engine');
      if (!await engine.exists() && await engineBefore.exists()) {
        await engineBefore.rename(engine.path);
      }
      final before = File('${old.path}${separator}shared_preferences.json');
      final now = File('${dir.path}${separator}settings.json');
      if (!await now.exists() && await before.exists()) {
        await before.copy(now.path);
      }
    } on FileSystemException {
      // An old version still runs. Starting fresh is better than not at all.
    }
  }
}
