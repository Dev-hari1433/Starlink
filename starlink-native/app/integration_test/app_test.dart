// The whole app on a real system: its screens, the native code and the engine.
//   flutter test integration_test -d linux      (or windows, macos, a phone)
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:starlink_app/core/ticket.dart';
import 'package:starlink_app/features/pairing/prompts.dart';
import 'package:starlink_app/main.dart' as app;
import 'package:starlink_app/src/rust/api/engine.dart';
import 'package:starlink_app/src/rust/api/types.dart';

Future<void> _until(WidgetTester tester, Finder finder) async {
  final end = DateTime.now().add(const Duration(minutes: 2));
  while (finder.evaluate().isEmpty) {
    if (DateTime.now().isAfter(end)) {
      final seen = find
          .byType(Text)
          .evaluate()
          .map((element) => (element.widget as Text).data);
      fail('$finder did not appear. On screen: ${seen.toList()}');
    }
    await tester.pump(const Duration(milliseconds: 100));
  }
  await tester.pump(const Duration(milliseconds: 400));
}

/// Scrolls to it first, as a person on a small phone would.
Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump(const Duration(milliseconds: 400));
  await tester.tap(finder);
}

void main() {
  WidgetController.hitTestWarningShouldBeFatal = true;
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('another device sends a file to this app', (tester) async {
    await app.main(const []);
    // Phones have a tab for it, computers a button.
    await _until(tester, find.text('Receive'));
    final bar = find.byType(NavigationBar);
    await _tap(
      tester,
      bar.evaluate().isEmpty
          ? find.text('Show my code')
          : find.descendant(of: bar, matching: find.text('Receive')),
    );
    await _until(tester, find.text('QR code'));
    await _tap(tester, find.text('QR code'));
    await _until(tester, find.byType(TicketQr));
    final link = tester.widget<TicketQr>(find.byType(TicketQr)).data;

    // macOS names the folder but does not create it.
    final temporary = await getTemporaryDirectory();
    await temporary.create(recursive: true);
    final root = await temporary.createTemp('peer');
    addTearDown(() => root.delete(recursive: true));
    final source = File('${root.path}/holiday.bin');
    final content = Uint8List(48 * 1024 * 1024 + 7);
    for (var i = 0; i < content.length; i++) {
      content[i] = (i * 31 + (i >> 13)) & 0xff;
    }
    await source.writeAsBytes(content);
    final peer = await Engine.start(
      config: EngineConfig(
        deviceName: 'Test phone',
        stateDir: '${root.path}/state',
        downloadDir: root.path,
        mode: Mode.auto,
        internet: false,
        discovery: false,
      ),
    );
    await peer.send(
      payloads: [Payload(path: source.path, name: '', data: Uint8List(0))],
      target: ParsedTarget.parse(link)!.target,
    );

    await _until(tester, find.text('Accept'));
    expect(find.textContaining('Test phone'), findsWidgets);
    await _tap(tester, find.text('Accept'));
    while (find.text('Accept').evaluate().isNotEmpty) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    await tester.tap(find.text('Transfers').last);
    await _until(tester, find.textContaining('Received', findRichText: true));

    final paths = await peer.watchTransfers().firstWhere(
      (views) => views.single.phase == Phase.completed,
    );
    expect(paths.single.verifiedBytes, content.length);
    await peer.shutdown();
  });

  // Writing through a path in Android's shared storage is slow. The engine must
  // really get around that on a real system.
  testWidgets('files are written directly to shared storage', (tester) async {
    final temporary = await getTemporaryDirectory();
    final state = await temporary.createTemp('disk');
    addTearDown(() => state.delete(recursive: true));
    final engine = await Engine.start(
      config: EngineConfig(
        deviceName: 'Disk test',
        stateDir: state.path,
        downloadDir: '/storage/emulated/0/Download/Starlink',
        mode: Mode.auto,
        internet: false,
        discovery: false,
      ),
    );
    final speed = await engine.measureDisk(mebibytes: 256);
    debugPrint(
      'Shared storage: ${speed.usual.round()} MB/s through the path, '
      '${speed.direct?.round()} MB/s directly',
    );
    expect(speed.direct, isNotNull);
    await engine.shutdown();
  }, skip: !Platform.isAndroid);
}
