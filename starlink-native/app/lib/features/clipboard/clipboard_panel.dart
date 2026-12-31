import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import '../home/send_panel.dart';

/// Sends the clipboard with one tap and shows what others sent.
class ClipboardPanel extends StatelessWidget {
  const ClipboardPanel({super.key});

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final received = [
      for (final transfer in model.transfers)
        if (transfer.fromClipboard &&
            !transfer.sending &&
            transfer.phase == Phase.completed &&
            transfer.savedPaths.isNotEmpty)
          transfer,
    ];
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Clipboard', style: text.titleMedium),
          const SizedBox(height: 4),
          Text(
            'Text, links and screenshots you copied.',
            style: text.bodySmall,
          ),
          const SizedBox(height: 12),
          NearbyList(
            hint: 'Tap a device to send your clipboard',
            onTap: model.beamClipboard,
          ),
          const SizedBox(height: 8),
          Align(
            alignment: Alignment.centerLeft,
            child: OutlinedButton.icon(
              onPressed: model.addClipboard,
              icon: const Icon(Icons.content_paste, size: 18),
              label: const Text('Add to files to send'),
            ),
          ),
          for (final transfer in received) ...[
            const SizedBox(height: 12),
            ReceivedNote(key: ValueKey(transfer.id), transfer: transfer),
          ],
        ],
      ),
    );
  }
}

/// A clipboard item from another device.
class ReceivedNote extends StatefulWidget {
  const ReceivedNote({super.key, required this.transfer});

  final TransferView transfer;

  @override
  State<ReceivedNote> createState() => _ReceivedNoteState();
}

class _ReceivedNoteState extends State<ReceivedNote> {
  Future<String?>? _text;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _text ??= AppScope.of(context).platform
        .readText(widget.transfer.savedPaths.first);
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: FutureBuilder(
          future: _text,
          builder: (context, snapshot) {
            final content = snapshot.data;
            final link = _link(content);
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  content ?? 'Screenshot',
                  maxLines: 6,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    OutlinedButton.icon(
                      onPressed: () =>
                          model.perform(TransferAction.copy, widget.transfer),
                      icon: const Icon(Icons.copy, size: 18),
                      label: const Text('Copy'),
                    ),
                    if (link != null)
                      OutlinedButton.icon(
                        onPressed: () => model.platform.openLink(link),
                        icon: const Icon(Icons.open_in_new, size: 18),
                        label: const Text('Open link'),
                      ),
                  ],
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  /// Only web links, so that a note cannot start other programs.
  static Uri? _link(String? text) {
    final uri = text == null ? null : Uri.tryParse(text.trim());
    final isWeb =
        uri != null && (uri.isScheme('https') || uri.isScheme('http'));
    return isWeb && uri.host.isNotEmpty ? uri : null;
  }
}
