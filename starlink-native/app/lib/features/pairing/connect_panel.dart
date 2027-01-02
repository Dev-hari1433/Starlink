import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import '../../core/ticket.dart';
import 'code_card.dart';
import 'prompts.dart';
import 'scanner_page.dart';

/// Takes a code from another device, whether that device sends or receives,
/// and whether files were chosen before or not.
class ConnectPanel extends StatefulWidget {
  const ConnectPanel({super.key});

  @override
  State<ConnectPanel> createState() => _ConnectPanelState();
}

class _ConnectPanelState extends State<ConnectPanel> {
  final _input = TextEditingController();
  String? _error;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _connect(String text) async {
    if (text.trim().isEmpty) return;
    final understood = ParsedTarget.parse(text) != null;
    setState(() {
      _error = understood
          ? null
          : 'Enter the 6-character code or the whole ticket.';
    });
    if (understood) await AppScope.of(context).connect(text);
  }

  Future<void> _scan() async {
    final text = await Navigator.of(context)
        .push<String>(MaterialPageRoute(builder: (_) => const ScannerPage()));
    if (text != null && mounted) await _connect(text);
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final search = model.search;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Enter a code', style: text.titleMedium),
          const SizedBox(height: 4),
          Text(
            model.staged.isEmpty
                ? 'Receive files, or find a device to send to.'
                : 'Send your chosen files, or receive others.',
            style: text.bodySmall,
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('code-field'),
            controller: _input,
            autocorrect: false,
            enableSuggestions: false,
            textCapitalization: TextCapitalization.characters,
            textInputAction: TextInputAction.go,
            onSubmitted: _connect,
            onChanged: (_) {
              if (_error != null) setState(() => _error = null);
            },
            decoration: InputDecoration(
              hintText: 'Code or ticket',
              errorText: _error,
              errorMaxLines: 2,
              suffixIcon: IconButton(
                tooltip: 'Connect',
                onPressed: () => _connect(_input.text),
                icon: const Icon(Icons.arrow_forward),
              ),
            ),
          ),
          if (search != null) ...[
            const SizedBox(height: 8),
            _SearchLine(search: search),
          ],
          if (model.platform.canScan) ...[
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                onPressed: _scan,
                icon: const Icon(Icons.qr_code_scanner, size: 18),
                label: const Text('Scan a QR code'),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// How far the entered code has led.
class _SearchLine extends StatelessWidget {
  const _SearchLine({required this.search});

  final CodeSearch search;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    if (search.isBusy) {
      return Semantics(
        liveRegion: true,
        child: BusyLine(search.text, key: const Key('code-status')),
      );
    }
    final failed = search.step == CodeStep.failed;
    final color = failed
        ? Theme.of(context).colorScheme.error
        : Tones.of(context).success;
    return Semantics(
      liveRegion: true,
      child: Row(
        key: const Key('code-status'),
        children: [
          Icon(
            failed ? Icons.error_outline : Icons.check_circle_outline,
            size: 18,
            color: color,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(search.text, style: TextStyle(color: color)),
          ),
          if (search.step == CodeStep.chooseFiles)
            TextButton(
              onPressed: model.forgetFound,
              child: const Text('Cancel'),
            ),
        ],
      ),
    );
  }
}

/// This device's own code, under which others send files to it.
class ReceivePanel extends StatefulWidget {
  const ReceivePanel({super.key, this.openAtOnce = false});

  /// Shows the code without another tap.
  final bool openAtOnce;

  @override
  State<ReceivePanel> createState() => _ReceivePanelState();
}

class _ReceivePanelState extends State<ReceivePanel> {
  bool _started = false;
  bool _showQr = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started || !widget.openAtOnce) return;
    _started = true;
    final model = AppScope.of(context);
    scheduleMicrotask(model.openInbox);
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final inbox = model.inbox;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Receive', style: text.titleMedium),
          const SizedBox(height: 12),
          if (model.openingInbox)
            const BusyLine('Preparing your code…')
          else if (inbox == null)
            FilledButton.icon(
              onPressed: model.openInbox,
              icon: const Icon(Icons.download, size: 18),
              label: const Text('Show my code'),
            )
          else ...[
            CodeCard(
              code: inbox.code,
              codeKey: const Key('inbox-code'),
              hint: 'Enter this code on the sending device.',
              ticket: inboxLink(inbox.ticket),
              onShowQr: () => setState(() => _showQr = !_showQr),
            ),
            if (_showQr) ...[
              const SizedBox(height: 16),
              Center(child: TicketQr(data: inboxLink(inbox.ticket))),
              const SizedBox(height: 8),
              Text(
                'Whoever scans this can send files to you, from anywhere.',
                style: text.bodySmall,
                textAlign: TextAlign.center,
              ),
            ],
            const SizedBox(height: 4),
            TextButton(
              onPressed: model.closeInbox,
              child: const Text('Stop receiving'),
            ),
          ],
        ],
      ),
    );
  }
}
