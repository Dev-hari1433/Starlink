import 'dart:io';

/// The "Send with Starlink" entry of the Windows Explorer context menu. Lives
/// in the current user's registry, so no administrator rights are needed.
abstract final class ExplorerMenu {
  static const _keys = [
    r'HKCU\Software\Classes\*\shell\Starlink',
    r'HKCU\Software\Classes\Directory\shell\Starlink',
  ];

  /// An app from the Microsoft Store has a registry of its own, which Explorer
  /// does not read.
  static bool isPackaged(String executable) =>
      executable.toLowerCase().contains(r'\windowsapps\');

  static Future<bool> isRegistered() async {
    for (final key in _keys) {
      final result = await Process.run('reg', ['query', key]);
      if (result.exitCode != 0) return false;
    }
    return true;
  }

  /// Arguments for `reg.exe`, one list per call.
  static List<List<String>> registerCommands(String executable) => [
    for (final key in _keys) ...[
      ['add', key, '/ve', '/d', 'Send with Starlink', '/f'],
      ['add', key, '/v', 'Icon', '/d', executable, '/f'],
      // One start per selected file, without the limit of 15 files.
      ['add', key, '/v', 'MultiSelectModel', '/d', 'Player', '/f'],
      ['add', '$key\\command', '/ve', '/d', '"$executable" "%1"', '/f'],
    ],
  ];

  static List<List<String>> unregisterCommands() => [
    for (final key in _keys) ['delete', key, '/f'],
  ];

  static Future<void> register(String executable) async {
    for (final command in registerCommands(executable)) {
      final result = await Process.run('reg', command);
      if (result.exitCode != 0) {
        throw ProcessException('reg', command, '${result.stderr}'.trim());
      }
    }
  }

  static Future<void> unregister() async {
    for (final command in unregisterCommands()) {
      // Fails for a key that is already gone, which is fine.
      await Process.run('reg', command);
    }
  }
}
