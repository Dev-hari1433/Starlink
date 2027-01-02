import 'package:flutter_test/flutter_test.dart';
import 'package:starlink_app/core/phase.dart';
import 'package:starlink_app/src/rust/api/types.dart';

import 'fakes.dart';

void main() {
  test('every phase has one status, tone and set of buttons', () {
    const a = TransferAction.values;
    final expected = <Phase, (String, PhaseTone, List<TransferAction>)>{
      Phase.idle: ('Preparing', PhaseTone.neutral, [a.byName('cancel')]),
      Phase.pairing: (
        'Waiting for the other device',
        PhaseTone.neutral,
        [a.byName('cancel')],
      ),
      Phase.connecting: ('Connecting', PhaseTone.neutral, [a.byName('cancel')]),
      Phase.ready: ('Connected', PhaseTone.neutral, [a.byName('cancel')]),
      Phase.offering: (
        'Waiting for approval',
        PhaseTone.neutral,
        [a.byName('cancel')],
      ),
      Phase.transferring: (
        'Sending',
        PhaseTone.active,
        [TransferAction.pause, TransferAction.cancel, TransferAction.trust],
      ),
      Phase.paused: (
        'Paused',
        PhaseTone.waiting,
        [TransferAction.resume, TransferAction.cancel],
      ),
      Phase.reconnecting: (
        'Reconnecting',
        PhaseTone.waiting,
        [TransferAction.retry, TransferAction.cancel],
      ),
      Phase.verifying: ('Verifying', PhaseTone.active, [a.byName('cancel')]),
      Phase.completed: (
        'Sent',
        PhaseTone.good,
        [TransferAction.trust, TransferAction.remove],
      ),
      Phase.cancelled: (
        'Cancelled',
        PhaseTone.neutral,
        [TransferAction.remove],
      ),
      Phase.failed: ('Failed', PhaseTone.bad, [TransferAction.remove]),
    };
    expect(expected.keys, unorderedEquals(Phase.values));
    for (final MapEntry(key: phase, value: (status, tone, actions))
        in expected.entries) {
      final view = transfer(phase: phase);
      expect(view.status, status);
      expect(view.tone, tone);
      expect(view.actions(trusted: false), actions, reason: '$phase');
    }
  });

  test('contradicting buttons never appear together', () {
    for (final phase in Phase.values) {
      for (final sending in [true, false]) {
        for (final canRetry in [true, false]) {
          final actions = transfer(
            phase: phase,
            sending: sending,
            canRetry: canRetry,
          ).actions(trusted: false, shared: true);
          expect(actions.toSet().length, actions.length);
          bool has(TransferAction action) => actions.contains(action);
          expect(
            has(TransferAction.pause) && has(TransferAction.resume),
            false,
          );
          expect(
            has(TransferAction.cancel) && has(TransferAction.remove),
            false,
          );
          expect(actions, isNotEmpty);
        }
      }
    }
  });

  test('details follow direction, retry and trust', () {
    final received = transfer(phase: Phase.completed, sending: false);
    expect(received.status, 'Received');
    expect(received.progress, 1);
    expect(received.actions(trusted: true), [
      TransferAction.openFolder,
      TransferAction.share,
      TransferAction.remove,
    ]);
    expect(
      transfer(phase: Phase.failed, canRetry: true).actions(trusted: true),
      [TransferAction.retry, TransferAction.discard],
    );
    expect(
      transfer(phase: Phase.pairing).actions(trusted: false, shared: true),
      [TransferAction.showCode, TransferAction.cancel],
    );
    expect(
      transfer(phase: Phase.pairing, awaitingSas: true).status,
      'Compare codes',
    );
  });
}
