import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';

/// A code of this device, how far it reaches, and its QR code.
class CodeCard extends StatelessWidget {
  const CodeCard({
    super.key,
    required this.code,
    required this.codeKey,
    required this.hint,
    required this.ticket,
    required this.onShowQr,
  });

  /// Without one, only the QR code works.
  final String? code;
  final Key codeKey;
  final String hint;
  final String ticket;
  final VoidCallback onShowQr;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final text = Theme.of(context).textTheme;
    final code = this.code;
    final (icon, reach) = switch (code == null ? null : model.reachOf(code)) {
      CodeReach.anywhere => (Icons.public, 'Works from anywhere'),
      CodeReach.publishing => (
        Icons.wifi,
        'Works on this Wi-Fi. Opening it to the internet…',
      ),
      CodeReach.localNetwork ||
      null => (Icons.wifi, 'Works on the same network only'),
    };
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: scheme.primaryContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            code == null ? 'Scan the QR code on the other device.' : hint,
            style: text.bodySmall?.copyWith(color: scheme.onPrimaryContainer),
          ),
          if (code != null) ...[
            const SizedBox(height: 4),
            FittedBox(
              fit: BoxFit.scaleDown,
              alignment: Alignment.centerLeft,
              child: SelectableText(
                formatCode(code),
                key: codeKey,
                semanticsLabel: 'Code ${code.split('').join(' ')}',
                style: TextStyle(
                  fontSize: 34,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 4,
                  color: scheme.onPrimaryContainer,
                ),
              ),
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                Icon(icon, size: 16, color: scheme.onPrimaryContainer),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    reach,
                    style: text.bodySmall?.copyWith(
                      color: scheme.onPrimaryContainer,
                    ),
                  ),
                ),
              ],
            ),
          ],
          const SizedBox(height: 10),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              OutlinedButton.icon(
                onPressed: onShowQr,
                icon: const Icon(Icons.qr_code_2, size: 18),
                label: const Text('QR code'),
              ),
              OutlinedButton.icon(
                onPressed: () async {
                  await model.platform.copyText(code ?? ticket);
                  model.say(code == null ? 'Ticket copied.' : 'Code copied.');
                },
                icon: const Icon(Icons.copy, size: 18),
                label: Text(code == null ? 'Copy ticket' : 'Copy code'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Something is under way.
class BusyLine extends StatelessWidget {
  const BusyLine(this.label, {super.key});

  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 8),
    child: Row(
      children: [
        const SizedBox.square(
          dimension: 18,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(label, style: TextStyle(color: Tones.of(context).muted)),
        ),
      ],
    ),
  );
}
