import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import '../home/home_shell.dart';
import '../pairing/code_card.dart';
import 'boost_bar.dart';

/// Choose files, then tap a device or show a code.
class SendPage extends StatelessWidget {
  const SendPage({super.key, this.dropping = false});

  /// Files hover over the window.
  final bool dropping;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final ready = model.staged.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const PageTitle('Send'),
        // Kept in this order, so that a phone shows the two steps first.
        SideBySide(
          first: [_PickCard(dropping: dropping)],
          second: [
            Panel(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const NearbyList(),
                  if (ready) ...[
                    const SizedBox(height: 20),
                    const _ShareCode(),
                  ],
                ],
              ),
            ),
          ],
        ),
        const SizedBox(height: 16),
        const BoostBar(),
      ],
    );
  }
}

/// Step 1: everything that will be sent, in one place.
class _PickCard extends StatelessWidget {
  const _PickCard({required this.dropping});

  final bool dropping;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final text = Theme.of(context).textTheme;
    final staged = model.staged;
    // All three fit next to each other on most phones.
    const slim = ButtonStyle(
      padding: WidgetStatePropertyAll(EdgeInsets.fromLTRB(12, 10, 14, 10)),
    );
    final known = staged.every((item) => item.size != null);
    final bytes = staged.fold(0, (sum, item) => sum + (item.size ?? 0));
    return Panel(
      padding: const EdgeInsets.all(6),
      child: AnimatedContainer(
        duration: MediaQuery.disableAnimationsOf(context)
            ? Duration.zero
            : const Duration(milliseconds: 120),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: dropping ? scheme.primaryContainer : null,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(
            color: dropping ? scheme.primary : Colors.transparent,
            width: 2,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              dropping
                  ? 'Drop to add'
                  : staged.isNotEmpty
                  ? [
                      staged.length == 1 ? '1 item' : '${staged.length} items',
                      if (known) formatBytes(bytes),
                    ].join(', ')
                  : model.platform.isDesktop
                  ? 'Drop files here'
                  : 'Choose what to send',
              style: text.titleMedium,
            ),
            const SizedBox(height: 4),
            if (staged.isEmpty)
              Text(
                'Any size, any type, in full quality.',
                style: text.bodySmall,
              )
            else
              const _StagedItems(),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                FilledButton.icon(
                  style: slim,
                  onPressed: model.pickFiles,
                  icon: const Icon(Icons.add, size: 18),
                  label: const Text('Files'),
                ),
                OutlinedButton.icon(
                  style: slim,
                  onPressed: model.pickFolder,
                  icon: const Icon(Icons.add, size: 18),
                  label: const Text('Folder'),
                ),
                OutlinedButton.icon(
                  style: slim,
                  onPressed: model.addClipboard,
                  icon: const Icon(Icons.content_paste, size: 18),
                  label: const Text('Clipboard'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _StagedItems extends StatelessWidget {
  const _StagedItems();

  static const _shown = 5;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final more = model.staged.length - _shown;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final item in model.staged.take(_shown))
          Row(
            children: [
              Expanded(
                child: Text(
                  item.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (item.size case final size?)
                Text(formatBytes(size), style: text.bodySmall),
              IconButton(
                tooltip: 'Remove ${item.label}',
                onPressed: () => model.unstage(item),
                icon: const Icon(Icons.close, size: 18),
              ),
            ],
          ),
        if (more > 0) Text('and $more more', style: text.bodySmall),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton(
            style: TextButton.styleFrom(padding: EdgeInsets.zero),
            onPressed: model.clearStaged,
            child: const Text('Clear all'),
          ),
        ),
      ],
    );
  }
}

/// The code that the chosen files wait under, shown without being asked for.
class _ShareCode extends StatelessWidget {
  const _ShareCode();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final share = model.share?.offer;
    final error = model.shareError;
    if (share == null && error == null) {
      return const BusyLine('Preparing the code…');
    }
    if (share == null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            error!,
            style: TextStyle(color: Theme.of(context).colorScheme.error),
          ),
          TextButton(onPressed: model.reshare, child: const Text('Try again')),
        ],
      );
    }
    return CodeCard(
      code: share.code,
      codeKey: const Key('share-code'),
      hint: 'Or enter this code on the other device',
      ticket: share.ticket,
      onShowQr: () => model.showQr(visible: true),
    );
  }
}

/// Devices on the same network. Tapping one sends the chosen files.
class NearbyList extends StatelessWidget {
  const NearbyList({super.key});

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final scheme = Theme.of(context).colorScheme;
    final ready = model.staged.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          ready ? 'Tap a device to send' : 'Nearby devices',
          style: text.titleMedium,
        ),
        const SizedBox(height: 8),
        if (model.nearby.isEmpty)
          Text(
            ready
                ? 'Nobody is here yet. Open Starlink on the other device, or '
                      'use the code below. It works from anywhere.'
                : 'Open Starlink on another device on this Wi-Fi and it shows '
                      'up here. Further away? Choose files to get a code.',
            style: text.bodySmall,
          ),
        for (final device in model.nearby)
          Material(
            type: MaterialType.transparency,
            child: ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 8),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(16),
              ),
              leading: CircleAvatar(
                backgroundColor: scheme.primaryContainer,
                foregroundColor: scheme.onPrimaryContainer,
                child: Text(
                  device.name.characters.firstOrNull?.toUpperCase() ?? '?',
                ),
              ),
              title: Text(
                device.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              subtitle: model.isTrusted(device.id)
                  ? const Text('Trusted')
                  : null,
              trailing: ready ? const _SendArrow() : null,
              enabled: !model.preparing,
              onTap: () {
                if (!ready) return model.say('Choose something to send first.');
                unawaited(
                  model.sendStaged(
                    Target(kind: TargetKind.nearby, value: device.id),
                  ),
                );
              },
            ),
          ),
      ],
    );
  }
}

class _SendArrow extends StatelessWidget {
  const _SendArrow();

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return DecoratedBox(
      decoration: BoxDecoration(color: scheme.primary, shape: BoxShape.circle),
      child: Padding(
        padding: const EdgeInsets.all(8),
        child: Icon(Icons.arrow_forward, size: 18, color: scheme.onPrimary),
      ),
    );
  }
}
