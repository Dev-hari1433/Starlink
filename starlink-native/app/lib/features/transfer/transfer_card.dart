import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import 'speed_graph.dart';

Color toneColor(BuildContext context, PhaseTone tone) {
  final scheme = Theme.of(context).colorScheme;
  final tones = Tones.of(context);
  return switch (tone) {
    PhaseTone.neutral => tones.muted,
    PhaseTone.active => scheme.primary,
    PhaseTone.waiting => tones.warning,
    PhaseTone.good => tones.success,
    PhaseTone.bad => scheme.error,
  };
}

(IconData, String) actionLook(TransferAction action) => switch (action) {
  TransferAction.showCode => (Icons.qr_code_2, 'Show code'),
  TransferAction.pause => (Icons.pause, 'Pause'),
  TransferAction.resume => (Icons.play_arrow, 'Resume'),
  TransferAction.retry => (Icons.refresh, 'Retry'),
  TransferAction.cancel => (Icons.close, 'Cancel'),
  TransferAction.discard => (Icons.delete_outline, 'Discard'),
  TransferAction.copy => (Icons.copy, 'Copy'),
  TransferAction.openFolder => (Icons.folder_open, 'Open folder'),
  TransferAction.share => (Icons.ios_share, 'Share'),
  TransferAction.trust => (Icons.verified_user_outlined, 'Trust device'),
  TransferAction.remove => (Icons.clear_all, 'Remove'),
};

/// One transfer. Every part follows from [TransferView.phase].
class TransferCard extends StatefulWidget {
  const TransferCard({super.key, required this.transfer});

  final TransferView transfer;

  @override
  State<TransferCard> createState() => _TransferCardState();
}

class _TransferCardState extends State<TransferCard> {
  bool _showFiles = false;

  @override
  Widget build(BuildContext context) {
    final transfer = widget.transfer;
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final color = toneColor(context, transfer.tone);
    final actions = transfer.actions(
      trusted: model.isTrusted(transfer.peerId),
      shared: model.isShared(transfer.id),
    );
    final moving =
        transfer.phase == Phase.transferring || transfer.phase == Phase.paused;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              _ProgressRing(transfer: transfer, color: color),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      transfer.title,
                      style: text.titleMedium,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      _subtitle(transfer),
                      style: text.bodySmall,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Text.rich(
            TextSpan(
              children: [
                TextSpan(
                  text: transfer.status,
                  style: TextStyle(color: color, fontWeight: FontWeight.w600),
                ),
                if (_detail(transfer) case final detail?)
                  TextSpan(text: '  $detail'),
              ],
            ),
            key: const Key('transfer-status'),
            style: text.bodySmall?.copyWith(
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
          if (moving && transfer.lanBlocked) _Advice(transfer.bottleneckHint),
          if (moving) ...[
            const SizedBox(height: 12),
            SpeedGraph(
              samples: model.speedsOf(transfer.id),
              live: transfer.phase == Phase.transferring,
            ),
          ],
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final (index, action) in actions.indexed)
                _ActionButton(
                  action: action,
                  main: index == 0 && action != TransferAction.cancel,
                  onPressed: () => model.perform(action, transfer),
                ),
              if (transfer.fileCount > 1 && !transfer.speedTest)
                TextButton.icon(
                  onPressed: () => setState(() => _showFiles = !_showFiles),
                  icon: Icon(
                    _showFiles ? Icons.expand_less : Icons.expand_more,
                  ),
                  label: Text(_showFiles ? 'Hide files' : 'Show files'),
                ),
            ],
          ),
          if (_showFiles) _FileRows(transfer: transfer, color: color),
        ],
      ),
    );
  }

  static String _subtitle(TransferView transfer) => [
    if (transfer.peerName case final peer?)
      transfer.sending ? 'To $peer' : 'From $peer',
    if (transfer.speedTest)
      '${formatBytes(transfer.totalBytes)}, no disk'
    else if (transfer.fileCount > 0) ...[
      formatFiles(transfer.fileCount),
      formatBytes(transfer.totalBytes),
    ],
  ].join(' · ');

  static String? _detail(TransferView transfer) => switch (transfer.phase) {
    Phase.transferring => [
      '${formatBits(transfer.bytesPerSec)} (${formatRate(transfer.bytesPerSec)})',
      if (transfer.etaMs case final eta?) '${formatDuration(eta)} left',
      transfer.path,
    ].join(' · '),
    Phase.paused =>
      '0 B/s · ${formatBytes(transfer.verifiedBytes)} of '
          '${formatBytes(transfer.totalBytes)}',
    Phase.reconnecting =>
      'Continues at ${formatBytes(transfer.verifiedBytes)} of '
          '${formatBytes(transfer.totalBytes)}',
    Phase.completed when transfer.speedTest =>
      '${formatBits(transfer.averageBytesPerSec)} '
          '(${formatRate(transfer.averageBytesPerSec)})',
    Phase.completed when transfer.averageBytesPerSec > 0 =>
      '${formatBits(transfer.averageBytesPerSec)} on average · every block verified',
    Phase.completed => 'Every block verified',
    Phase.failed => transfer.error,
    _ => null,
  };
}

