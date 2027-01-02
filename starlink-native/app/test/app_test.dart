import 'dart:async';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:starlink_app/features/transfer/transfer_card.dart';
import 'package:starlink_app/core/app_model.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_async_platform_interface.dart';
import 'package:shared_preferences_platform_interface/types.dart';
import 'package:starlink_app/core/platform.dart';
import 'package:starlink_app/core/settings.dart';
import 'package:starlink_app/core/theme.dart';
import 'package:starlink_app/features/pairing/prompts.dart';
import 'package:starlink_app/src/rust/api/types.dart';

import 'fakes.dart';

Finder statusLine(String text) => find.byWidgetPredicate(
  (widget) =>
      widget.key == const Key('transfer-status') &&
      widget is Text &&
      widget.textSpan!.toPlainText().startsWith(text),
);

/// Everything that can be tapped lies between the left and the right edge.
void expectNothingCutOff(WidgetTester tester, Size size) {
  final controls = find.byWidgetPredicate(
    (widget) =>
        widget is ButtonStyleButton ||
        widget is IconButton ||
        widget is ListTile ||
        widget is TextField,
  );
  expect(controls, findsWidgets);
  for (final element in controls.evaluate()) {
    final box = element.renderObject! as RenderBox;
    final rect = box.localToGlobal(Offset.zero) & box.size;
    expect(rect.left, greaterThanOrEqualTo(0), reason: '${element.widget}');
    expect(
      rect.right,
      lessThanOrEqualTo(size.width),
      reason: '${element.widget}',
    );
  }
}

