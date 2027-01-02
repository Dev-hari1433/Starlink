import 'dart:async';

import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences_platform_interface/in_memory_shared_preferences_async.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_async_platform_interface.dart';
import 'package:starlink_app/app.dart';
import 'package:starlink_app/core/app_model.dart';
import 'package:starlink_app/core/platform.dart';
import 'package:starlink_app/core/settings.dart';
import 'package:starlink_app/src/rust/api/engine.dart';
import 'package:starlink_app/src/rust/api/types.dart';

TransferView transfer({
  String id = 't1',
  Phase phase = Phase.transferring,
  bool sending = true,
  bool canRetry = false,
  bool fromClipboard = false,
  bool awaitingSas = false,
  bool awaitingAccept = false,
  String? error,
  String peerName = 'Pixel',
  List<String> preview = const ['holiday.mp4'],
  List<String> savedPaths = const [],
  int fileCount = 1,
  int bytesPerSec = 154000000,
  bool speedTest = false,
  bool lanBlocked = false,
  String hint = '',
  RouteKind route = RouteKind.lanTcp,
  String path = 'LAN Kernel TCP · 4 lanes',
  List<NetworkView> networks = const [
    NetworkView(name: 'Wi-Fi', bytesPerSec: 154000000),
  ],
  bool directWifi = false,
}) => TransferView(
  id: id,
  sending: sending,
  phase: phase,
  error: error,
  canRetry: canRetry,
  peerId: phase == Phase.pairing ? null : 'peer-1',
  peerName: peerName,
  route: route,
  path: path,
  networks: networks,
  directWifi: directWifi,
  fromClipboard: fromClipboard,
  fileCount: fileCount,
  preview: preview,
  savedPaths: savedPaths,
  totalBytes: 1000000000,
  verifiedBytes: phase == Phase.completed ? 1000000000 : 420000000,
  bytesPerSec: phase == Phase.transferring ? bytesPerSec : 0,
  averageBytesPerSec: 150000000,
  etaMs: phase == Phase.transferring ? 3800 : null,
  rttMs: 0.4,
  lanes: 4,
  verifyMs: 0.03,
  speedTest: speedTest,
  diskReadMbps: 3200,
  wireMbps: 1240,
  diskWriteMbps: 900,
  fsyncMs: 35,
  poolWaitPct: 62,
  congestionEvents: 3,
  lossPct: 0.25,
  retransmittedBlocks: 1,
  lanBlocked: lanBlocked,
  bottleneckHint: hint,
  sasCode: awaitingSas ? '4821' : null,
  awaitingSas: awaitingSas,
  awaitingAccept: awaitingAccept,
);

/// Reports the states the real engine would report after each call.
class FakeEngine implements Engine {
  final calls = <String>[];
  final _transfers = StreamController<List<TransferView>>.broadcast();
  final _nearby = StreamController<List<Device>>.broadcast();
  final _routes = StreamController<RouteChange>.broadcast();
  final _codes = StreamController<CodeNotice>.broadcast();
  final trusted = <Device>[];
  List<TransferView> current = const [];

  void emit(List<TransferView> transfers) {
    current = transfers;
    _transfers.add(transfers);
  }

  void emitNearby(List<Device> devices) => _nearby.add(devices);
  void emitRoute(RouteChange change) => _routes.add(change);

  void _call(String name, String id, Phase next) {
    calls.add('$name $id');
    emit([
      for (final each in current)
        each.id == id
            ? transfer(id: id, phase: next, sending: each.sending)
            : each,
    ]);
  }

  @override
  void pause({required String transferId}) =>
      _call('pause', transferId, Phase.paused);
  @override
  void resume({required String transferId}) =>
      _call('resume', transferId, Phase.transferring);
  @override
  void retry({required String transferId}) =>
      _call('retry', transferId, Phase.reconnecting);
  @override
  void cancel({required String transferId}) =>
      _call('cancel', transferId, Phase.cancelled);
  @override
  void accept({required String transferId}) =>
      _call('accept', transferId, Phase.transferring);
  @override
  void reject({required String transferId}) =>
      _call('reject', transferId, Phase.failed);
  @override
  void confirmSas({required String transferId, required bool codesMatch}) =>
      _call(
        'confirmSas $codesMatch',
        transferId,
        codesMatch ? Phase.connecting : Phase.failed,
      );
  @override
  void forget({required String transferId}) => calls.add('forget $transferId');
  @override
  String deviceId() => 'this-device';
  @override
  MemoryView memory() => const MemoryView(
    inUseBytes: 32 * 1024 * 1024,
    peakBytes: 56 * 1024 * 1024,
    capacityBytes: 64 * 1024 * 1024,
  );
  @override
  Future<DoctorView> doctor() async {
    calls.add('doctor');
    return const DoctorView(
      version: '0.1.0',
      deviceName: 'Laptop',
      deviceId:
          'e9b3561f2c1d3f6c8c8354340ddd099a1db86bd8e5b31d30ce6cfeff94fb6a55',
      adapters: [
        AdapterView(
          name: 'Wi-Fi',
          address: '192.168.1.20',
          class_: AdapterClass.physical,
          usable: true,
        ),
        AdapterView(
          name: 'vEthernet (WSL (Hyper-V firewall))',
          address: '172.20.0.1',
          class_: AdapterClass.virtual,
          usable: false,
        ),
      ],
      lanPort: 4711,
      nearbyDevices: 1,
      internetEnabled: true,
      relayUrl: 'https://aps1-1.relay.n0.iroh.link/',
      relayRegion: 'Asia Pacific',
      relayConnected: true,
      relayRttMs: 42,
      nat: NatKind.consistent,
      publicIpv4: '203.0.113.7',
      publicIpv6: null,
      downloadDir: '/downloads',
      freeBytes: 47400000000,
      sparseFiles: true,
      problems: [],
    );
  }

