// Runs the real Rust engine behind the real Dart bindings. Build it first:
//   cargo build --release -p starlink-ffi
//   flutter test engine_test
// Slow disks need a while to write and flush the files.
@Timeout(Duration(minutes: 3))
library;

import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated_io.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:starlink_app/src/rust/api/engine.dart';
import 'package:starlink_app/src/rust/api/types.dart';
import 'package:starlink_app/src/rust/frb_generated.dart';

const _mib = 1024 * 1024;
const _wait = Duration(seconds: 60);

String get _library {
  if (Platform.isWindows) return '../target/release/starlink_ffi.dll';
  if (Platform.isMacOS) return '../target/release/libstarlink_ffi.dylib';
  return '../target/release/libstarlink_ffi.so';
}

/// One device, with its latest view of its transfers.
class _Device {
  _Device(this.engine, this.downloads) {
    _views = engine.watchTransfers().listen((views) {
      latest = views;
      _changes.add(views);
    });
  }

  static Future<_Device> start(Directory root, String name) async {
    final downloads = Directory('${root.path}/$name-files');
    final engine = await Engine.start(
      config: EngineConfig(
        deviceName: name,
        stateDir: '${root.path}/$name-state',
        downloadDir: downloads.path,
        mode: Mode.values.first,
        internet: false,
        discovery: true,
      ),
    );
    return _Device(engine, downloads);
  }

  final Engine engine;
  final Directory downloads;
  final _changes = StreamController<List<TransferView>>.broadcast();
  late final StreamSubscription<List<TransferView>> _views;
  List<TransferView> latest = const [];

  Future<TransferView> until(bool Function(TransferView) test) async {
    for (final view in latest) {
      if (test(view)) return view;
    }
    final views = await _changes.stream
        .firstWhere((views) => views.any(test))
        .timeout(
          _wait,
          onTimeout: () => fail(
            'It never came to that. Transfers: '
            '${[for (final view in latest) (view.phase, view.verifiedBytes)]}',
          ),
        );
    return views.firstWhere(test);
  }

  Future<void> stop() async {
    // The generated stream ends with its next event, so do not wait for it.
    unawaited(_views.cancel());
    await engine.shutdown();
  }
}

Future<File> _randomFile(Directory root, int mib) async {
  final file = File('${root.path}/holiday.bin');
  final random = Random(7);
  final block = Uint8List.fromList([
    for (var i = 0; i < _mib; i++) random.nextInt(256),
  ]);
  final sink = file.openSync(mode: FileMode.write);
  for (var i = 0; i < mib; i++) {
    block.buffer.asUint32List()[0] = i;
    sink.writeFromSync(block);
  }
  sink.closeSync();
  return file;
}

/// The list matcher would take a minute for this many bytes.
Future<bool> _same(File a, File b) async {
  final left = (await a.readAsBytes()).buffer.asUint64List();
  final right = (await b.readAsBytes()).buffer.asUint64List();
  if (left.length != right.length) return false;
  for (var i = 0; i < left.length; i++) {
    if (left[i] != right[i]) return false;
  }
  return true;
}

bool _isPrivate(String address) =>
    RegExp(r'^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd])')
        .hasMatch(address);

Payload _path(File file) =>
    Payload(path: file.path, name: 'holiday.bin', data: Uint8List(0));

