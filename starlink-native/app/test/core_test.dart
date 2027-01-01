import 'dart:io';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:starlink_app/core/app_model.dart';
import 'package:starlink_app/core/explorer_menu.dart';
import 'package:starlink_app/core/format.dart';
import 'package:starlink_app/core/single_instance.dart';
import 'package:starlink_app/core/theme.dart';
import 'package:starlink_app/core/ticket.dart';
import 'package:starlink_app/core/windows_state.dart';
import 'package:starlink_app/src/rust/api/types.dart';

double contrast(Color a, Color b) {
  final (x, y) = (a.computeLuminance(), b.computeLuminance());
  return (max(x, y) + 0.05) / (min(x, y) + 0.05);
}

void main() {
  test('text has at least 4.5:1 contrast in both themes', () {
    for (final brightness in Brightness.values) {
      final theme = starlinkTheme(brightness);
      final scheme = theme.colorScheme;
      final tones = theme.extension<Tones>()!;
      final backgrounds = [
        scheme.surface,
        scheme.surfaceContainer,
        scheme.surfaceContainerHighest,
      ];
      final inks = [
        scheme.onSurface,
        scheme.onSurfaceVariant,
        scheme.primary,
        scheme.error,
        tones.muted,
        tones.success,
        tones.warning,
      ];
      for (final background in backgrounds) {
        for (final ink in inks) {
          expect(
            contrast(ink, background),
            greaterThanOrEqualTo(4.5),
            reason: '$brightness $ink on $background',
          );
        }
      }
      expect(
        contrast(scheme.onPrimary, scheme.primary),
        greaterThanOrEqualTo(4.5),
      );
      expect(
        contrast(scheme.onPrimaryContainer, scheme.primaryContainer),
        greaterThanOrEqualTo(4.5),
      );
    }
  });

  test('sizes, speeds and names read well', () {
    expect(formatBytes(999), '999 B');
    expect(formatBytes(1536000), '1.5 MB');
    expect(formatBytes(47400000000), '47 GB');
    expect(formatBits(154000000), '1.23 Gbps');
    expect(formatBits(1000000), '8 Mbps');
    expect(formatDuration(61000), '1:01 min');
    expect(fileName(r'C:\Users\me\a b.txt'), 'a b.txt');
    expect(fileName('/home/me/folder/'), 'folder');
  });

  test('codes and tickets are recognized', () {
    expect(ParsedTarget.parse(' k7m 2qx ')?.target.value, 'K7M2QX');
    expect(ParsedTarget.parse('k7m2qx')?.target.kind, TargetKind.code);
    final offer = ParsedTarget.parse('starlink1:abc')!;
    expect(offer.target.kind, TargetKind.ticket);
    expect(offer.isInbox, false);
    final inbox = ParsedTarget.parse(inboxLink('starlink1:abc'))!;
    expect(inbox.isInbox, true);
    expect(inbox.target.value, 'starlink1:abc');
    for (final nonsense in ['', 'hello world', 'K7M2Q', 'https://x.org']) {
      expect(ParsedTarget.parse(nonsense), isNull, reason: nonsense);
    }
  });

  test('engine errors become plain sentences', () {
    expect(
      readableError(Exception('no nearby device matches K7M2QX')),
      'No nearby device matches K7M2QX',
    );
  });

  test('the Explorer menu stays within the current user', () {
    final commands = ExplorerMenu.registerCommands(r'C:\My Apps\starlink.exe');
    for (final command in [...commands, ...ExplorerMenu.unregisterCommands()]) {
      expect(command[1], startsWith(r'HKCU\Software\Classes\'));
      expect(command.last, '/f');
    }
    expect(
      commands.map((command) => command[command.length - 2]),
      contains(r'"C:\My Apps\starlink.exe" "%1"'),
    );
  });

  test('apps from the Store do not touch the registry of Explorer', () {
    const store =
        r'C:\Program Files\WindowsApps\Starlink_1.0.0.0_x64__abc\starlink_app.exe';
    expect(ExplorerMenu.isPackaged(store), isTrue);
    expect(
      ExplorerMenu.isPackaged(
        r'C:\Users\a\AppData\Local\Programs\Starlink\starlink_app.exe',
      ),
      isFalse,
    );
  });

  test('Windows state moves to the local folder once', () async {
    expect(WindowsState.locate({}), isNull);
    final root = await Directory.systemTemp.createTemp('starlink-state');
    addTearDown(() => root.delete(recursive: true));
    final old = Directory('${root.path}/roaming');
    await Directory('${old.path}/engine').create(recursive: true);
    await File('${old.path}/engine/identity').writeAsString('me');
    await File('${old.path}/shared_preferences.json').writeAsString('{}');

    final state = WindowsState(Directory('${root.path}/Starlink'));
    await state.adopt(old);
    final identity = File('${state.engine.path}/identity');
    expect(await identity.readAsString(), 'me');
    expect(File('${state.preferences.fileName}.json').existsSync(), isTrue);

    await identity.writeAsString('newer');
    await Directory('${old.path}/engine').create();
    await state.adopt(old);
    expect(await identity.readAsString(), 'newer');
  });

  test('a second start hands over its files', () async {
    final dir = await Directory.systemTemp.createTemp('starlink');
    addTearDown(() => dir.delete(recursive: true));
    // Left behind by an app that crashed.
    await File('${dir.path}/instance.json')
        .writeAsString('{"port": 1, "token": "old"}');
    final first = await SingleInstance.claim(dir, const []);
    expect(first, isNotNull);
    final received = first!.paths.first;
    expect(await SingleInstance.claim(dir, ['/tmp/a b.txt']), isNull);
    expect(await received, ['/tmp/a b.txt']);
    await first.close();
  });
}
