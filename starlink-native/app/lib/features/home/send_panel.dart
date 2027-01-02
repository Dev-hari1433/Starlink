import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import '../pairing/code_card.dart';

/// Choose files, then tap a device or show a code.
class SendPanel extends StatelessWidget {
  const SendPanel({super.key, this.dropping = false});

  /// Files hover over the window.
  final bool dropping;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Send', style: text.titleMedium),
          const SizedBox(height: 12),
          model.staged.isEmpty
              ? _DropZone(dropping: dropping)
              : const _StagedItems(),
          const SizedBox(height: 16),
          const NearbyList(),
        ],
      ),
    );
  }
}

class _DropZone extends StatelessWidget {
  const _DropZone({required this.dropping});

  final bool dropping;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final text = Theme.of(context).textTheme;
    return AnimatedContainer(
      duration: MediaQuery.disableAnimationsOf(context)
          ? Duration.zero
          : const Duration(milliseconds: 120),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: dropping
            ? scheme.primaryContainer
            : scheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(12),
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
                : model.platform.isDesktop
                ? 'Drop files or folders here'
                : 'Any size, any type',
            style: text.titleSmall,
          ),
          const SizedBox(height: 12),
          const _PickButtons(),
        ],
      ),
    );
  }
}

class _PickButtons extends StatelessWidget {
  const _PickButtons();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        FilledButton.icon(
          onPressed: model.pickFiles,
          icon: const Icon(Icons.add, size: 18),
          label: const Text('Files'),
        ),
        OutlinedButton.icon(
          onPressed: model.pickFolder,
          icon: const Icon(Icons.folder_outlined, size: 18),
          label: const Text('Folder'),
        ),
      ],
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
                  style: text.titleSmall,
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
        const SizedBox(height: 8),
        const _PickButtons(),
        const SizedBox(height: 16),
        const _ShareCode(),
        const SizedBox(height: 4),
        TextButton(onPressed: model.clearStaged, child: const Text('Clear')),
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
      hint: 'Enter this code on the other device to receive.',
      ticket: share.ticket,
      onShowQr: () => model.showQr(visible: true),
    );
  }
}

/// Devices on the same network. Tapping one sends the chosen files.
class NearbyList extends StatelessWidget {
  const NearbyList({super.key, this.onTap, this.hint});

  /// Defaults to sending the chosen files.
  final void Function(Device device)? onTap;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final scheme = Theme.of(context).colorScheme;
    final ready = onTap != null || model.staged.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          hint ?? (ready ? 'Tap a device to send' : 'Nearby devices'),
          style: text.titleSmall,
        ),
        const SizedBox(height: 6),
        if (model.nearby.isEmpty)
          Text(
            'Open Starlink on another device on this network and it shows up '
            'here.',
            style: text.bodySmall,
          ),
        for (final device in model.nearby)
          Material(
            type: MaterialType.transparency,
            child: ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 8),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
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
              trailing: ready ? const Icon(Icons.send, size: 18) : null,
              enabled: !model.preparing,
              onTap: () {
                final tap = onTap;
                if (tap != null) return tap(device);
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
