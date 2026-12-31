import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import '../../core/ticket.dart';
import 'prompts.dart';
import 'scanner_page.dart';

/// Everything needed to receive: enter a code or ticket, scan one, or show
/// this device's own QR code.
class ConnectPanel extends StatefulWidget {
  const ConnectPanel({super.key});

  @override
  State<ConnectPanel> createState() => _ConnectPanelState();
}

class _ConnectPanelState extends State<ConnectPanel> {
  final _input = TextEditingController();
  String? _error;
  String? _inbox;
  bool _busy = false;
  bool _makingTicket = false;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _connect(String text) async {
    if (text.trim().isEmpty) return;
    setState(() => _busy = true);
    final understood = await AppScope.of(context).connect(text);
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = understood
          ? null
          : 'Enter the 6-character code or the whole ticket.';
      if (understood) _input.clear();
    });
  }

  Future<void> _scan() async {
    final text = await Navigator.of(context)
        .push<String>(MaterialPageRoute(builder: (_) => const ScannerPage()));
    if (text != null && mounted) await _connect(text);
  }

  Future<void> _toggleInbox() async {
    if (_inbox != null) return setState(() => _inbox = null);
    final model = AppScope.of(context);
    // Finding the way in from the internet can take a few seconds.
    setState(() => _makingTicket = true);
    try {
      final ticket = await model.engine.receiveTicket();
      if (mounted) setState(() => _inbox = inboxLink(ticket));
    } on Object catch (error) {
      model.say(readableError(error));
    } finally {
      if (mounted) setState(() => _makingTicket = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final inbox = _inbox;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Receive', style: text.titleMedium),
          const SizedBox(height: 12),
          TextField(
            key: const Key('code-field'),
            controller: _input,
            autocorrect: false,
            enableSuggestions: false,
            textCapitalization: TextCapitalization.none,
            textInputAction: TextInputAction.go,
            onSubmitted: _connect,
            decoration: InputDecoration(
              hintText: 'Code or ticket',
              errorText: _error,
              errorMaxLines: 2,
              suffixIcon: _busy
                  ? const Padding(
                      padding: EdgeInsets.all(12),
                      child: SizedBox.square(
                        dimension: 20,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    )
                  : IconButton(
                      tooltip: 'Connect',
                      onPressed: () => _connect(_input.text),
                      icon: const Icon(Icons.arrow_forward),
                    ),
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              if (model.platform.canScan)
                OutlinedButton.icon(
                  onPressed: _scan,
                  icon: const Icon(Icons.qr_code_scanner, size: 18),
                  label: const Text('Scan'),
                ),
              OutlinedButton.icon(
                onPressed: _makingTicket ? null : _toggleInbox,
                icon: _makingTicket
                    ? const SizedBox.square(
                        dimension: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.qr_code_2, size: 18),
                label: Text(inbox == null ? 'Show my QR code' : 'Hide QR code'),
              ),
            ],
          ),
          if (inbox != null) ...[
            const SizedBox(height: 16),
            Center(child: TicketQr(data: inbox)),
            const SizedBox(height: 8),
            Text(
              'Whoever scans this can send files to you, from anywhere.',
              style: text.bodySmall,
              textAlign: TextAlign.center,
            ),
            TextButton.icon(
              onPressed: () async {
                await model.platform.copyText(inbox);
                model.say('Ticket copied.');
              },
              icon: const Icon(Icons.copy, size: 18),
              label: const Text('Copy ticket'),
            ),
          ],
        ],
      ),
    );
  }
}