void main() {
  late Directory root;
  late _Device alice;
  late _Device bob;

  setUpAll(() => RustLib.init(externalLibrary: ExternalLibrary.open(_library)));

  setUp(() async {
    root = await Directory.systemTemp.createTemp('starlink-engine-test');
    alice = await _Device.start(root, 'alice');
    bob = await _Device.start(root, 'bob');
  });

  tearDown(() async {
    await alice.stop();
    await bob.stop();
    await root.delete(recursive: true);
  });

  /// Alice sends [file] to Bob's ticket and Bob accepts it.
  Future<(String, String)> connect(List<Payload> payloads) async {
    final ticket = await bob.engine.receiveTicket();
    final sent = await alice.engine.send(
      payloads: payloads,
      target: Target(kind: TargetKind.ticket, value: ticket),
    );
    final offer = await bob.until((view) => view.awaitingAccept);
    expect(offer.sending, isFalse);
    bob.engine.accept(transferId: offer.id);
    return (sent, offer.id);
  }

  test('a file arrives whole, and the views tell its story', () async {
    final file = await _randomFile(root, 64);
    final (sent, received) = await connect([_path(file)]);
    final done = await bob.until(
      (view) => view.id == received && view.phase == Phase.completed,
    );
    expect(done.verifiedBytes, 64 * _mib);
    expect(done.peerName, 'alice');
    // Without a private address, LAN TCP works once the devices hear each
    // other's broadcasts, which may be too late for this transfer.
    final doctor = await alice.engine.doctor();
    final hasLan = doctor.adapters.any(
      (adapter) => adapter.usable && _isPrivate(adapter.address),
    );
    expect(
      done.route,
      hasLan ? RouteKind.lanTcp : anyOf(RouteKind.lanTcp, RouteKind.quicDirect),
    );
    final saved = File(done.savedPaths.single);
    expect(saved.parent.absolute.path, bob.downloads.absolute.path);
    expect(await _same(saved, file), isTrue, reason: 'the bytes differ');
    final sender = await alice.until(
      (view) => view.id == sent && view.phase == Phase.completed,
    );
    expect(sender.averageBytesPerSec, greaterThan(0));
  });

  test('text travels from memory', () async {
    final text = Uint8List.fromList('see you at 8'.codeUnits);
    final (_, received) = await connect([
      Payload(name: 'Clipboard.txt', data: text),
    ]);
    final done = await bob.until(
      (view) => view.id == received && view.phase == Phase.completed,
    );
    expect(done.fromClipboard, isTrue);
    final path = done.savedPaths.firstOrNull;
    if (path != null) expect(await File(path).readAsBytes(), text);
  });

  test('pause, resume and cancel answer at once', () async {
    // Progress is reported four times a second. In that time a fast computer
    // moves half a gigabyte, so there must be more to interrupt: 4 GiB, of
    // which only a little is ever written.
    final file = await _randomFile(root, 512);
    final files = [
      for (var i = 0; i < 8; i++)
        Payload(path: file.path, name: 'holiday $i.bin', data: Uint8List(0)),
    ];
    final (sent, received) = await connect(files);
    await alice.until((view) => view.id == sent && view.verifiedBytes > 0);
    alice.engine.pause(transferId: sent);
    await bob.until(
      (view) => view.id == received && view.phase == Phase.paused,
    );
    bob.engine.resume(transferId: received);
    await alice.until(
      (view) => view.id == sent && view.phase == Phase.transferring,
    );

    // Both devices share this machine at full load, so one sample says little.
    var transfer = (sent, received);
    final latencies = <int>[];
    while (true) {
      final (sent, received) = transfer;
      final watch = Stopwatch()..start();
      alice.engine.cancel(transferId: sent);
      await alice.until(
        (view) => view.id == sent && view.phase == Phase.cancelled,
      );
      latencies.add(watch.elapsedMilliseconds);
      await bob.until(
        (view) => view.id == received && view.phase == Phase.cancelled,
      );
      if (latencies.length == 7) break;
      transfer = await connect(files);
      await alice.until(
        (view) => view.id == transfer.$1 && view.verifiedBytes > 0,
      );
    }
    latencies.sort();
    // ignore: avoid_print, the numbers belong in the report.
    print('cancel reached the app after $latencies ms');
    expect(latencies[latencies.length ~/ 2], lessThan(50));
  });

  test('a speed test measures the link and saves nothing', () async {
    final ticket = await bob.engine.receiveTicket();
    await alice.engine.speedTest(
      target: Target(kind: TargetKind.ticket, value: ticket),
    );
    final done = await bob.until((view) => view.phase == Phase.completed);
    expect(done.speedTest, isTrue);
    expect(done.totalBytes, 256 * _mib);
    expect(done.savedPaths, isEmpty);
    expect(
      !bob.downloads.existsSync() || bob.downloads.listSync().isEmpty,
      isTrue,
    );
  });

  test('relay addresses are completed or refused', () {
    expect(defaultRelayUrl(), isNull);
    expect(
      checkRelayUrl(text: 'relay.example.com'),
      'https://relay.example.com',
    );
    expect(() => checkRelayUrl(text: 'nonsense'), throwsA(isNotNull));
  });

  test('the doctor answers without internet', () async {
    final view = await alice.engine.doctor();
    expect(view.deviceName, 'alice');
    expect(view.lanPort, greaterThan(0));
    expect(view.internetEnabled, isFalse);
  });

  test('bad input is an error, not a crash', () async {
    await expectLater(
      alice.engine.send(
        payloads: [Payload(name: 'note.txt', data: Uint8List(1))],
        target: const Target(kind: TargetKind.ticket, value: 'nonsense'),
      ),
      throwsA(isNotNull),
    );
    expect(() => alice.engine.pause(transferId: 'none'), throwsA(isNotNull));
  });
}