  @override
  Future<String> send({
    required List<Payload> payloads,
    required Target target,
  }) async {
    calls.add('send ${payloads.length} ${target.kind.name} ${target.value}');
    return 't9';
  }

  @override
  Future<ShareOffer> share({required List<Payload> payloads}) async {
    calls.add('share ${payloads.length}');
    emit([transfer(id: 's1', phase: Phase.pairing), ...current]);
    return ShareOffer(
      transferId: 's1',
      ticket: 'starlink1:${'A' * 200}',
      code: 'K7M2QX',
    );
  }

  @override
  Future<String> replaceShare({
    required String transferId,
    required List<Payload> payloads,
  }) async {
    calls.add('replaceShare $transferId ${payloads.length}');
    final id = '$transferId+';
    emit([
      for (final each in current)
        if (each.id != transferId) each,
      transfer(id: id, phase: Phase.pairing),
    ]);
    return id;
  }

  /// What entered codes lead to. Others do not exist.
  final owners = <String, CodeOwner>{};
  Completer<void>? searching;
  CodeReach reach = CodeReach.anywhere;

  void emitCode(CodeNotice notice) => _codes.add(notice);

  @override
  Future<CodeOwner> findCode({required String code}) async {
    calls.add('findCode $code');
    await searching?.future;
    return owners[code] ?? (throw Exception('no device shows this code'));
  }

  @override
  Future<InboxOffer> openInbox() async {
    calls.add('openInbox');
    return InboxOffer(code: 'HJ4K9P', ticket: 'starlink1:${'B' * 200}');
  }

  @override
  void closeInbox() => calls.add('closeInbox');
  @override
  CodeReach? codeReach({required String code}) => reach;
  @override
  Stream<CodeNotice> watchCodes() => _codes.stream;

  @override
  Future<String> speedTest({required Target target}) async {
    calls.add('speedTest ${target.kind.name} ${target.value}');
    return 'p1';
  }

  @override
  Future<String> receiveFrom({required Target target}) async {
    calls.add('receiveFrom ${target.kind.name} ${target.value}');
    return 'r1';
  }

  @override
  Future<String> receiveTicket() async => 'starlink1:${'B' * 200}';
  @override
  void setDownloadDir({required String dir}) =>
      calls.add('setDownloadDir $dir');
  @override
  void setMobileNetwork({PlatformInt64? handle}) =>
      calls.add('setMobileNetwork $handle');
  @override
  void bondInternet({required bool wanted}) => switches['internet'] = wanted;
  @override
  void setBonding({required bool wanted}) => switches['cable'] = wanted;
  final switches = <String, bool>{};
  List<String> networks = const ['Wi-Fi'];
  @override
  Future<List<String>> links() async => networks;
  @override
  Future<DiskSpeed> measureDisk({required int mebibytes}) async =>
      const DiskSpeed(usual: 300, direct: 900);
  @override
  void setMode({required Mode mode}) => calls.add('setMode ${mode.name}');
  @override
  List<FileView> transferFiles({
    required String transferId,
    required int limit,
  }) => [
    for (var i = 0; i < 3; i++)
      FileView(path: 'folder/file-$i.raw', size: 1500),
  ];
  @override
  Future<void> trustPeer({required String transferId}) async {
    calls.add('trustPeer $transferId');
    trusted.add(const Device(id: 'peer-1', name: 'Pixel'));
  }

  @override
  Future<void> untrustPeer({required String deviceId}) async =>
      trusted.removeWhere((device) => device.id == deviceId);
  @override
  Future<List<Device>> trustedDevices() async => List.of(trusted);
  @override
  Stream<List<Device>> watchNearby() => _nearby.stream;
  @override
  Stream<RouteChange> watchRoutes() => _routes.stream;
  @override
  Stream<List<TransferView>> watchTransfers() => _transfers.stream;
  @override
  Future<void> shutdown() async {}
  @override
  void dispose() {}
  @override
  bool get isDisposed => false;
}

