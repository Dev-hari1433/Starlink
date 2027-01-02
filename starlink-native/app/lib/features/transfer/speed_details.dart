import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import 'speed_graph.dart';
import 'wifi_watch.dart';

/// Why a transfer is as fast as it is. Closed until someone asks.
class SpeedDetails extends StatelessWidget {
  const SpeedDetails({super.key, required this.transfer});

  final TransferView transfer;

  @override
  Widget build(BuildContext context) => ExpansionTile(
    title: Text('Speed Details', style: Theme.of(context).textTheme.titleSmall),
    shape: const Border(),
    dense: true,
    tilePadding: EdgeInsets.zero,
    childrenPadding: const EdgeInsets.only(bottom: 8),
    expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      WifiWatch(
        builder: (_, wifi) => _Measurements(transfer: transfer, wifi: wifi),
      ),
    ],
  );
}

class _Measurements extends StatelessWidget {
  const _Measurements({required this.transfer, required this.wifi});

  final TransferView transfer;
  final WifiView? wifi;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final tones = Tones.of(context);
    final running = !transfer.isEnded;
    final rtt = transfer.rttMs;
    final loss = transfer.lossPct;
    final tip = running
        ? wifiTip(wifi, isDesktop: model.platform.isDesktop)
        : null;
    Widget advice(String text, String key, Color? color) => Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text(
        text,
        key: Key(key),
        style: TextStyle(fontWeight: FontWeight.w600, color: color),
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (running && transfer.bottleneckHint.isNotEmpty)
          advice(transfer.bottleneckHint, 'bottleneck', null),
        if (tip != null) advice(tip, 'wifi-tip', tones.warning),
        if (running) ...[
          SpeedGraph(
            samples: model.speedsOf(transfer.id),
            live: transfer.phase == Phase.transferring,
          ),
          const SizedBox(height: 8),
        ],
        Fact('Wi-Fi band and link speed', describeWifi(wifi)),
        if (transfer.networks.length > 1)
          for (final network in transfer.networks)
            Fact(
              'Over ${network.name}',
              network.bytesPerSec > 0 ? formatBits(network.bytesPerSec) : '–',
            ),
        Fact('Connection', transfer.path),
        Fact(
          'Round trip',
          rtt == null ? '–' : '${rtt.toStringAsFixed(rtt < 10 ? 2 : 0)} ms',
        ),
        Fact('Network', formatMegabits(transfer.wireMbps)),
        Fact("Sender's disk, reading", formatMegabits(transfer.diskReadMbps)),
        Fact("Receiver's disk, writing", switch (transfer.fsyncMs) {
          0 => formatMegabits(transfer.diskWriteMbps),
          final ms =>
            '${formatMegabits(transfer.diskWriteMbps)}, flushing $ms ms',
        }),
        Fact(
          'Loss and repeats',
          [
            if (loss != null) '${loss.toStringAsFixed(2)}% lost',
            transfer.retransmittedBlocks == 1
                ? '1 block sent again'
                : '${transfer.retransmittedBlocks} blocks sent again',
          ].join(', '),
        ),
        if (transfer.phase == Phase.completed)
          Fact(
            'Final check (BLAKE3)',
            '${transfer.verifyMs.toStringAsFixed(2)} ms',
          ),
      ],
    );
  }
}