/// Something a person can change to get more speed.
class _Advice extends StatelessWidget {
  const _Advice(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    final color = Tones.of(context).warning;
    return Semantics(
      liveRegion: true,
      child: Container(
        margin: const EdgeInsets.only(top: 12),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.1),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.shield_outlined, size: 20, color: color),
            const SizedBox(width: 10),
            Expanded(
              child: Text(text, style: Theme.of(context).textTheme.bodyMedium),
            ),
          ],
        ),
      ),
    );
  }
}

class _ProgressRing extends StatelessWidget {
  const _ProgressRing({required this.transfer, required this.color});

  final TransferView transfer;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final percent = (transfer.progress * 100).floor();
    final icon = switch (transfer.phase) {
      Phase.completed => Icons.check,
      Phase.failed => Icons.priority_high,
      Phase.cancelled => Icons.close,
      Phase.paused => Icons.pause,
      _ => null,
    };
    // Unknown until the first bytes are confirmed.
    final waiting =
        !transfer.isEnded &&
        transfer.phase != Phase.paused &&
        transfer.verifiedBytes == 0;
    return Semantics(
      label: '${transfer.status}, $percent percent',
      excludeSemantics: true,
      child: SizedBox.square(
        dimension: 48,
        child: Stack(
          alignment: Alignment.center,
          children: [
            Positioned.fill(
              child: CircularProgressIndicator(
                value: waiting && !MediaQuery.disableAnimationsOf(context)
                    ? null
                    : transfer.progress,
                strokeWidth: 4,
                color: color,
                backgroundColor: Theme.of(context)
                    .colorScheme
                    .surfaceContainerHighest,
              ),
            ),
            if (icon != null)
              Icon(icon, size: 20, color: color)
            else if (!waiting)
              Text(
                '$percent%',
                textScaler: TextScaler.noScaling,
                style: const TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _ActionButton extends StatelessWidget {
  const _ActionButton({
    required this.action,
    required this.main,
    required this.onPressed,
  });

  final TransferAction action;
  final bool main;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final (icon, label) = actionLook(action);
    return main
        ? FilledButton.tonalIcon(
            onPressed: onPressed,
            icon: Icon(icon, size: 18),
            label: Text(label),
          )
        : OutlinedButton.icon(
            onPressed: onPressed,
            icon: Icon(icon, size: 18),
            label: Text(label),
          );
  }
}

class _FileRows extends StatelessWidget {
  const _FileRows({required this.transfer, required this.color});

  static const _limit = 200;

  final TransferView transfer;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final files = AppScope.of(context).engine
        .transferFiles(transferId: transfer.id, limit: _limit);
    final text = Theme.of(context).textTheme;
    final icon = switch (transfer.phase) {
      Phase.completed => Icons.check_circle_outline,
      Phase.failed || Phase.cancelled => Icons.remove_circle_outline,
      Phase.paused => Icons.pause_circle_outline,
      _ => Icons.insert_drive_file_outlined,
    };
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 220),
        child: ListView.builder(
          shrinkWrap: true,
          primary: false,
          itemCount: files.length + (transfer.fileCount > _limit ? 1 : 0),
          itemBuilder: (context, index) => Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: index == files.length
                ? Text(
                    'and ${transfer.fileCount - _limit} more',
                    style: text.bodySmall,
                  )
                : Row(
                    children: [
                      Icon(icon, size: 18, color: color),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          files[index].path,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: text.bodyMedium,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Text(
                        formatBytes(files[index].size),
                        style: text.bodySmall,
                      ),
                    ],
                  ),
          ),
        ),
      ),
    );
  }
}
