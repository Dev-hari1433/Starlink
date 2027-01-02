import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import 'transfer_card.dart';

/// All transfers, the newest first.
class TransferList extends StatelessWidget {
  const TransferList({super.key});

  @override
  Widget build(BuildContext context) {
    final transfers = AppScope.of(context).transfers;
    if (transfers.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 24),
        child: Text(
          'Transfers you send and receive appear here.',
          style: TextStyle(color: Tones.of(context).muted),
        ),
      );
    }
    return Column(
      children: [
        for (final transfer in transfers)
          Padding(
            key: ValueKey(transfer.id),
            padding: const EdgeInsets.only(bottom: 12),
            child: TransferCard(transfer: transfer),
          ),
      ],
    );
  }
}
