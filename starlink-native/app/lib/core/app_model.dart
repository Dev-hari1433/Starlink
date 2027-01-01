import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../src/rust/api/engine.dart';
import '../src/rust/api/types.dart';
import 'format.dart';
import 'phase.dart';
import 'platform.dart';
import 'settings.dart';
import 'ticket.dart';

/// Speed samples kept per transfer, one every 250 ms.
const speedSamples = 120;

/// The app's state. Everything about a transfer is a copy of what the engine
/// reported last; nothing here guesses ahead of it.
class AppModel extends ChangeNotifier {
  AppModel({
    required this.engine,
    required this.platform,
    required this.settings,
    required this.checkRelay,
    this.defaultRelay,
  }) : deviceId = engine.deviceId() {
    _subscriptions = [
      engine.watchTransfers().listen(_onTransfers),
      engine.watchNearby().listen((devices) {
        nearby = devices;
        notifyListeners();
      }),
      engine.watchRoutes().listen(_onRouteChange),
      platform.events.listen(_onPlatformEvent),
    ];
    unawaited(_loadTrusted());
  }

  final Engine engine;
  final PlatformServices platform;
  final AppSettings settings;

  /// Completes the address of a relay, or throws when it is none.
  final String Function(String text) checkRelay;

  /// The relay this build uses by itself. Without one, the public relays.
  final String? defaultRelay;
  final String deviceId;

  late final List<StreamSubscription<Object?>> _subscriptions;
  final _messages = StreamController<String>.broadcast();
  final _speeds = <String, List<int>>{};
  final _shares = <String, ShareOffer>{};
  ActivitySummary _activity = ActivitySummary.idle;

  List<TransferView> transfers = const [];
  List<Device> nearby = const [];
  List<Device> trusted = const [];
  List<StagedItem> staged = const [];

  /// A scanned device that waits for files.
  Target? scannedTarget;

  /// The share whose code is on screen.
  String? openShareId;
  bool preparing = false;
  DoctorView? doctor;
  bool doctorRunning = false;

  /// Short notices for a snack bar.
  Stream<String> get messages => _messages.stream;

  bool isTrusted(String? peerId) => trusted.any((peer) => peer.id == peerId);
  List<int> speedsOf(String id) => _speeds[id] ?? const [];
  bool isShared(String id) => _shares.containsKey(id);

  /// The share to show, as long as nobody has picked it up.
  ShareOffer? get openShare {
    final id = openShareId;
    final waiting = transfers.any(
      (transfer) => transfer.id == id && transfer.phase == Phase.pairing,
    );
    return waiting ? _shares[id] : null;
  }

  /// The transfer that needs an answer first.
  TransferView? get question =>
      transfers.where((transfer) => transfer.needsAnswer).firstOrNull;

  /// The transfer that the diagnostics describe.
  TransferView? get focused =>
      transfers.where((transfer) => !transfer.isEnded).firstOrNull ??
      transfers.firstOrNull;

  // ---- What the engine reports ----

  void _onTransfers(List<TransferView> next) {
    final before = {for (final transfer in transfers) transfer.id: transfer};
    transfers = next;
    final ids = {for (final transfer in next) transfer.id};
    _speeds.removeWhere((id, _) => !ids.contains(id));
    for (final transfer in next) {
      final previous = before[transfer.id];
      if (transfer.phase == Phase.transferring ||
          transfer.phase == Phase.paused) {
        final samples = _speeds.putIfAbsent(transfer.id, () => []);
        samples.add(transfer.bytesPerSec);
        if (samples.length > speedSamples) samples.removeAt(0);
      }
      _announce(previous, transfer);
    }
    _updateActivity();
    notifyListeners();
  }

  void _announce(TransferView? before, TransferView now) {
    if (now.speedTest && !now.needsAnswer) return;
    final peer = now.peerName ?? 'Another device';
    void notice(String title, [String? body]) => unawaited(
      platform.notify(
        id: now.id.hashCode & 0x7fffffff,
        title: title,
        body: body,
      ),
    );
    if (now.awaitingAccept && !(before?.awaitingAccept ?? false)) {
      notice('$peer wants to send you files', now.title);
    } else if (now.awaitingSas && !(before?.awaitingSas ?? false)) {
      notice('Compare the code with $peer', now.sasCode);
    } else if (before != null && before.phase != now.phase) {
      if (now.phase == Phase.completed) {
        notice(
          now.sending ? 'Sent to $peer' : 'Received from $peer',
          now.title,
        );
      } else if (now.phase == Phase.failed) {
        notice('Transfer failed', now.error);
      }
    }
  }

  void _onRouteChange(RouteChange change) {
    if (change.previous == RouteKind.quicRelay &&
        change.current == RouteKind.quicDirect) {
      say('Direct connection found. The relay is no longer used.');
    }
  }

