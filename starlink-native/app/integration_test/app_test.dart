// The whole app on a real system: its screens, the native code and the engine.
//   flutter test integration_test -d linux      (or windows, macos, a phone)
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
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
    final places = find.byKey(const Key('destinations'));
    await _until(tester, places);
    await _tap(
      tester,
      find.descendant(of: places, matching: find.text('Receive')),
    );
    await _until(tester, find.text('Show My Receive Code'));
    await _tap(tester, find.text('Show My Receive Code'));
    await _until(tester, find.text('QR Code'));
    // Not on a developer's computer, which may be offline.
    if (Platform.isAndroid || Platform.isWindows) {
      await _until(tester, find.text('Ready on Same Wi-Fi & Anywhere'));
    }
    await _tap(tester, find.text('QR Code'));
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
    // The app goes to the transfers by itself.
    await _until(tester, find.textContaining('Received', findRichText: true));

    final paths = await peer.watchTransfers().firstWhere(
      (views) => views.single.phase == Phase.completed,
    );
    expect(paths.single.verifiedBytes, content.length);
    await peer.shutdown();
  });

  // What people pick on a phone must not take its storage a second time.
  testWidgets('a picked file is sent from where it is', (tester) async {
    const native = MethodChannel('app.starlink/native');
    const folder = '/storage/emulated/0/Download/Starlink';
    final received = Directory(folder)
        .listSync()
        .whereType<File>()
        .firstWhere((file) => file.path.contains('holiday'));
    final picked = await native.invokeMapMethod<String, Object?>(
      'mediaAddress',
      received.path,
    );
    expect(picked!['path'], startsWith('content://'));
    expect(picked['copy'], false);
    expect(picked['size'], received.lengthSync());

    final temporary = await getTemporaryDirectory();
    final root = await temporary.createTemp('pair');
    addTearDown(() => root.delete(recursive: true));
    Future<Engine> start(String name) => Engine.start(
      config: EngineConfig(
        deviceName: name,
        stateDir: '${root.path}/$name',
        downloadDir: '${root.path}/$name-files',
        mode: Mode.auto,
        internet: false,
        discovery: false,
      ),
    );
    final sender = await start('sender');
    final receiver = await start('receiver');
    final inbox = await receiver.openInbox();
    final done = receiver
        .watchTransfers()
        .map((views) => views.firstOrNull)
        .map((view) {
          if (view?.awaitingAccept ?? false) {
            receiver.accept(transferId: view!.id);
          }
          return view;
        })
        .firstWhere((view) => view?.phase == Phase.completed)
        .timeout(const Duration(minutes: 1));
    await sender.send(
      payloads: [
        Payload(path: picked['path']! as String, name: '', data: Uint8List(0)),
      ],
      target: Target(kind: TargetKind.ticket, value: inbox.ticket),
    );
    final saved = File((await done)!.savedPaths.single);
    expect(
      listEquals(await saved.readAsBytes(), await received.readAsBytes()),
      isTrue,
    );
    expect(Directory('${temporary.path}/outgoing').existsSync(), isFalse);
    await sender.shutdown();
    await receiver.shutdown();
  }, skip: !Platform.isAndroid);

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
