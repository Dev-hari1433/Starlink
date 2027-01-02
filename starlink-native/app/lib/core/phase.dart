import '../src/rust/api/types.dart';

/// What a person can do with a transfer.
enum TransferAction {
  pause,
  resume,
  retry,
  cancel,

  /// Gives up a failed transfer and deletes its partial files.
  discard,
  copy,
  openFolder,
  share,
  trust,

  /// Takes an ended transfer off the list.
  remove,
}

/// How strongly a state asks for attention.
enum PhaseTone { neutral, active, waiting, good, bad }

/// The only place that turns engine states into words, colors and buttons.
extension PhaseView on TransferView {
  bool get isEnded =>
      phase == Phase.completed ||
      phase == Phase.cancelled ||
      phase == Phase.failed;

  /// Files that nobody has asked for yet.
  bool get isWaitingShare =>
      sending && phase == Phase.pairing && !awaitingSas && peerId == null;

  /// Files go over, or did.
  bool get isMoving => switch (phase) {
    Phase.transferring ||
    Phase.paused ||
    Phase.reconnecting ||
    Phase.verifying ||
    Phase.completed => true,
    _ => false,
  };

  /// Both devices have agreed to talk to each other.
  bool get isAuthorized => switch (phase) {
    Phase.offering ||
    Phase.transferring ||
    Phase.paused ||
    Phase.reconnecting ||
    Phase.verifying ||
    Phase.completed => true,
    _ => false,
  };

  bool get needsAnswer => awaitingSas || awaitingAccept;

  double get progress {
    if (phase == Phase.completed) return 1;
    if (totalBytes <= 0) return 0;
    return (verifiedBytes / totalBytes).clamp(0, 1).toDouble();
  }

  String get status => switch (phase) {
    Phase.idle => 'Preparing',
    Phase.pairing when awaitingSas => 'Compare codes',
    Phase.pairing => sending ? 'Waiting for the other device' : 'Pairing',
    Phase.connecting => 'Connecting',
    Phase.ready => 'Connected',
    Phase.offering when awaitingAccept => 'Waiting for your answer',
    Phase.offering => sending ? 'Waiting for approval' : 'Reading file list',
    Phase.transferring when speedTest => 'Testing',
    Phase.transferring => sending ? 'Sending' : 'Receiving',
    Phase.paused => 'Paused',
    Phase.reconnecting => 'Reconnecting',
    Phase.verifying => 'Verifying',
    Phase.completed when speedTest => 'Tested',
    Phase.completed => sending ? 'Sent' : 'Received',
    Phase.cancelled => 'Cancelled',
    Phase.failed => 'Failed',
  };

  PhaseTone get tone => switch (phase) {
    Phase.idle ||
    Phase.connecting ||
    Phase.ready ||
    Phase.cancelled => PhaseTone.neutral,
    Phase.pairing ||
    Phase.offering => needsAnswer ? PhaseTone.waiting : PhaseTone.neutral,
    Phase.transferring || Phase.verifying => PhaseTone.active,
    Phase.paused || Phase.reconnecting => PhaseTone.waiting,
    Phase.completed => PhaseTone.good,
    Phase.failed => PhaseTone.bad,
  };

  List<TransferAction> actions({required bool trusted}) {
    final canTrust = peerId != null && !trusted;
    return switch (phase) {
      Phase.idle ||
      Phase.pairing ||
      Phase.connecting ||
      Phase.ready ||
      Phase.offering ||
      Phase.verifying => const [TransferAction.cancel],
      Phase.transferring => [
        TransferAction.pause,
        TransferAction.cancel,
        if (canTrust) TransferAction.trust,
      ],
      Phase.paused => const [TransferAction.resume, TransferAction.cancel],
      Phase.reconnecting => const [TransferAction.retry, TransferAction.cancel],
      Phase.failed => [
        if (canRetry) ...const [TransferAction.retry, TransferAction.discard],
        if (!canRetry) TransferAction.remove,
      ],
      Phase.completed => [
        if (!sending && !speedTest) ...[
          if (fromClipboard) TransferAction.copy,
          TransferAction.openFolder,
          TransferAction.share,
        ],
        if (canTrust) TransferAction.trust,
        TransferAction.remove,
      ],
      Phase.cancelled => const [TransferAction.remove],
    };
  }

  /// A short name for everything in the transfer.
  String get title {
    if (speedTest) return 'Link speed test';
    if (preview.isEmpty) return sending ? 'Outgoing files' : 'Incoming files';
    final roots = {for (final path in preview) path.split('/').first};
    if (roots.length == 1) {
      return fileCount == 1 ? preview.first.split('/').last : roots.first;
    }
    return '${roots.first} and ${fileCount - 1} more';
  }
}
