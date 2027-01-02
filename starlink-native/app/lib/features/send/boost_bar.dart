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

/// Two ways to more speed: without the router, and with a cable as well.
class BoostBar extends StatefulWidget {
  const BoostBar({super.key});

  @override
  State<BoostBar> createState() => _BoostBarState();
}

class _BoostBarState extends State<BoostBar> {
  Timer? _timer;

  /// How to join a phone, shown on a computer.
  bool _showSteps = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_timer != null) return;
    final model = AppScope.of(context);
    void look() => unawaited(model.refreshLinks());
    // A cable may be plugged in at any time.
    _timer = Timer.periodic(linkInterval, (_) => look());
    scheduleMicrotask(look);
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final scheme = Theme.of(context).colorScheme;
    final tones = Tones.of(context);
    final network = model.boost;
    final problem = model.boostProblem;
    final canBoost = model.platform.canBoost;
    final bond = model.settings.bondCable;
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(Icons.bolt, size: 22, color: scheme.primary),
              const SizedBox(width: 6),
              Expanded(child: Text('Boost Speed', style: text.titleMedium)),
            ],
          ),
          const SizedBox(height: 4),
          _BoostRow(
            key: const Key('boost'),
            title: 'Direct 5 GHz Wireless',
            subtitle: canBoost
                ? 'The computer joins this phone. No router in between.'
                : 'Join the phone directly. No router in between.',
            value: canBoost ? network != null || model.boosting : _showSteps,
            onChanged: switch (canBoost) {
              true when model.boosting => null,
              true => (wanted) => unawaited(
                wanted ? model.startBoost() : model.stopBoost(),
              ),
              false => (wanted) => setState(() => _showSteps = wanted),
            },
          ),
          if (model.boosting) const BusyLine('Starting the direct network'),
          if (problem != null)
            Text(
              problem,
              key: const Key('boost-problem'),
              style: TextStyle(color: scheme.error),
            ),
          if (network != null) _Joining(network: network),
          if (!canBoost && _showSteps) const _JoinSteps(),
          const Divider(height: 20),
          _BoostRow(
            key: const Key('bond-cable'),
            title: 'Bond Wi-Fi + USB',
            subtitle:
                'Connect the phone by cable and turn on USB tethering. '
                'Both then carry one transfer.',
            value: bond,
            onChanged: (wanted) => unawaited(model.setBondCable(wanted)),
          ),
          if (model.hasBond)
            Align(
              alignment: Alignment.centerLeft,
              child: Pill(
                'Bonded: Wi-Fi + USB active',
                key: const Key('bond-active'),
                color: tones.success,
              ),
            ),
        ],
      ),
    );
  }
}

class _BoostRow extends StatelessWidget {
  const _BoostRow({
    super.key,
    required this.title,
    required this.subtitle,
    required this.value,
    required this.onChanged,
  });

  final String title;
  final String subtitle;
  final bool value;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) => SwitchListTile(
    contentPadding: EdgeInsets.zero,
    title: Text(title, style: Theme.of(context).textTheme.titleSmall),
    subtitle: Text(subtitle),
    value: value,
    onChanged: onChanged,
  );
}

/// What to do on the computer.
class _JoinSteps extends StatelessWidget {
  const _JoinSteps();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    const steps = [
      'On the phone, turn on "Direct 5 GHz Wireless" in Starlink.',
      'On this computer, join the Wi-Fi network that the phone shows.',
      'The phone appears under "Nearby devices". Send as usual.',
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final (index, step) in steps.indexed)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text('${index + 1}. $step'),
          ),
        const SizedBox(height: 8),
        OutlinedButton.icon(
          onPressed: () => unawaited(
            model.platform.openLink(Uri.parse('ms-availablenetworks:')),
          ),
          icon: const Icon(Icons.wifi, size: 18),
          label: const Text('Show Wi-Fi networks'),
        ),
      ],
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
          Text(
            'Join this network on the computer. It has no internet, which is '
            'fine. This phone is fastest while it is on no other Wi-Fi.',
            style: text.bodySmall,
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