  void _updateActivity() {
    final running = transfers.where((transfer) => !transfer.isEnded).toList();
    final ActivitySummary next;
    if (running.isEmpty) {
      next = ActivitySummary.idle;
    } else {
      final first = running.first;
      final more = running.length > 1 ? ' (+${running.length - 1})' : '';
      next = ActivitySummary(
        active: true,
        title: '${first.status}: ${first.title}$more',
        text: first.phase == Phase.transferring
            ? '${formatRate(first.bytesPerSec)} · ${first.path}'
            : first.status,
        percent: (first.progress * 100).floor(),
        paused: first.phase == Phase.paused,
      );
    }
    if (next != _activity) {
      _activity = next;
      unawaited(platform.updateActivity(next));
    }
  }

  void _onPlatformEvent(PlatformEvent event) {
    final running = transfers.where((transfer) => !transfer.isEnded);
    switch (event) {
      case FilesArrived(:final items):
        stage(items);
      case PauseRequested():
        for (final transfer in running) {
          if (transfer.phase == Phase.transferring) {
            perform(TransferAction.pause, transfer);
          }
        }
      case ResumeRequested():
        for (final transfer in running) {
          if (transfer.phase == Phase.paused) {
            perform(TransferAction.resume, transfer);
          }
        }
      case CancelRequested():
        for (final transfer in running.toList()) {
          perform(TransferAction.cancel, transfer);
        }
    }
  }

  void hideShare() {
    openShareId = null;
    notifyListeners();
  }

  // ---- Choosing and sending ----

  void stage(List<StagedItem> items) {
    if (items.isEmpty) return;
    staged = [...staged, ...items];
    notifyListeners();
    final target = scannedTarget;
    if (target != null) unawaited(sendStaged(target));
  }

  void unstage(StagedItem item) {
    staged = [
      for (final other in staged)
        if (!identical(other, item)) other,
    ];
    notifyListeners();
  }

  void clearStaged() {
    staged = const [];
    scannedTarget = null;
    notifyListeners();
  }

  Future<void> pickFiles() => _guard(() async {
    stage(await platform.pickFiles());
  });

  Future<void> pickFolder() => _guard(() async {
    stage(await platform.pickFolder());
  });

  Future<void> addDropped(List<String> paths) => _guard(() async {
    stage(await platform.describe(paths));
  });

  Future<void> addClipboard() => _guard(() async {
    final item = await platform.readClipboard();
    item == null ? say('The clipboard is empty.') : stage([item]);
  });

  /// Sends the clipboard to a device without any step in between.
  Future<void> beamClipboard(Device device) => _guard(() async {
    final item = await platform.readClipboard();
    if (item == null) return say('The clipboard is empty.');
    await engine.send(
      payloads: [item.toPayload()],
      target: Target(kind: TargetKind.nearby, value: device.id),
    );
  });

  Future<void> sendStaged(Target target) => _prepare(() async {
    final payloads = [for (final item in staged) item.toPayload()];
    if (payloads.isEmpty) return say('Choose something to send first.');
    await engine.send(payloads: payloads, target: target);
    clearStaged();
  });

  /// Measures the connection with data that never touches a disk.
  Future<void> testSpeed(Target target) => _prepare(() async {
    await engine.speedTest(target: target);
  });

  /// Offers the chosen items to whoever enters the code or ticket.
  Future<void> shareStaged() => _prepare(() async {
    final payloads = [for (final item in staged) item.toPayload()];
    if (payloads.isEmpty) return say('Choose something to send first.');
    final share = await engine.share(payloads: payloads);
    _shares[share.transferId] = share;
    openShareId = share.transferId;
    clearStaged();
  });

  /// Handles a typed code, a pasted ticket or a scanned QR code. Returns
  /// whether the text made sense.
  Future<bool> connect(String text) async {
    final parsed = ParsedTarget.parse(text);
    if (parsed == null) return false;
    if (!parsed.isInbox) {
      await _guard(() => engine.receiveFrom(target: parsed.target));
    } else if (staged.isEmpty) {
      scannedTarget = parsed.target;
      say('Device found. Choose what to send.');
      notifyListeners();
    } else {
      await sendStaged(parsed.target);
    }
    return true;
  }

  // ---- Buttons of a transfer ----

  void perform(TransferAction action, TransferView transfer) {
    final id = transfer.id;
    switch (action) {
      case TransferAction.showCode:
        openShareId = id;
        notifyListeners();
      case TransferAction.pause:
        _now(() => engine.pause(transferId: id));
      case TransferAction.resume:
        _now(() => engine.resume(transferId: id));
      case TransferAction.retry:
        _now(() => engine.retry(transferId: id));
      case TransferAction.cancel || TransferAction.discard:
        _now(() => engine.cancel(transferId: id));
      case TransferAction.remove:
        _now(() {
          engine.forget(transferId: id);
          _shares.remove(id);
          transfers = [
            for (final other in transfers)
              if (other.id != id) other,
          ];
          notifyListeners();
        });
      case TransferAction.trust:
        unawaited(trust(transfer));
      case TransferAction.copy:
        final path = transfer.savedPaths.firstOrNull;
        if (path != null) {
          unawaited(
            _guard(() async {
              await platform.copyFileContent(path);
              say('Copied.');
            }),
          );
        }
      case TransferAction.openFolder:
        final path = transfer.savedPaths.firstOrNull ?? settings.downloadDir;
        unawaited(_guard(() => platform.openFolder(path)));
      case TransferAction.share:
        unawaited(_guard(() => platform.shareFiles(transfer.savedPaths)));
    }
  }

