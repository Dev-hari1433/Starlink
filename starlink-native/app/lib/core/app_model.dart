import 'dart:async';

import 'package:flutter/foundation.dart' show listEquals;
import 'package:material_ui/material_ui.dart';

import '../src/rust/api/engine.dart';
import '../src/rust/api/types.dart';
import 'format.dart';
import 'phase.dart';
import 'platform.dart';
import 'settings.dart';
import 'ticket.dart';

/// People add several files in a row; the share follows when they pause.
const shareDelay = Duration(milliseconds: 250);

/// How often the networks are looked at while a screen shows them.
const linkInterval = Duration(seconds: 3);

/// How long this device waits for senders after the code was last asked for.
const inboxTime = Duration(minutes: 10);

/// How far the code that somebody entered here has led.
enum CodeStep {
  searchNearby,
  searchInternet,
  connecting,
  compare,
  chooseFiles,
  failed,
}

/// The latest entered code or ticket.
@immutable
class CodeSearch {
  const CodeSearch(this.step, {this.device, this.error});

  final CodeStep step;
  final String? device;
  final String? error;

  bool get isBusy =>
      step == CodeStep.searchNearby ||
      step == CodeStep.searchInternet ||
      step == CodeStep.connecting;

  String get text => switch (step) {
    CodeStep.searchNearby => 'Searching on this Wi-Fi and the internet…',
    CodeStep.searchInternet => 'Not on this Wi-Fi. Searching the internet…',
    CodeStep.connecting =>
      device == null ? 'Connecting…' : 'Found $device. Connecting…',
    CodeStep.compare => 'Connected. Verify the 4-digit code',
    CodeStep.chooseFiles =>
      '${device ?? 'Device'} is ready. Choose what to send.',
    CodeStep.failed => error ?? 'That did not work.',
  };
}

/// Chosen files that wait for whoever enters their code.
@immutable
class OpenShare {
  const OpenShare(this.offer, this.items);

