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
    final text = Theme.of(context).textTheme;
    final code = this.code;
    const ink = Color(0xFFFFFFFF);
    const soft = Color(0xFFC7C7CC);
    final (dot, reach) = switch (code == null ? null : model.reachOf(code)) {
      CodeReach.anywhere => (
        const Color(0xFF34D399),
        'Ready on Same Wi-Fi & Anywhere',
      ),
      CodeReach.localNetwork => (soft, 'Same Wi-Fi only (offline)'),
      CodeReach.publishing || null => (
        const Color(0xFFF5B84A),
        'Ready on Same Wi-Fi. Opening to anywhere…',
      ),
    };
    final button = OutlinedButton.styleFrom(
      foregroundColor: ink,
      backgroundColor: Colors.transparent,
      side: const BorderSide(color: Color(0x66FFFFFF)),
    );
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: Tones.of(context).code,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            code == null ? 'Scan the QR code on the other device.' : hint,
            style: text.bodySmall?.copyWith(color: soft),
          ),
          if (code != null) ...[
            const SizedBox(height: 8),
            FittedBox(
              fit: BoxFit.scaleDown,
              alignment: Alignment.centerLeft,
              child: SelectableText(
                formatCode(code),
                key: codeKey,
                semanticsLabel: 'Code ${code.split('').join(' ')}',
                style: const TextStyle(
                  fontFamily: monoFont,
                  fontSize: 46,
                  height: 1.1,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 2,
                  color: ink,
                ),
              ),
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                Dot(dot),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    reach,
                    style: text.bodySmall?.copyWith(
                      color: ink,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
          ],
          const SizedBox(height: 16),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              OutlinedButton.icon(
                style: button,
                onPressed: onShowQr,
                icon: const Icon(Icons.qr_code_2, size: 18),
                label: const Text('QR Code'),
              ),
              OutlinedButton.icon(
                style: button,
                onPressed: () async {
                  await model.platform.copyText(code ?? ticket);
                  model.say(code == null ? 'Ticket copied.' : 'Code copied.');
                },
                icon: const Icon(Icons.copy, size: 18),
                label: Text(code == null ? 'Copy Ticket' : 'Copy Code'),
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
