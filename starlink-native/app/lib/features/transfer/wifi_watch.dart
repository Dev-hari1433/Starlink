import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../src/rust/api/types.dart';

/// Says what to do when a radio is on the slow band. `null` when all is well.
String? wifiTip(WifiView? wifi, {required bool isDesktop}) {
  final frequency = wifi?.frequencyMhz ?? 0;
  if (frequency < 2400 || frequency >= 3000) return null;
  return isDesktop
      ? 'This computer is on 2.4 GHz Wi-Fi (~80 Mbps max) — switch to 5 GHz, '
            'Phone Hotspot, or USB Tethering for 3×–10× faster speeds.'
      : 'Phone is on 2.4 GHz Wi-Fi (~80 Mbps max) — switch to 5 GHz, '
            'Phone Hotspot, or USB Tethering for 3×–10× faster speeds.';
}

/// For example `5 GHz, 433 Mbps link`.
String describeWifi(WifiView? wifi) {
  if (wifi == null) return 'Not on Wi-Fi';
  final band = switch (wifi.frequencyMhz) {
    null => null,
    < 3000 => '2.4 GHz',
    < 5925 => '5 GHz',
    _ => '6 GHz',
  };
  final rate = wifi.megabits;
  final parts = [?band, if (rate != null) '$rate Mbps link'];
  return parts.isEmpty ? 'Connected' : parts.join(', ');
}

/// Asks for the Wi-Fi now and then while it is on the screen: a phone changes
/// its band and its link rate all the time.
class WifiWatch extends StatefulWidget {
  const WifiWatch({required this.builder, super.key});

  final Widget Function(BuildContext context, WifiView? wifi) builder;

  @override
  State<WifiWatch> createState() => _WifiWatchState();
}

class _WifiWatchState extends State<WifiWatch> {
  Timer? _timer;
  WifiView? _wifi;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_timer != null) return;
    _timer = Timer.periodic(const Duration(seconds: 3), (_) => _ask());
    unawaited(_ask());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _ask() async {
    final wifi = await AppScope.of(context).platform.wifiLink();
    if (mounted && wifi != _wifi) setState(() => _wifi = wifi);
  }

  @override
  Widget build(BuildContext context) => widget.builder(context, _wifi);
}

String formatMegabits(double? value) =>
    value == null || value <= 0 ? '–' : formatBits((value * 1e6 / 8).round());

/// A name and its value, such as a measurement.
class Fact extends StatelessWidget {
  const Fact(this.name, this.value, {super.key});

  final String name;
  final String value;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 4),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(
          flex: 2,
          child: Text(name, style: Theme.of(context).textTheme.bodySmall),
        ),
        const SizedBox(width: 12),
        Expanded(
          flex: 3,
          child: Text(
            value,
            style: const TextStyle(
              fontFeatures: [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ],
    ),
  );
}