  void answerSas(TransferView transfer, {required bool same}) =>
      _now(() => engine.confirmSas(transferId: transfer.id, codesMatch: same));

  void answerOffer(
    TransferView transfer, {
    required bool accept,
    bool alwaysAccept = false,
  }) {
    if (!accept) return _now(() => engine.reject(transferId: transfer.id));
    if (alwaysAccept) unawaited(trust(transfer));
    _now(() => engine.accept(transferId: transfer.id));
  }

  Future<void> trust(TransferView transfer) => _guard(() async {
    await engine.trustPeer(transferId: transfer.id);
    await _loadTrusted();
    say('${transfer.peerName ?? 'This device'} is trusted now.');
  });

  Future<void> untrust(Device device) => _guard(() async {
    await engine.untrustPeer(deviceId: device.id);
    await _loadTrusted();
  });

  // ---- Settings and diagnostics ----

  Future<void> setMode(Mode mode) async {
    engine.setMode(mode: mode);
    await settings.setMode(mode);
    notifyListeners();
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    await settings.setThemeMode(mode);
    notifyListeners();
  }

  Future<void> setDeviceName(String name) async {
    if (name.trim().isEmpty || name.trim() == settings.deviceName) return;
    await settings.setDeviceName(name.trim());
    notifyListeners();
    say('Other devices see the new name after a restart.');
  }

  /// Uses a relay of your own, or the default again with `null`. Returns what
  /// is wrong with the address, if anything.
  Future<String?> setRelay(String? address) async {
    final String? url;
    try {
      url = address == null ? null : checkRelay(address);
    } on Object {
      return 'Enter an address such as relay.example.com.';
    }
    if (url == settings.relayUrl) return null;
    await settings.setRelayUrl(url);
    notifyListeners();
    say('The relay changes after a restart.');
    return null;
  }

  Future<void> chooseSaveFolder() => _guard(() async {
    final dir = await platform.pickSaveFolder();
    if (dir == null) return;
    engine.setDownloadDir(dir: dir);
    await settings.setDownloadDir(dir);
    notifyListeners();
  });

  Future<void> setExplorerMenu(bool enabled) => _guard(() async {
    await platform.setExplorerMenu(enabled);
    await settings.setExplorerMenu(enabled);
    notifyListeners();
  });

  Future<void> runDoctor() async {
    if (doctorRunning) return;
    doctorRunning = true;
    notifyListeners();
    await _guard(() async => doctor = await engine.doctor());
    doctorRunning = false;
    notifyListeners();
  }

  void say(String message) {
    if (!_messages.isClosed) _messages.add(message);
  }

  Future<void> _loadTrusted() => _guard(() async {
    trusted = await engine.trustedDevices();
    notifyListeners();
  });

  Future<void> _prepare(Future<void> Function() work) async {
    preparing = true;
    notifyListeners();
    await _guard(work);
    preparing = false;
    notifyListeners();
  }

  /// Runs an engine call and turns its error into a message.
  Future<void> _guard(Future<void> Function() work) async {
    try {
      await work();
    } on Object catch (error) {
      say(readableError(error));
    }
  }

  void _now(void Function() work) {
    try {
      work();
    } on Object catch (error) {
      say(readableError(error));
    }
  }

  @override
  void notifyListeners() {
    if (!_disposed) super.notifyListeners();
  }

  bool _disposed = false;

  @override
  void dispose() {
    _disposed = true;
    for (final subscription in _subscriptions) {
      unawaited(subscription.cancel());
    }
    unawaited(_messages.close());
    super.dispose();
  }
}

/// `AnyhowException(no nearby device…)` → `No nearby device…`.
String readableError(Object error) {
  final text = RegExp(
    r'^\w*Exception(?:\(|: )(.*?)\)?$',
    dotAll: true,
  ).firstMatch(error.toString())?.group(1);
  final line = (text ?? error.toString()).split('\n').first.trim();
  if (line.isEmpty) return 'Something went wrong.';
  return line[0].toUpperCase() + line.substring(1);
}

/// Gives widgets the model and rebuilds them when it changes.
class AppScope extends InheritedNotifier<AppModel> {
  const AppScope({super.key, required AppModel model, required super.child})
    : super(notifier: model);

  static AppModel of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AppScope>()!.notifier!;
}