  final ShareOffer offer;
  final List<StagedItem> items;
}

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
      engine.watchCodes().listen(_onCodeNotice),
      platform.events.listen(_onPlatformEvent),
    ];
    _applyBonding();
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
  final _started = StreamController<void>.broadcast();
  final _speeds = <String, List<int>>{};

  /// Files handed to a transfer that nobody has accepted yet.
  final _sent = <String, List<StagedItem>>{};

  /// Copies the app had to make of files it cannot read in place, and the
  /// transfers that still need each.
  final _copies = <StagedItem, Set<String>>{};

  /// Shares that were replaced or taken back. They were never transfers.
  final _dropped = <String>{};
  Timer? _shareTimer;
  Timer? _inboxTimer;
  bool _sharing = false;
  bool _shareAgain = false;
  int _searches = 0;
  String? _searchCode;
  String? _searchTransfer;
  ActivitySummary _activity = ActivitySummary.idle;

  List<TransferView> transfers = const [];
  List<Device> nearby = const [];
  List<Device> trusted = const [];
  List<StagedItem> staged = const [];

  /// A scanned device that waits for files.
  Target? scannedTarget;

  /// What the chosen files are offered under. Follows [staged] by itself.
  OpenShare? share;
  String? shareError;

  /// The QR code of [share] covers the screen.
  bool showingQr = false;

  /// Others can send files here under this code.
  InboxOffer? inbox;
  bool openingInbox = false;
  CodeSearch? search;
  bool preparing = false;

  /// The network this phone offers to a computer.
  BoostNetwork? boost;
  bool boosting = false;
  String? boostProblem;
  bool _mobileDataWanted = false;

  /// The networks this device is on, such as `Wi-Fi` and `USB`.
  List<String> links = const [];
  WifiView? wifi;
  Stopwatch? _sinceLinks;
  DoctorView? doctor;
  bool doctorRunning = false;

  /// Short notices for a snack bar.
  Stream<String> get messages => _messages.stream;

  /// Files begin to move that nobody is choosing others next to.
  Stream<void> get started => _started.stream;

  /// A cable and Wi-Fi are both there to carry the next transfer together.
  bool get hasBond =>
      settings.bondCable && links.contains('USB') && links.contains('Wi-Fi');

  bool isTrusted(String? peerId) => trusted.any((peer) => peer.id == peerId);
  List<int> speedsOf(String id) => _speeds[id] ?? const [];
  CodeReach? reachOf(String code) => engine.codeReach(code: code);

  /// The transfer that needs an answer first.
  TransferView? get question =>
      transfers.where((transfer) => transfer.needsAnswer).firstOrNull;

  /// The transfer that the diagnostics describe.
  TransferView? get focused =>
      transfers.where((transfer) => !transfer.isEnded).firstOrNull ??
      transfers.firstOrNull;

  // ---- What the engine reports ----

  void _onTransfers(List<TransferView> reported) {
    _followShare(reported);
    _followSent(reported);
    _followSearch(reported);
    // A share that waits is shown with its files, not as a transfer.
    final next = [
      for (final transfer in reported)
        if (!transfer.isWaitingShare && !_dropped.contains(transfer.id))
          transfer,
    ];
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
      // A small file is there before anybody sees it move.
      final begins =
          transfer.phase == Phase.transferring ||
          (previous != null && transfer.isMoving);
      if (begins && !(previous?.isMoving ?? false) && staged.isEmpty) {
        _started.add(null);
      }
    }
    if (next.any((transfer) => transfer.phase == Phase.transferring)) {
      unawaited(refreshLinks());
    }
    _followCopies(reported);
    _updateMobileData();
    _updateActivity();
    notifyListeners();
  }

  void _useCopies(List<StagedItem> items, String transferId) {
    for (final item in items) {
      _copies[item]?.add(transferId);
    }
  }

  void _followCopies(List<TransferView> reported) {
    if (_copies.isEmpty) return;
    for (final transfer in reported) {
      if (transfer.phase == Phase.completed ||
          transfer.phase == Phase.cancelled) {
        _freeCopies(transfer.id);
      }
    }
    _dropCopies();
  }

  void _freeCopies(String transferId) {
    for (final users in _copies.values) {
      users.remove(transferId);
    }
  }

  /// Deletes every copy that nothing needs any more.
  void _dropCopies() {
    final open = share?.items ?? const <StagedItem>[];
    _copies.removeWhere((item, users) {
      final needed =
          users.isNotEmpty || staged.contains(item) || open.contains(item);
      if (!needed) unawaited(platform.releaseCopy(item.path!));
      return !needed;
    });
  }

  /// Once somebody has taken the share, its files are on their way.
  void _followShare(List<TransferView> reported) {
    final open = share;
    if (open == null) return;
    final id = open.offer.transferId;
    final now = reported.where((transfer) => transfer.id == id).firstOrNull;
    if (now == null || now.isWaitingShare) return;
    if (now.isAuthorized) {
      staged = [
        for (final item in staged)
          if (!open.items.any((sent) => identical(sent, item))) item,
      ];
    } else if (!now.isEnded) {
      return;
    }
    share = null;
    showingQr = false;
    // After a wrong 4-digit code the files wait again, under a new code.
    _shareSoon();
  }

  /// Files come back if the connection fails before they were accepted.
  void _followSent(List<TransferView> reported) {
    for (final transfer in reported) {
      if (!_sent.containsKey(transfer.id)) continue;
      if (transfer.isAuthorized || transfer.phase == Phase.cancelled) {
        _sent.remove(transfer.id);
      } else if (transfer.phase == Phase.failed) {
        staged = [..._sent.remove(transfer.id)!, ...staged];
        _shareSoon();
      }
    }
  }

  void _followSearch(List<TransferView> reported) {
    final id = _searchTransfer;
    if (id == null) return;
    final now = reported.where((transfer) => transfer.id == id).firstOrNull;
    if (now == null) return;
    if (now.awaitingSas) {
      search = CodeSearch(CodeStep.compare, device: now.peerName);
    } else if (now.isAuthorized || now.phase == Phase.cancelled) {
      search = _searchTransfer = null;
    } else if (now.phase == Phase.failed) {
      search = CodeSearch(
        CodeStep.failed,
        error: readableError(now.error ?? 'The connection failed.'),
      );
      _searchTransfer = null;
    }
  }

  void _onCodeNotice(CodeNotice notice) {
    final stage = notice.stage;
    if (stage != null &&
        notice.code == _searchCode &&
        (search?.isBusy ?? false)) {
      search = CodeSearch(
        stage == CodeStage.internet
            ? CodeStep.searchInternet
            : CodeStep.searchNearby,
      );
    }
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
    final code = share?.offer.code ?? inbox?.code;
    if (running.isEmpty && (share != null || inbox != null)) {
      // Keeps a phone reachable when its screen goes dark.
      next = ActivitySummary(
        active: true,
        title: share != null ? 'Ready to send' : 'Ready to receive',
        text: code == null ? 'Waiting' : 'Code ${formatCode(code)}',
        percent: 0,
        paused: false,
      );
    } else if (running.isEmpty) {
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

  /// Mobile data is kept awake only while files move.
  void _updateMobileData() {
    final wanted =
        platform.hasMobileData &&
        settings.bondMobileData &&
        transfers.any((each) => each.isAuthorized && !each.isEnded);
    if (wanted == _mobileDataWanted) return;
    _mobileDataWanted = wanted;
    unawaited(platform.useMobileData(wanted));
  }

  /// Looks at the networks again, at most every [linkInterval].
  Future<void> refreshLinks() async {
    final since = _sinceLinks;
    if (since != null && since.elapsed < linkInterval) return;
    _sinceLinks = Stopwatch()..start();
    final (names, link) = await (engine.links(), platform.wifiLink()).wait;
    if (listEquals(names, links) && link == wifi) return;
    links = names;
    wifi = link;
    notifyListeners();
  }

  /// Tells the engine what the switches say.
  void _applyBonding() {
    engine.setBonding(wanted: settings.bondCable);
    if (platform.isDesktop) {
      engine.bondInternet(wanted: settings.bondMobileData);
    }
  }

  void _onPlatformEvent(PlatformEvent event) {
    final running = transfers.where((transfer) => !transfer.isEnded);
    switch (event) {
      case BoostEnded():
        boost = null;
        boostProblem = 'Android has ended the direct network.';
        notifyListeners();
      case MobileNetworkChanged(:final handle):
        engine.setMobileNetwork(handle: handle);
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
        // The same button ends the wait for another device.
        if (running.isEmpty) {
          clearStaged();
          closeInbox();
        }
    }
  }

  void showQr({required bool visible}) {
    showingQr = visible;
    notifyListeners();
  }

  // ---- The code for the chosen files ----

  void _shareSoon() {
    _shareTimer?.cancel();
    if (!_disposed) _shareTimer = Timer(shareDelay, () => unawaited(reshare()));
  }

  /// Makes [share] offer exactly the chosen files. Its code stays the same
  /// when files are added or removed.
  Future<void> reshare() async {
    if (_sharing) {
      _shareAgain = true;
      return;
    }
    _sharing = true;
    do {
      _shareAgain = false;
      shareError = null;
      try {
        await _shareOnce();
      } on Object catch (error) {
        shareError = readableError(error);
      }
    } while (_shareAgain && !_disposed);
    _sharing = false;
    _dropCopies();
    _updateActivity();
    notifyListeners();
  }

  Future<void> _shareOnce() async {
    final items = staged;
    final open = share;
    if (items.isEmpty || scannedTarget != null) return _dropShare();
    if (open != null && listEquals(open.items, items)) return;
    final payloads = [for (final item in items) item.toPayload()];
    if (open != null) {
      final old = open.offer.transferId;
      _dropped.add(old);
      try {
        final id = await engine.replaceShare(
          transferId: old,
          payloads: payloads,
        );
        _freeCopies(old);
        _useCopies(items, id);
        share = OpenShare(
          ShareOffer(
            transferId: id,
            ticket: open.offer.ticket,
            code: open.offer.code,
          ),
          items,
        );
      } on Object {
        // Somebody just took it, or a file is gone.
        _dropped.remove(old);
        rethrow;
      }
      return;
    }
    share = OpenShare(await engine.share(payloads: payloads), items);
    _useCopies(items, share!.offer.transferId);
  }

  void _dropShare() {
    final open = share;
    share = null;
    showingQr = false;
    if (open == null) return;
    final id = open.offer.transferId;
    _dropped.add(id);
    _freeCopies(id);
    try {
      engine
        ..cancel(transferId: id)
        ..forget(transferId: id);
    } on Object catch (_) {
      // Already over.
    }
  }

  // ---- Receiving under a code of this device ----

  /// Shows a code under which others can send files here.
  Future<void> openInbox() async {
    _inboxTimer?.cancel();
    _inboxTimer = Timer(inboxTime, closeInbox);
    if (inbox != null || openingInbox) return;
    openingInbox = true;
    notifyListeners();
    await _guard(() async => inbox = await engine.openInbox());
    openingInbox = false;
    _updateActivity();
    notifyListeners();
  }

  void closeInbox() {
    _inboxTimer?.cancel();
    inbox = null;
    engine.closeInbox();
    _updateActivity();
    notifyListeners();
  }

  // ---- Choosing and sending ----

  void stage(List<StagedItem> items) {
    if (items.isEmpty) return;
    staged = [...staged, ...items];
    for (final item in items) {
      if (item.isCopy) _copies.putIfAbsent(item, () => {});
    }
    notifyListeners();
    final target = scannedTarget;
    target == null ? _shareSoon() : unawaited(_sendToFound(target));
  }

  void unstage(StagedItem item) {
    staged = [
      for (final other in staged)
        if (!identical(other, item)) other,
    ];
    notifyListeners();
    _shareSoon();
  }

  void clearStaged() {
    staged = const [];
    shareError = null;
    if (!_sharing) _dropShare();
    _shareSoon();
    forgetFound();
  }

  /// Stops waiting for files for a device that was found before.
  void forgetFound() {
    if (scannedTarget != null) search = null;
    scannedTarget = null;
    _updateActivity();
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

  Future<void> sendStaged(Target target) => _prepare(() async {
    if (staged.isEmpty) return say('Choose something to send first.');
    await _send(target);
  });

  /// Hands the chosen files over. They leave the list only once that worked.
  Future<String> _send(Target target) async {
    final items = staged;
    final id = await engine.send(
      payloads: [for (final item in items) item.toPayload()],
      target: target,
    );
    _sent[id] = items;
    _useCopies(items, id);
    staged = [
      for (final item in staged)
        if (!items.any((sent) => identical(sent, item))) item,
    ];
    _shareSoon();
    return id;
  }

  Future<void> _sendToFound(Target target) => _search(() async {
    search = CodeSearch(CodeStep.connecting, device: search?.device);
    notifyListeners();
    scannedTarget = null;
    _searchTransfer = await _send(target);
  }).whenComplete(_shareSoon);

  /// Measures the connection with data that never touches a disk.
  Future<void> testSpeed(Target target) => _prepare(() async {
    await engine.speedTest(target: target);
  });

  /// Handles a typed code, a pasted ticket or a scanned QR code, before or
  /// after files were chosen. What is chosen stays chosen. Returns whether the
  /// text made sense; [search] tells how it goes on.
  Future<bool> connect(String text) async {
    final parsed = ParsedTarget.parse(text);
    if (parsed == null) return false;
    final target = parsed.target;
    final number = ++_searches;
    await _search(() async {
      var wantsFiles = parsed.isInbox;
      if (target.kind == TargetKind.code) {
        _searchCode = target.value;
        search = const CodeSearch(CodeStep.searchNearby);
        notifyListeners();
        final owner = await engine.findCode(code: target.value);
        // Another code was entered in the meantime.
        if (number != _searches) return;
        wantsFiles = owner.wantsFiles;
        search = CodeSearch(CodeStep.connecting, device: owner.deviceName);
      } else {
        search = const CodeSearch(CodeStep.connecting);
      }
      notifyListeners();
      if (!wantsFiles) {
        final id = await engine.receiveFrom(target: target);
        if (number == _searches) _searchTransfer = id;
      } else if (staged.isEmpty) {
        scannedTarget = target;
        search = CodeSearch(CodeStep.chooseFiles, device: search?.device);
        notifyListeners();
      } else {
        final id = await _send(target);
        if (number == _searches) _searchTransfer = id;
      }
    });
    return true;
  }

  /// Shows an error where the code was entered.
  Future<void> _search(Future<void> Function() work) async {
    final number = _searches;
    _searchTransfer = null;
    try {
      await work();
    } on Object catch (error) {
      if (number != _searches) return;
      search = CodeSearch(CodeStep.failed, error: readableError(error));
    }
    notifyListeners();
  }

  // ---- Buttons of a transfer ----

  void perform(TransferAction action, TransferView transfer) {
    final id = transfer.id;
    switch (action) {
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
          _freeCopies(id);
          _dropCopies();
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

  Future<void> setBondMobileData(bool enabled) async {
    await settings.setBondMobileData(enabled);
    _applyBonding();
    _updateMobileData();
    notifyListeners();
  }

  Future<void> setBondCable(bool enabled) async {
    await settings.setBondCable(enabled);
    _applyBonding();
    notifyListeners();
  }

  Future<void> startBoost() async {
    if (boosting) return;
    boosting = true;
    boostProblem = null;
    notifyListeners();
    try {
      boost = await platform.startBoost();
    } on Object catch (error) {
      boostProblem = readableError(error);
    }
    boosting = false;
    notifyListeners();
  }

  Future<void> stopBoost() async {
    boost = null;
    notifyListeners();
    await platform.stopBoost();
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
    _shareTimer?.cancel();
    _inboxTimer?.cancel();
    for (final subscription in _subscriptions) {
      unawaited(subscription.cancel());
    }
    unawaited(_messages.close());
    unawaited(_started.close());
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