class FakePlatform implements PlatformServices {
  FakePlatform({this.isDesktop = false});

  final calls = <String>[];
  final sink = StreamController<PlatformEvent>.broadcast();
  final activities = <ActivitySummary>[];
  List<StagedItem> picked = const [
    StagedItem.path('/tmp/holiday.mp4', label: 'holiday.mp4', size: 1000000),
  ];

  @override
  final bool isDesktop;
  @override
  bool get canScan => !isDesktop;
  @override
  bool get hasExplorerMenu => isDesktop;
  @override
  Stream<PlatformEvent> get events => sink.stream;
  @override
  Future<List<StagedItem>> pickFiles() async => picked;
  @override
  Future<List<StagedItem>> pickFolder() async => picked;
  @override
  Future<void> releaseCopy(String path) async => calls.add('release $path');
  @override
  bool get canPickSaveFolder => true;
  @override
  Future<String?> pickSaveFolder() async => '/new/folder';
  @override
  Future<List<StagedItem>> describe(List<String> paths) async => [
    for (final path in paths) StagedItem.path(path, label: path),
  ];
  @override
  Future<StagedItem?> readClipboard() async =>
      StagedItem.text(Uint8List.fromList([104, 105]), label: 'hi');
  @override
  Future<void> copyText(String text) async => calls.add('copyText');
  @override
  Future<void> copyFileContent(String path) async =>
      calls.add('copyFileContent $path');
  @override
  Future<String?> readText(String path) async => 'https://example.com/page';
  @override
  Future<void> openFolder(String path) async => calls.add('openFolder $path');
  @override
  Future<void> shareFiles(List<String> paths) async =>
      calls.add('shareFiles $paths');
  @override
  Future<void> openLink(Uri link) async => calls.add('openLink $link');
  @override
  Future<void> notify({
    required int id,
    required String title,
    String? body,
  }) async => calls.add('notify $title');
  @override
  Future<void> updateActivity(ActivitySummary summary) async =>
      activities.add(summary);
  @override
  Future<void> setExplorerMenu(bool enabled) async =>
      calls.add('setExplorerMenu $enabled');

  @override
  bool get canBoost => !isDesktop;
  @override
  bool get hasMobileData => !isDesktop;

  /// What goes wrong when a direct network is asked for.
  String? boostProblem;
  @override
  Future<BoostNetwork> startBoost() async {
    calls.add('startBoost');
    final problem = boostProblem;
    if (problem != null) throw Exception(problem);
    return const BoostNetwork(
      name: 'DIRECT-k7-Starlink',
      password: 'mq7x2abcde',
      frequencyMhz: 5180,
    );
  }

  @override
  Future<void> stopBoost() async => calls.add('stopBoost');
  @override
  Future<void> useMobileData(bool wanted) async =>
      calls.add('useMobileData $wanted');

  WifiView? wifi = const WifiView(frequencyMhz: 5180, megabits: 433);
  @override
  Future<WifiView?> wifiLink() async => wifi;
}

const phone = Size(360, 640);
const desktop = Size(1280, 800);

/// The whole app over fakes, at a given window size.
class Harness {
  Harness(this.tester, this.engine, this.platform, this.model);

  final WidgetTester tester;
  final FakeEngine engine;
  final FakePlatform platform;
  final AppModel model;

  static Future<Harness> start(
    WidgetTester tester, {
    Size size = desktop,
    double textScale = 1,
    ThemeMode theme = ThemeMode.light,
  }) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = size;
    tester.platformDispatcher.textScaleFactorTestValue = textScale;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearAllTestValues);
    SharedPreferencesAsyncPlatform.instance =
        InMemorySharedPreferencesAsync.empty();
    final settings = await AppSettings.load(
      defaultName: 'Laptop',
      defaultDir: '/downloads',
    );
    await settings.setThemeMode(theme);
    final engine = FakeEngine();
    final platform = FakePlatform(isDesktop: size.width >= 800);
    final model = AppModel(
      engine: engine,
      platform: platform,
      settings: settings,
      checkRelay: (text) => text.contains('.')
          ? 'https://$text'
          : throw const FormatException('no relay'),
    );
    addTearDown(model.dispose);
    await tester.pumpWidget(StarlinkApp(model: model));
    return Harness(tester, engine, platform, model);
  }

  /// Delivers engine events and draws. Spinners never settle, so this pumps a
  /// fixed time.
  Future<void> show(List<TransferView> transfers) async {
    engine.emit(transfers);
    await settle();
  }

  Future<void> settle() async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
  }

  Future<void> tap(Finder finder) async {
    await tester.ensureVisible(finder);
    await tester.pump();
    await tester.tap(finder);
    await settle();
  }

  Future<void> openTab(String label) => tap(
    find.descendant(
      of: find.byKey(const Key('destinations')),
      matching: find.text(label),
    ),
  );
}
