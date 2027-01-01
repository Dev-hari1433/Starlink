import 'package:material_ui/material_ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';

/// Shows whatever needs an answer on top of the app. It follows the engine's
/// state, so a prompt goes away by itself when the transfer ends.
class PromptLayer extends StatelessWidget {
  const PromptLayer({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final question = model.question;
    final share = model.openShare;
    final Widget? prompt;
    if (question != null) {
      prompt = question.awaitingSas
          ? SasPrompt(key: ValueKey('sas-${question.id}'), transfer: question)
          : OfferPrompt(
              key: ValueKey('offer-${question.id}'),
              transfer: question,
            );
    } else if (share != null) {
      prompt = SharePrompt(share: share);
    } else {
      prompt = null;
    }
    return Stack(
      children: [
        ExcludeFocus(
          excluding: prompt != null,
          child: ExcludeSemantics(excluding: prompt != null, child: child),
        ),
        if (prompt != null) ...[
          const ModalBarrier(dismissible: false, color: Color(0x99000000)),
          SafeArea(
            child: Center(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(20),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 420),
                  child: Panel(
                    padding: const EdgeInsets.all(24),
                    child: FocusScope(autofocus: true, child: prompt),
                  ),
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }
}

/// Both people check that their screens show the same 4 digits.
class SasPrompt extends StatelessWidget {
  const SasPrompt({super.key, required this.transfer});

  final TransferView transfer;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final text = Theme.of(context).textTheme;
    final code = transfer.sasCode ?? '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          'Same code on ${transfer.peerName ?? 'the other device'}?',
          style: text.headlineSmall,
        ),
        const SizedBox(height: 8),
        Text(
          'Matching codes prove that nobody sits between the two devices.',
          style: text.bodyMedium?.copyWith(color: Tones.of(context).muted),
        ),
        const SizedBox(height: 20),
        Semantics(
          label: 'Code ${code.split('').join(' ')}',
          excludeSemantics: true,
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                for (final digit in code.split(''))
                  Container(
                    width: 56,
                    height: 68,
                    margin: const EdgeInsets.symmetric(horizontal: 5),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: scheme.primaryContainer,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      key: const Key('sas-digit'),
                      digit,
                      textScaler: TextScaler.noScaling,
                      style: TextStyle(
                        fontSize: 34,
                        fontWeight: FontWeight.w700,
                        color: scheme.onPrimaryContainer,
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 24),
        FilledButton(
          onPressed: () => model.answerSas(transfer, same: true),
          child: const Text('Codes match'),
        ),
        const SizedBox(height: 8),
        OutlinedButton(
          onPressed: () => model.answerSas(transfer, same: false),
          child: const Text('They are different'),
        ),
      ],
    );
  }
}

/// Another device wants to send something.
class OfferPrompt extends StatefulWidget {
  const OfferPrompt({super.key, required this.transfer});

  final TransferView transfer;

  @override
  State<OfferPrompt> createState() => _OfferPromptState();
}

class _OfferPromptState extends State<OfferPrompt> {
  bool _always = false;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final transfer = widget.transfer;
    final text = Theme.of(context).textTheme;
    final names = transfer.preview.take(4).toList();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          '${transfer.peerName ?? 'Another device'} wants to send you '
          '${transfer.fromClipboard ? 'a clipboard note' : formatFiles(transfer.fileCount)}',
          style: text.headlineSmall,
        ),
        const SizedBox(height: 8),
        Text(
          formatBytes(transfer.totalBytes),
          style: text.bodyMedium?.copyWith(color: Tones.of(context).muted),
        ),
        const SizedBox(height: 12),
        for (final name in names)
          Text(name, maxLines: 1, overflow: TextOverflow.ellipsis),
        if (transfer.fileCount > names.length)
          Text(
            'and ${transfer.fileCount - names.length} more',
            style: text.bodySmall,
          ),
        const SizedBox(height: 12),
        CheckboxListTile(
          value: _always,
          onChanged: (value) => setState(() => _always = value ?? false),
          contentPadding: EdgeInsets.zero,
          controlAffinity: ListTileControlAffinity.leading,
          title: const Text('Always accept from this device'),
        ),
        const SizedBox(height: 12),
        FilledButton(
          onPressed: () =>
              model.answerOffer(transfer, accept: true, alwaysAccept: _always),
          child: const Text('Accept'),
        ),
        const SizedBox(height: 8),
        OutlinedButton(
          onPressed: () => model.answerOffer(transfer, accept: false),
          child: const Text('Decline'),
        ),
      ],
    );
  }
}

/// Code, QR code and ticket for files that wait to be picked up.
class SharePrompt extends StatelessWidget {
  const SharePrompt({super.key, required this.share});

  final ShareOffer share;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final muted = text.bodyMedium?.copyWith(color: Tones.of(context).muted);
    final code = share.code;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text('Ready to send', style: text.headlineSmall),
        const SizedBox(height: 8),
        Text(
          'On the other device, open Receive and scan this. It works from '
          'anywhere.',
          style: muted,
        ),
        const SizedBox(height: 20),
        Center(child: TicketQr(data: share.ticket)),
        if (code != null) ...[
          const SizedBox(height: 20),
          Text(
            share.codeWorksOnline
                ? 'Or type this code, from anywhere'
                : 'On the same Wi-Fi, type this code instead',
            style: muted,
          ),
          const SizedBox(height: 4),
          SelectableText(
            '${code.substring(0, 3)} ${code.substring(3)}',
            key: const Key('share-code'),
            style: const TextStyle(
              fontSize: 32,
              fontWeight: FontWeight.w700,
              letterSpacing: 4,
            ),
          ),
        ],
        const SizedBox(height: 20),
        FilledButton.icon(
          onPressed: () async {
            await model.platform.copyText(share.ticket);
            model.say('Ticket copied.');
          },
          icon: const Icon(Icons.copy, size: 18),
          label: const Text('Copy ticket'),
        ),
        const SizedBox(height: 8),
        OutlinedButton(
          onPressed: () {
            model
              ..hideShare()
              ..say('Still waiting. You find it in your transfers.');
          },
          child: const Text('Hide'),
        ),
      ],
    );
  }
}

/// Always dark on white, because scanners need the contrast.
class TicketQr extends StatelessWidget {
  const TicketQr({super.key, required this.data});

  final String data;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      color: Colors.white,
      borderRadius: BorderRadius.circular(12),
    ),
    child: QrImageView(
      data: data,
      size: 220,
      padding: const EdgeInsets.all(14),
      semanticsLabel: 'QR code with the ticket',
    ),
  );
}
