import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import '../home/home_shell.dart';
import 'transfer_card.dart';

/// All transfers, the newest first.
class TransferList extends StatelessWidget {
  const TransferList({super.key});

  @override
  Widget build(BuildContext context) {
    final transfers = AppScope.of(context).transfers;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const PageTitle('Transfers'),
        if (transfers.isEmpty)
          Text(
            'Nothing yet. What you send and receive appears here.',
            style: TextStyle(color: Tones.of(context).muted),
          ),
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
