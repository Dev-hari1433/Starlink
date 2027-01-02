import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/app_model.dart';
import '../../core/platform.dart';
import '../../core/theme.dart';
import '../pairing/code_card.dart';

/// What cameras understand as "join this Wi-Fi".
String wifiQr(BoostNetwork network) {
  String escape(String text) =>
      text.replaceAllMapped(RegExp(r'[\\;,:"]'), (match) => '\\${match[0]}');
  return 'WIFI:T:WPA;S:${escape(network.name)};'
      'P:${escape(network.password)};;';
}

/// Lets a computer join the phone directly. Through a router, every byte
/// crosses the air twice, and often on the slow band.
class BoostCard extends StatelessWidget {
  const BoostCard({super.key});

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    if (!model.platform.canBoost) return const SizedBox.shrink();
    final text = Theme.of(context).textTheme;
    final network = model.boost;
    final problem = model.boostProblem;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Direct 5 GHz Boost', style: text.titleMedium),
          const SizedBox(height: 4),
          Text(
            network == null
                ? 'Skips the router: the computer joins this phone directly. '
                      'Uses no mobile data.'
                : 'Join this network on the computer. It has no internet, '
                      'which is fine.',
            style: text.bodySmall,
          ),
          if (network != null) _Joining(network: network),
          if (problem != null)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                problem,
                key: const Key('boost-problem'),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          const SizedBox(height: 12),
          if (model.boosting)
            const BusyLine('Starting the direct network')
          else if (network == null)
            FilledButton.tonalIcon(
              key: const Key('boost'),
              onPressed: () => unawaited(model.startBoost()),
              icon: const Icon(Icons.bolt, size: 18),
              label: const Text('Direct 5 GHz Boost (Skip Router)'),
            )
          else
            OutlinedButton(
              key: const Key('boost-stop'),
              onPressed: () => unawaited(model.stopBoost()),
              child: const Text('End direct network'),
            ),
        ],
      ),
    );
  }
}

class _Joining extends StatelessWidget {
  const _Joining({required this.network});

  final BoostNetwork network;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final tones = Tones.of(context);
    final text = Theme.of(context).textTheme;
    final joined = model.nearby.firstOrNull;
    Widget line(String name, String value) => Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(name, style: text.bodySmall),
          SelectableText(
            value,
            style: text.titleMedium?.copyWith(
              fontFeatures: const [FontFeature.slashedZero()],
            ),
          ),
        ],
      ),
    );
    final slow = network.frequencyMhz > 0 && network.frequencyMhz < 3000;
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            spacing: 16,
            runSpacing: 12,
            children: [
              // Cameras need dark squares on white, also in the dark theme.
              ColoredBox(
                color: Colors.white,
                child: Padding(
                  padding: const EdgeInsets.all(8),
                  child: QrImageView(
                    data: wifiQr(network),
                    size: 132,
                    padding: EdgeInsets.zero,
                  ),
                ),
              ),
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  line('Wi-Fi network', network.name),
                  line('Password', network.password),
                ],
              ),
            ],
          ),
          const SizedBox(height: 8),
          if (slow || network.frequencyMhz == 0)
            Text(
              slow
                  ? 'This phone only offers 2.4 GHz here, which is slower. '
                        'Its own 5 GHz hotspot in the system settings is faster.'
                  : 'Android chose the band. If it is slow, set the hotspot in '
                        'the system settings to 5 GHz and use that instead.',
              style: TextStyle(color: tones.warning),
            ),
          Text(
            joined == null
                ? 'Waiting for the computer. Open Starlink there as well.'
                : 'Connected: ${joined.name} is here. Send as usual.',
            key: const Key('boost-peer'),
            style: TextStyle(
              color: joined == null ? tones.muted : tones.success,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}