void main() {
  testWidgets('pause, resume, retry and cancel follow the engine', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    await app.show([transfer()]);
    expect(statusLine('Sending'), findsOneWidget);
    expect(find.text('1.23 Gbps'), findsOneWidget);
    expect(find.text('154 MB/s'), findsOneWidget);
    expect(statusLine('Sending  420 MB of 1.0 GB · 4 s left'), findsOneWidget);

    await app.tap(find.text('Pause'));
    expect(statusLine('Paused'), findsOneWidget);
    expect(find.text('Pause'), findsNothing);

    await app.tap(find.text('Resume'));
    expect(statusLine('Sending'), findsOneWidget);
    expect(find.text('Resume'), findsNothing);

    await app.show([
      transfer(phase: Phase.failed, canRetry: true, error: 'connection lost'),
    ]);
    expect(statusLine('Failed  connection lost'), findsOneWidget);
    await app.tap(find.text('Retry'));
    expect(statusLine('Reconnecting'), findsOneWidget);

    await app.tap(find.text('Cancel'));
    expect(statusLine('Cancelled'), findsOneWidget);
    await app.tap(find.text('Remove'));
    expect(find.byKey(const Key('transfer-status')), findsNothing);
    expect(app.engine.calls, [
      'pause t1',
      'resume t1',
      'retry t1',
      'cancel t1',
      'forget t1',
    ]);
  });

  testWidgets('cancel resets the screen in the next frame', (tester) async {
    final app = await Harness.start(tester);
    // The fastest of several: the first compiles the code, which release
    // builds have done already, and a busy machine can delay any of them.
    var cancel = const Duration(days: 1);
    var ordinary = cancel;
    for (var run = 0; run < 10; run++) {
      await app.show([transfer()]);
      final watch = Stopwatch()..start();
      await tester.tap(find.text('Cancel'));
      await tester.pump();
      await tester.pump();
      if (watch.elapsed < cancel) cancel = watch.elapsed;
      expect(statusLine('Cancelled'), findsOneWidget);
      expect(find.text('Pause'), findsNothing);

      // The same change of the screen, coming from the engine.
      await app.show([transfer()]);
      watch.reset();
      app.engine.emit([transfer(phase: Phase.cancelled)]);
      await tester.pump();
      await tester.pump();
      if (watch.elapsed < ordinary) ordinary = watch.elapsed;
    }
    // ignore: avoid_print, the numbers belong in the report.
    print(
      'cancel ${cancel.inMicroseconds} us, ordinary ${ordinary.inMicroseconds} us',
    );
    // Slow machines need longer than that for any screen of a debug build.
    final limit = max(50000, ordinary.inMicroseconds * 3 ~/ 2);
    expect(cancel.inMicroseconds, lessThan(limit));
  });

  testWidgets('the code prompt answers yes and no, and goes away by itself', (
    tester,
  ) async {
    final app = await Harness.start(tester, size: phone);
    final asking = transfer(phase: Phase.pairing, awaitingSas: true);
    await app.show([asking]);
    expect(find.byType(SasPrompt), findsOneWidget);
    final digits = tester.widgetList<Text>(find.byKey(const Key('sas-digit')));
    expect(digits.map((digit) => digit.data).join(), '4821');
    await app.tap(find.text('Codes match'));
    expect(find.byType(SasPrompt), findsNothing);

    await app.show([asking]);
    await app.tap(find.text('They are different'));
    expect(find.byType(SasPrompt), findsNothing);
    expect(app.engine.calls, ['confirmSas true t1', 'confirmSas false t1']);

    await app.show([asking]);
    await app.show([transfer(phase: Phase.cancelled)]);
    expect(find.byType(SasPrompt), findsNothing);
  });

  testWidgets('an offer can be accepted and its device trusted', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    final offer = transfer(
      phase: Phase.offering,
      sending: false,
      awaitingAccept: true,
      fileCount: 12,
      preview: ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'],
    );
    await app.show([offer]);
    expect(find.text('Pixel wants to send you 12 files'), findsOneWidget);
    expect(find.text('and 8 more'), findsOneWidget);
    await app.tap(find.text('Always accept from this device'));
    await app.tap(find.text('Accept'));
    expect(app.engine.calls, containsAll(['trustPeer t1', 'accept t1']));
    expect(app.model.isTrusted('peer-1'), true);
    expect(find.text('Trust Device'), findsNothing);

    await app.show([offer]);
    await app.tap(find.text('Decline'));
    expect(app.engine.calls.last, 'reject t1');
  });

  for (final next in [Phase.transferring, Phase.completed]) {
    testWidgets('accepted files lead to the transfers: $next', (tester) async {
      final app = await Harness.start(tester, size: phone);
      await app.openTab('Receive');
      await app.show([
        transfer(phase: Phase.offering, sending: false, awaitingAccept: true),
      ]);
      await app.tap(find.text('Accept'));
      await app.show([
        transfer(
          phase: next,
          sending: false,
          savedPaths: ['/downloads/holiday.mp4'],
        ),
      ]);
      await app.settle();
      expect(find.text('Enter 6-Digit Code'), findsNothing);
      expect(find.byType(TransferCard), findsOneWidget);
    });
  }

  testWidgets('chosen files go to a nearby device', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.engine.emitNearby([const Device(id: 'abc', name: 'Studio PC')]);
    await app.settle();
    await app.tap(find.text('Files'));
    expect(find.text('holiday.mp4'), findsOneWidget);
    await app.tap(find.text('Studio PC'));
    expect(app.engine.calls, [
      'share 1',
      'send 1 nearby abc',
      'cancel s1',
      'forget s1',
    ]);
    expect(find.text('holiday.mp4'), findsNothing);
  });

  testWidgets('chosen files get a code at once and keep it', (tester) async {
    final app = await Harness.start(tester, size: phone);
    await app.tap(find.text('Files'));
    expect(find.byKey(const Key('share-code')), findsOneWidget);
    expect(find.text('Ready on Same Wi-Fi & Anywhere'), findsOneWidget);
    app.engine.reach = CodeReach.localNetwork;
    app.engine.emitCode(
      const CodeNotice(code: 'K7M2QX', reach: CodeReach.localNetwork),
    );
    await app.settle();
    expect(find.text('Same Wi-Fi only (offline)'), findsOneWidget);

    await app.tap(find.text('QR Code'));
    expect(find.byType(TicketQr), findsOneWidget);
    await app.tap(find.text('Close'));
    expect(find.byType(SharePrompt), findsNothing);

    // More files, same code.
    await app.tap(find.text('Files'));
    expect(app.engine.calls, ['share 1', 'replaceShare s1 2']);
    expect(find.byKey(const Key('share-code')), findsOneWidget);
    expect(app.platform.activities.last.title, 'Ready to send');
    expect(app.model.transfers, isEmpty, reason: 'nobody took it yet');

    // Another device comes. The files leave once both people agreed.
    await app.show([
      transfer(id: 's1+', phase: Phase.pairing, awaitingSas: true),
    ]);
    expect(find.byType(SasPrompt), findsOneWidget);
    expect(app.model.staged, hasLength(2));
    await app.show([transfer(id: 's1+')]);
    expect(app.model.staged, isEmpty);
    expect(app.model.transfers, hasLength(1));
    expect(find.byKey(const Key('share-code')), findsNothing);
  });

  testWidgets('files wait again after a wrong 4-digit code', (tester) async {
    final app = await Harness.start(tester, size: phone);
    await app.tap(find.text('Files'));
    await app.show([transfer(id: 's1', phase: Phase.failed)]);
    await app.settle();
    expect(app.engine.calls, ['share 1', 'share 1']);
    expect(find.text('holiday.mp4'), findsOneWidget);
    expect(find.byKey(const Key('share-code')), findsOneWidget);
  });

  const wants = CodeOwner(
    deviceId: 'abc',
    deviceName: 'Pixel',
    wantsFiles: true,
    online: false,
  );
  const offers = CodeOwner(
    deviceId: 'abc',
    deviceName: 'Pixel',
    wantsFiles: false,
    online: true,
  );

  /// Six characters are enough; anything else needs the arrow.
  Future<void> enter(Harness app, String code) async {
    if (find.byKey(const Key('code-field')).evaluate().isEmpty) {
      await app.openTab('Receive');
    }
    await app.tester.enterText(find.byKey(const Key('code-field')), code);
    await app.settle();
    if (code.replaceAll(' ', '').length != 6) {
      await app.tap(find.byTooltip('Connect'));
    }
  }

  testWidgets('files first, then the code of a receiver', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.engine.owners['HJ4K9P'] = wants;
    await app.tap(find.text('Files'));
    await enter(app, 'hj4k9p');
    expect(
      app.engine.calls,
      containsAllInOrder(['findCode HJ4K9P', 'send 1 code HJ4K9P']),
    );
    expect(find.textContaining('Found Pixel'), findsOneWidget);
    await app.show([
      transfer(id: 't9', phase: Phase.pairing, awaitingSas: true),
    ]);
    expect(find.text('Connected. Verify the 4-digit code'), findsOneWidget);
    // The files come back if it does not work out.
    await app.show([
      transfer(id: 't9', phase: Phase.failed, error: 'the codes differ'),
    ]);
    expect(app.model.staged, hasLength(1));
    expect(find.text('The codes differ'), findsOneWidget);
  });

  testWidgets('the code of a receiver first, then files', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.engine.owners['HJ4K9P'] = wants;
    await enter(app, 'HJ4 K9P');
    expect(find.text('Pixel is ready. Choose what to send.'), findsOneWidget);
    await app.openTab('Send');
    await app.tap(find.text('Files'));
    expect(app.engine.calls, ['findCode HJ4K9P', 'send 1 code HJ4K9P']);
    expect(app.model.staged, isEmpty);
  });

  testWidgets('receiving does not touch the chosen files', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.engine.owners['HJ4K9P'] = offers;
    await app.tap(find.text('Files'));
    await enter(app, 'HJ4K9P');
    expect(app.engine.calls.last, 'receiveFrom code HJ4K9P');
    expect(app.model.staged, hasLength(1));
    await app.openTab('Send');
    expect(find.byKey(const Key('share-code')), findsOneWidget);
  });

  testWidgets('a search is visible and never blocks the next one', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    final field = find.byKey(const Key('code-field'));
    await enter(app, 'nonsense!');
    expect(find.textContaining('Enter the 6-character code'), findsOneWidget);

    app.engine.searching = Completer<void>();
    await enter(app, 'AAAAAA');
    expect(find.textContaining('Enter the 6-character code'), findsNothing);
    expect(find.textContaining('Searching on this Wi-Fi'), findsOneWidget);
    app.engine.emitCode(
      const CodeNotice(code: 'AAAAAA', stage: CodeStage.internet),
    );
    await app.settle();
    expect(find.textContaining('Searching the internet'), findsOneWidget);
    expect(tester.widget<TextField>(field).enabled, isNot(false));
    app.engine.searching!.complete();
    await app.settle();
    expect(find.text('No device shows this code'), findsOneWidget);

    // A slow answer for an old code does not disturb the new one.
    final slow = app.engine.searching = Completer<void>();
    await enter(app, 'BBBBBB');
    app.engine.searching = null;
    app.engine.owners['HJ4K9P'] = wants;
    await enter(app, 'HJ4K9P');
    slow.complete();
    await app.settle();
    expect(find.text('Pixel is ready. Choose what to send.'), findsOneWidget);
  });

  testWidgets('Receive shows a code of this device', (tester) async {
    final app = await Harness.start(tester, size: phone);
    await app.openTab('Receive');
    await app.tap(find.text('Show My Receive Code'));
    expect(app.engine.calls, ['openInbox']);
    expect(find.text('HJ4 K9P'), findsOneWidget);
    expect(app.platform.activities.last.title, 'Ready to receive');
    await app.openTab('Send');
    await app.openTab('Receive');
    expect(app.engine.calls, ['openInbox'], reason: 'the same code stays');
    await app.tap(find.text('QR Code'));
    expect(
      tester.widget<TicketQr>(find.byType(TicketQr)).data,
      startsWith('to:starlink1:'),
    );
    await app.tap(find.text('Stop receiving'));
    expect(app.engine.calls.last, 'closeInbox');
    expect(app.platform.activities.last, ActivitySummary.idle);
    await app.tap(find.text('Show My Receive Code'));
    await tester.pump(inboxTime);
    await app.settle();
    expect(app.engine.calls.last, 'closeInbox', reason: 'forgotten codes end');
  });

  testWidgets('received files and notes have working buttons', (tester) async {
    final app = await Harness.start(tester);
    await app.show([
      transfer(
        phase: Phase.completed,
        sending: false,
        savedPaths: ['/downloads/holiday.mp4'],
      ),
      transfer(
        id: 't2',
        phase: Phase.completed,
        sending: false,
        fromClipboard: true,
        savedPaths: ['/downloads/clipboard.txt'],
        preview: ['clipboard.txt'],
      ),
    ]);
    await app.openTab('Transfers');
    await app.tap(find.text('Open Folder').first);
    await app.tap(find.text('Share').first);
    await app.tap(find.byTooltip('Settings'));
    expect(find.text('https://example.com/page'), findsOneWidget);
    await app.tap(find.text('Open link'));
    await app.tap(find.text('Copy').first);
    expect(
      app.platform.calls,
      containsAllInOrder([
        'openFolder /downloads/holiday.mp4',
        'shareFiles [/downloads/holiday.mp4]',
        'openLink https://example.com/page',
        'copyFileContent /downloads/clipboard.txt',
      ]),
    );
  });

  testWidgets('speed details start closed and explain the speed', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    await app.show([transfer(hint: 'The receiving disk is the limit.')]);
    expect(find.byKey(const Key('bottleneck')), findsNothing);
    await app.tap(find.text('Speed Details'));
    expect(find.text('The receiving disk is the limit.'), findsOneWidget);
    expect(find.text('LAN Kernel TCP · 4 lanes'), findsOneWidget);
    expect(find.text('900 Mbps, flushing 35 ms'), findsOneWidget);
    expect(find.text('5 GHz, 433 Mbps link'), findsOneWidget);
    expect(find.text('0.25% lost, 1 block sent again'), findsOneWidget);
    expect(find.text('3.20 Gbps'), findsOneWidget);
    expect(find.byIcon(Icons.shield_outlined), findsNothing);

    await app.show([transfer(hint: 'Allow Starlink.', lanBlocked: true)]);
    expect(find.byIcon(Icons.shield_outlined), findsOneWidget);
    expect(find.text('Allow Starlink.'), findsNWidgets(2));
  });

  testWidgets('the doctor is in the settings', (tester) async {
    final app = await Harness.start(tester);
    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.text('Run Network Doctor'));
    expect(app.engine.calls, ['doctor']);
    expect(find.text('No problems found.'), findsOneWidget);
    expect(find.text('Asia Pacific, 42 ms'), findsOneWidget);
    expect(find.text('172.20.0.1, virtual, skipped'), findsOneWidget);
  });

  testWidgets('mode, notification buttons and shared files reach the engine', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.text('Advanced'));
    await app.tap(find.byKey(const Key('mode')));
    await app.tap(find.text('Same network only (TCP)').last);
    await app.show([transfer()]);
    app.platform.sink.add(const PauseRequested());
    await app.settle();
    app.platform.sink.add(const ResumeRequested());
    await app.settle();
    app.platform.sink.add(const CancelRequested());
    await app.settle();
    expect(app.engine.calls, [
      'setMode lan',
      'pause t1',
      'resume t1',
      'cancel t1',
    ]);
    expect(app.platform.activities.first.active, true);
    expect(app.platform.activities.last, ActivitySummary.idle);
    app.platform.sink.add(FilesArrived(app.platform.picked));
    await app.openTab('Send');
    expect(find.byKey(const Key('share-code')), findsOneWidget);

    app.engine.emitRoute(
      const RouteChange(
        transferId: 't1',
        previous: RouteKind.quicRelay,
        current: RouteKind.quicDirect,
      ),
    );
    await app.settle();
    expect(find.textContaining('Direct connection found'), findsOneWidget);
  });

  testWidgets('one tap tests the speed of the link', (tester) async {
    final app = await Harness.start(tester);
    await app.tap(find.byTooltip('Settings'));
    const label = 'Link Speed Test (No Disk)';
    await app.tap(find.text(label));
    expect(app.engine.calls, isEmpty, reason: 'there is no other device');

    app.engine.emitNearby([const Device(id: 'abc', name: 'Studio PC')]);
    await app.settle();
    await app.tap(find.text(label));
    expect(app.engine.calls, ['speedTest nearby abc']);

    await app.show([transfer(speedTest: true)]);
    expect(find.text('Link speed test'), findsOneWidget, reason: 'it opened');
    await app.show([
      transfer(speedTest: true, sending: false, phase: Phase.completed),
    ]);
    expect(statusLine('Tested  1.20 Gbps (150 MB/s)'), findsOneWidget);
    expect(find.text('Open Folder'), findsNothing, reason: 'nothing is saved');

    app.engine.emitNearby([
      const Device(id: 'abc', name: 'Studio PC'),
      const Device(id: 'def', name: 'Tablet'),
    ]);
    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.text(label));
    await app.tap(find.widgetWithText(MenuItemButton, 'Tablet'));
    expect(app.engine.calls.last, 'speedTest nearby def');
  });

  testWidgets('a device on the slow band is told what to do', (tester) async {
    final app = await Harness.start(tester);
    app.platform.wifi = const WifiView(frequencyMhz: 2437, megabits: 72);
    await app.show([transfer()]);
    await app.tap(find.text('Speed Details'));
    expect(find.text('2.4 GHz, 72 Mbps link'), findsOneWidget);
    expect(find.textContaining('on 2.4 GHz Wi-Fi (~80 Mbps'), findsOneWidget);
    app.platform.wifi = const WifiView(frequencyMhz: 5180, megabits: 866);
    await tester.pump(const Duration(seconds: 4));
    await app.settle();
    expect(find.textContaining('USB Tethering'), findsNothing);

    app.platform.wifi = const WifiView(frequencyMhz: 2437, megabits: 72);
    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.text('Run Network Doctor'));
    expect(find.text('No problems found.'), findsNothing);
    expect(find.textContaining('USB Tethering'), findsOneWidget);
  });

  testWidgets('each card names the way its files take', (tester) async {
    final app = await Harness.start(tester);
    Future<void> expectRoute(String text, TransferView view) async {
      await app.show([view]);
      await app.settle();
      final pill = find.byKey(const Key('route'));
      expect(tester.widget<Pill>(pill).text, text);
    }

    const internet = [NetworkView(name: 'Internet', bytesPerSec: 9000000)];
    await expectRoute('Same Wi-Fi', transfer());
    await expectRoute('Direct 5 GHz', transfer(directWifi: true));
    await expectRoute(
      'Bonded: Wi-Fi + USB (544 Mbps)',
      transfer(
        networks: const [
          NetworkView(name: 'USB', bytesPerSec: 36000000),
          NetworkView(name: 'Wi-Fi', bytesPerSec: 32000000),
        ],
      ),
    );
    await expectRoute(
      'Direct Internet P2P',
      transfer(route: RouteKind.quicDirect, networks: internet),
    );
    await expectRoute(
      'India Relay',
      transfer(
        route: RouteKind.quicRelay,
        path: 'QUIC Relay (India)',
        networks: internet,
      ),
    );
  });

  testWidgets('a cable next to Wi-Fi shows that both will be used', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    expect(app.engine.switches, {'cable': true, 'internet': false});
    await app.settle();
    expect(find.text('Bonded: Wi-Fi + USB active'), findsNothing);
    // The model looks at real time, so this cannot wait for the timer.
    app.model.links = const ['Wi-Fi', 'USB'];
    await app.show(const []);
    expect(find.text('Bonded: Wi-Fi + USB active'), findsOneWidget);
    await app.tap(find.byKey(const Key('bond-cable')));
    expect(app.engine.switches['cable'], false);
    expect(find.text('Bonded: Wi-Fi + USB active'), findsNothing);

    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.byKey(const Key('bond-mobile-data')));
    expect(app.engine.switches['internet'], true);
  });

  testWidgets('a copy the app had to make goes away once it is sent', (
    tester,
  ) async {
    final app = await Harness.start(tester, size: phone);
    app.platform.picked = const [
      StagedItem.path('/cache/a', label: 'a', size: 1, isCopy: true),
    ];
    await app.tap(find.text('Files'));
    await app.show([transfer(id: 's1')]);
    expect(app.platform.calls, isNot(contains('release /cache/a')));
    await app.show([transfer(id: 's1', phase: Phase.completed)]);
    expect(app.platform.calls, contains('release /cache/a'));
  });

  testWidgets('a mode chosen in an older version no longer counts', (
    tester,
  ) async {
    final app = await Harness.start(tester);
    final store = SharedPreferencesAsyncPlatform.instance!;
    await store.setString('mode', 'lan', const SharedPreferencesOptions());
    final settings = await AppSettings.load(defaultName: 'x', defaultDir: 'y');
    expect(settings.mode, Mode.auto);
    expect(app.model.settings.mode, Mode.auto);
  });

  for (final size in [phone, desktop]) {
    testWidgets('three places and the settings at ${size.width}', (
      tester,
    ) async {
      final app = await Harness.start(tester, size: size);
      final places = find.descendant(
        of: find.byKey(const Key('destinations')),
        matching: find.byType(Text),
      );
      final names = tester.widgetList<Text>(places).map((text) => text.data);
      expect(names.toSet(), {'Send', 'Receive', 'Transfers'});
      expect(find.byTooltip('Settings'), findsOneWidget);
      // Send has no field for codes, and nowhere is a choice of protocols.
      expect(find.byType(TextField), findsNothing);
      for (final tab in ['Receive', 'Transfers', 'Send']) {
        expect(find.textContaining('TCP'), findsNothing);
        expect(find.textContaining('QUIC'), findsNothing);
        expect(find.byType(SegmentedButton<Mode>), findsNothing);
        expect(find.byType(DropdownButtonFormField<Mode>), findsNothing);
        await app.openTab(tab);
      }
    });
  }

  testWidgets('codes are written the way they are shown', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.engine.owners['J97XRX'] = offers;
    await app.openTab('Receive');
    final field = find.byKey(const Key('code-field'));
    for (final typed in ['j97xrx', 'J97 XRX', ' j97-xrx ']) {
      await tester.enterText(field, typed);
      await app.settle();
      expect(tester.widget<TextField>(field).controller!.text, 'J97 XRX');
      await tester.enterText(field, '');
      await app.settle();
    }
    expect(app.engine.calls.where((call) => call == 'findCode J97XRX'), [
      'findCode J97XRX',
      'findCode J97XRX',
      'findCode J97XRX',
    ]);
    const ticket = 'starlink1:abcDEF';
    await tester.enterText(field, ticket);
    expect(tester.widget<TextField>(field).controller!.text, ticket);
  });

  testWidgets('a phone offers a direct network', (tester) async {
    final app = await Harness.start(tester, size: phone);
    app.platform.boostProblem = 'Turn on Location.';
    await app.tap(find.byKey(const Key('boost')));
    expect(find.text('Turn on Location.'), findsOneWidget);

    app.platform.boostProblem = null;
    await app.tap(find.byKey(const Key('boost')));
    expect(find.text('Turn on Location.'), findsNothing);
    expect(find.text('DIRECT-k7-Starlink'), findsOneWidget);
    expect(find.text('mq7x2abcde'), findsOneWidget);
    expect(find.textContaining('Waiting for the computer'), findsOneWidget);
    app.engine.emitNearby(const [Device(id: 'peer-1', name: 'Laptop')]);
    await app.settle();
    expect(find.textContaining('Laptop is here'), findsOneWidget);

    await app.tap(find.byKey(const Key('boost')));
    expect(app.platform.calls, contains('stopBoost'));
    expect(find.text('mq7x2abcde'), findsNothing);
  });

  testWidgets('mobile data helps only when allowed, and only while needed', (
    tester,
  ) async {
    final app = await Harness.start(tester, size: phone);
    await app.show([transfer()]);
    expect(app.platform.calls, isNot(contains('useMobileData true')));

    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.byKey(const Key('bond-mobile-data')));
    expect(app.platform.calls, contains('useMobileData true'));
    app.platform.sink.add(const MobileNetworkChanged(432902426637));
    await app.settle();
    expect(app.engine.calls, contains('setMobileNetwork 432902426637'));

    await app.show([transfer(phase: Phase.completed)]);
    expect(app.platform.calls, contains('useMobileData false'));
  });

  testWidgets('a relay of your own can be set and removed', (tester) async {
    final app = await Harness.start(tester);
    await app.tap(find.byTooltip('Settings'));
    await app.tap(find.byKey(const Key('relay-choice')));
    await app.tap(find.text('Custom Relay Server URL').last);
    final field = find.byKey(const Key('relay-url'));
    Future<void> enter(String text) async {
      await tester.enterText(field, text);
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await app.settle();
    }

    await enter('nonsense');
    expect(find.textContaining('Enter an address'), findsOneWidget);
    expect(app.model.settings.relayUrl, isNull);
    await enter('relay.example.com');
    expect(find.textContaining('Enter an address'), findsNothing);
    expect(app.model.settings.relayUrl, 'https://relay.example.com');

    await app.tap(find.byKey(const Key('relay-choice')));
    await app.tap(find.text('Default, public relays').last);
    expect(app.model.settings.relayUrl, isNull);
    expect(field, findsNothing);
  });

  // An overflow or overlap reports an exception, which fails the test.
  for (final theme in [ThemeMode.light, ThemeMode.dark]) {
    for (final (size, scale) in [
      (phone, 1.0),
      (phone, 1.6),
      (const Size(320, 568), 1.0),
      (const Size(360, 780), 1.0),
      (const Size(390, 844), 1.0),
      (const Size(800, 600), 1.0),
      (const Size(900, 700), 1.0),
      (const Size(900, 600), 1.3),
      (desktop, 1.0),
    ]) {
      testWidgets('fits ${size.width}x${size.height} at $scale in $theme', (
        tester,
      ) async {
        final app = await Harness.start(
          tester,
          size: size,
          textScale: scale,
          theme: theme,
        );
        app.engine.emitNearby([
          Device(id: 'abc', name: 'A very long device name ' * 4),
        ]);
        final all = [
          for (final phase in Phase.values)
            transfer(
              id: phase.name,
              phase: phase,
              sending: phase.index.isEven,
              canRetry: true,
              fileCount: 3,
              error: phase == Phase.failed
                  ? 'the connection was lost ' * 6
                  : null,
              peerName: 'Another very long device name for a phone',
              preview: ['a_really_long_file_name_${'x' * 80}.mp4'],
              savedPaths: ['/downloads/x'],
              fromClipboard: phase == Phase.completed,
              lanBlocked: true,
              hint: 'A firewall blocks the direct connection. ' * 4,
            ),
        ];
        await app.show(all);
        app.model.stage(app.platform.picked);
        await app.settle();
        for (final tab in ['Receive', 'Transfers', 'Send']) {
          await app.openTab(tab);
          if (tab == 'Receive') {
            await app.tap(find.text('Show My Receive Code'));
            await app.tap(find.text('QR Code'));
          }
          if (tab == 'Transfers') {
            await app.tap(find.text('Show files').first);
            await app.tap(find.text('Speed Details').first);
          }
          if (tab == 'Send') await app.tap(find.byKey(const Key('boost')));
          expectNothingCutOff(tester, size);
        }
        await app.tap(find.byTooltip('Settings'));
        await app.tap(find.text('Advanced'));
        await app.tap(find.text('Run Network Doctor'));
        expectNothingCutOff(tester, size);
        for (final prompt in [
          transfer(phase: Phase.pairing, awaitingSas: true),
          transfer(phase: Phase.offering, awaitingAccept: true, fileCount: 40),
        ]) {
          await app.show([prompt]);
        }
        await app.show(const []);
        app.model.stage(app.platform.picked);
        await app.settle();
        app.model.showQr(visible: true);
        await app.settle();
        expect(find.byType(SharePrompt), findsOneWidget);
        expect(tester.takeException(), isNull);
      });
    }
  }
}
