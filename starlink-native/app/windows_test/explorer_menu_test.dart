// Writes to the real registry of the current user, on Windows only:
//   flutter test windows_test
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:starlink_app/core/explorer_menu.dart';

const _root = r'HKCU\Software\Classes';

Future<String?> _command(String kind) async {
  final result = await Process.run('reg', [
    'query',
    '$_root\\$kind\\shell\\Starlink\\command',
    '/ve',
  ]);
  return result.exitCode == 0 ? result.stdout as String : null;
}

void main() {
  test('the Explorer entry is added and removed again', () async {
    const program = r'C:\My Apps\Starlink\starlink_app.exe';
    addTearDown(ExplorerMenu.unregister);
    await ExplorerMenu.register(program);
    for (final kind in ['*', 'Directory']) {
      expect(await _command(kind), contains('"$program" "%1"'));
    }
    // A second time must not fail, for example after the app has moved.
    await ExplorerMenu.register(program);
    await ExplorerMenu.unregister();
    for (final kind in ['*', 'Directory']) {
      expect(await _command(kind), isNull);
    }
    await ExplorerMenu.unregister();
  });
}
