import '../src/rust/api/types.dart';

/// Marks a ticket that asks for files, unlike one that offers some.
const _inboxPrefix = 'to:';

String inboxLink(String ticket) => '$_inboxPrefix$ticket';

/// What a scanned or typed text means.
class ParsedTarget {
  const ParsedTarget(this.target, {required this.isInbox});

  final Target target;

  /// The other device waits to receive.
  final bool isInbox;

  static final _code = RegExp(r'^[A-Z0-9]{6}$');

  static ParsedTarget? parse(String input) {
    var text = input.trim();
    final isInbox = text.startsWith(_inboxPrefix);
    if (isInbox) text = text.substring(_inboxPrefix.length);
    if (text.startsWith('starlink1:')) {
      return ParsedTarget(
        Target(kind: TargetKind.ticket, value: text),
        isInbox: isInbox,
      );
    }
    final code = text.toUpperCase().replaceAll(RegExp(r'[\s-]'), '');
    if (!isInbox && _code.hasMatch(code)) {
      return ParsedTarget(
        Target(kind: TargetKind.code, value: code),
        isInbox: false,
      );
    }
    return null;
  }
}
