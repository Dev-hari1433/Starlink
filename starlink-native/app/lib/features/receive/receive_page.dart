import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import '../../core/ticket.dart';
import '../home/home_shell.dart';
import '../pairing/code_card.dart';
import '../pairing/prompts.dart';
import '../pairing/scanner_page.dart';

/// The only place for codes of other devices, and this device's own code.
class ReceivePage extends StatelessWidget {
  const ReceivePage({super.key});

  @override
  Widget build(BuildContext context) => const Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      PageTitle('Receive'),
      SideBySide(first: [_EnterCode()], second: [_MyCode()]),
    ],
  );
}

/// Writes codes the way they are shown: `j97xrx` → `J97 XRX`. Leaves a pasted
/// ticket as it is.
class CodeFormatter extends TextInputFormatter {
  static final _code = RegExp(r'^[a-zA-Z0-9]{0,6}$');

  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) {
    String bare(String text) => text.replaceAll(RegExp(r'[\s-]'), '');
    final typed = bare(newValue.text);
    if (!_code.hasMatch(typed)) return newValue;
    final code = typed.toUpperCase();
    final text = code.length > 3
        ? '${code.substring(0, 3)} ${code.substring(3)}'
        : code;
    final cursor = newValue.selection.end;
    if (cursor < 0) return TextEditingValue(text: text);
    // The cursor stays behind the same character.
    final before = bare(newValue.text.substring(0, cursor)).length;
    return TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(
        offset: before > 3 ? before + 1 : before,
      ),
    );
  }
}

/// Takes a code from another device, whether that device sends or receives,
/// and whether files were chosen before or not.
class _EnterCode extends StatefulWidget {
  const _EnterCode();

  @override
  State<_EnterCode> createState() => _EnterCodeState();
}

class _EnterCodeState extends State<_EnterCode> {
  final _input = TextEditingController();
  String? _error;

  /// What the last search was for, so that six characters start only one.
  String _searched = '';

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  void _onChanged(String text) {
    if (_error != null) setState(() => _error = null);
    final code = text.replaceAll(' ', '');
    if (code.length != 6) {
      _searched = '';
    } else if (code != _searched) {
      unawaited(_connect(text));
    }
  }

  Future<void> _connect(String text) async {
    if (text.trim().isEmpty) return;
    final understood = ParsedTarget.parse(text) != null;
    _searched = text.replaceAll(' ', '');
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
    final scheme = Theme.of(context).colorScheme;
    final search = model.search;
    final staged = model.staged.length;
    const mono = TextStyle(
      fontFamily: monoFont,
      fontSize: 32,
      fontWeight: FontWeight.w600,
      letterSpacing: 2,
    );
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Enter 6-Digit Code', style: text.titleMedium),
          const SizedBox(height: 4),
          Text(
            staged == 0
                ? 'The code on the other device. It works on the same Wi-Fi '
                      'and from anywhere.'
                : 'Your ${staged == 1 ? 'item goes' : '$staged items go'} to '
                      'the device that shows this code, if it is waiting for '
                      'files.',
            style: text.bodySmall,
          ),
          const SizedBox(height: 16),
          TextField(
            key: const Key('code-field'),
            controller: _input,
            autocorrect: false,
            enableSuggestions: false,
            textAlign: TextAlign.center,
            textCapitalization: TextCapitalization.characters,
            textInputAction: TextInputAction.go,
            inputFormatters: [CodeFormatter()],
            onSubmitted: _connect,
            onChanged: _onChanged,
            style: mono,
            decoration: InputDecoration(
              hintText: 'J97 XRX',
              hintStyle: mono.copyWith(color: scheme.outline),
              errorText: _error,
              errorMaxLines: 2,
              suffixIcon: Padding(
                padding: const EdgeInsets.all(8),
                child: IconButton.filled(
                  tooltip: 'Connect',
                  onPressed: () => _connect(_input.text),
                  icon: Icon(Icons.arrow_forward, color: scheme.onPrimary),
                ),
              ),
            ),
          ),
          if (search != null) ...[
            const SizedBox(height: 12),
            _SearchLine(search: search),
          ],
          if (model.platform.canScan) ...[
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: _scan,
              icon: const Icon(Icons.qr_code_scanner, size: 18),
              label: const Text('Scan QR'),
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
class _MyCode extends StatefulWidget {
  const _MyCode();

  @override
  State<_MyCode> createState() => _MyCodeState();
}

class _MyCodeState extends State<_MyCode> {
  bool _showQr = false;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final inbox = model.inbox;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Let others send to you', style: text.titleMedium),
          const SizedBox(height: 4),
          Text(
            'They enter your code. You see what comes before you accept it.',
            style: text.bodySmall,
          ),
          const SizedBox(height: 16),
          if (model.openingInbox)
            const BusyLine('Preparing your code…')
          else if (inbox == null)
            FilledButton(
              onPressed: model.openInbox,
              child: const Text('Show My Receive Code'),
            )
          else ...[
            CodeCard(
              code: inbox.code,
              codeKey: const Key('inbox-code'),
              hint: 'Enter this code on the sending device',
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
