import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';

/// How the current connection works. Closed until someone asks. What decides the
/// speed fits on one screenshot; everything else is under "More details".
class DiagnosticsPanel extends StatelessWidget {
  const DiagnosticsPanel({super.key});

  @override
  Widget build(BuildContext context) => Panel(
    padding: EdgeInsets.zero,
    child: ExpansionTile(
      title: Text(
        'Diagnostics',
        style: Theme.of(context).textTheme.titleMedium,
      ),
      shape: const Border(),
      childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
      children: const [
        _SpeedTest(),
        SizedBox(height: 12),
        WifiWatch(builder: _measurements),
        _Details(),
        SizedBox(height: 12),
        _Doctor(),
      ],
    ),
  );

  static Widget _measurements(BuildContext context, WifiView? wifi) =>
      _Measurements(wifi: wifi);
}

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

String _mbps(double? value) =>
    value == null || value <= 0 ? '–' : formatBits((value * 1e6 / 8).round());

class _Measurements extends StatelessWidget {
  const _Measurements({required this.wifi});

  final WifiView? wifi;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final transfer = model.focused;
    final rtt = transfer?.rttMs;
    final measured = transfer != null && transfer.path.isNotEmpty;
    final hint = transfer?.bottleneckHint ?? '';
    final tip = wifiTip(wifi, isDesktop: model.platform.isDesktop);
    final loss = transfer?.lossPct;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (hint.isNotEmpty && !transfer!.isEnded)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              hint,
              key: const Key('bottleneck'),
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
          ),
        if (tip != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              tip,
              key: const Key('wifi-tip'),
              style: TextStyle(
                color: Tones.of(context).warning,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        _Fact(
          'Active connections',
          measured ? transfer.path : 'No connection yet',
        ),
        _Fact('Wi-Fi band and link speed', describeWifi(wifi)),
        _Fact(
          'Round trip',
          rtt == null ? '–' : '${rtt.toStringAsFixed(rtt < 10 ? 2 : 0)} ms',
        ),
        _Fact(
          'Packet loss and retries',
          measured
              ? [
                  if (loss != null) '${loss.toStringAsFixed(2)}% lost',
                  '${transfer.congestionEvents} slowdowns',
                  '${transfer.retransmittedBlocks} blocks repeated',
                ].join(', ')
              : '–',
        ),
        _Fact(
          'Network speed',
          measured
              ? '${formatBits(transfer.bytesPerSec)} '
                    '(${formatRate(transfer.bytesPerSec)})'
              : '–',
        ),
        _Fact('Average speed', switch (transfer) {
          final it? when measured =>
            '${formatBits(it.averageBytesPerSec)} '
                '(${formatRate(it.averageBytesPerSec)})',
          _ => '–',
        }),
        _Fact("Receiver's disk, writing", switch (transfer?.fsyncMs ?? 0) {
          0 => _mbps(transfer?.diskWriteMbps),
          final ms => '${_mbps(transfer?.diskWriteMbps)}, flushing $ms ms',
        }),
        _Fact(
          'Final check (BLAKE3)',
          transfer?.phase == Phase.completed
              ? '${transfer!.verifyMs.toStringAsFixed(2)} ms'
              : '–',
        ),
      ],
    );
  }
}

/// What only matters once the lines above do not explain the speed.
class _Details extends StatelessWidget {
  const _Details();

  @override
  Widget build(BuildContext context) => ExpansionTile(
    title: Text('More details', style: Theme.of(context).textTheme.bodyMedium),
    shape: const Border(),
    dense: true,
    tilePadding: EdgeInsets.zero,
    expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
    children: const [_DetailFacts()],
  );
}

class _DetailFacts extends StatelessWidget {
  const _DetailFacts();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final transfer = model.focused;
    final memory = model.engine.memory();
    String mib(int bytes) => (bytes / (1024 * 1024)).toStringAsFixed(0);
    final measured = transfer != null && transfer.path.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _Fact("Sender's disk, reading", _mbps(transfer?.diskReadMbps)),
        _Fact('Data on the wire', _mbps(transfer?.wireMbps)),
        _Fact(
          'Waiting for buffers',
          measured ? '${transfer.poolWaitPct}%' : '–',
        ),
        _Fact(
          'Transfer memory',
          '${mib(memory.inUseBytes)} of ${mib(memory.capacityBytes)} MiB, '
              'peak ${mib(memory.peakBytes)} MiB',
        ),
      ],
    );
  }
}

/// Measures the connection alone, without reading or writing a file.
class _SpeedTest extends StatelessWidget {
  const _SpeedTest();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final targets = {
      for (final device in model.nearby)
        device.name: Target(kind: TargetKind.nearby, value: device.id),
      'Scanned device': ?model.scannedTarget,
    };
    final testing = model.transfers.any(
      (transfer) => transfer.speedTest && !transfer.isEnded,
    );
    final ready = targets.isNotEmpty && !testing && !model.preparing;
    Widget button(VoidCallback? onPressed) => FilledButton.tonalIcon(
      onPressed: onPressed,
      icon: const Icon(Icons.speed, size: 18),
      label: Text(testing ? 'Testing' : 'Link Speed Test (No Disk)'),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // One tap while there is no choice to make.
        if (targets.length <= 1)
          button(ready ? () => model.testSpeed(targets.values.first) : null)
        else
          MenuAnchor(
            menuChildren: [
              for (final MapEntry(key: name, value: target) in targets.entries)
                MenuItemButton(
                  onPressed: () => model.testSpeed(target),
                  child: Text(name),
                ),
            ],
            builder: (context, menu, _) => button(
              ready ? () => menu.isOpen ? menu.close() : menu.open() : null,
            ),
          ),
        const SizedBox(height: 4),
        Text(
          targets.isEmpty
              ? 'Open Starlink on another device nearby to test the connection.'
              : 'Sends 256 MiB from memory to memory. Nothing is saved.',
          style: Theme.of(context).textTheme.bodySmall,
        ),
      ],
    );
  }
}

class _Doctor extends StatelessWidget {
  const _Doctor();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final report = model.doctor;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Align(
          alignment: Alignment.centerLeft,
          child: OutlinedButton.icon(
            onPressed: model.doctorRunning ? null : model.runDoctor,
            icon: model.doctorRunning
                ? const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.network_check, size: 18),
            label: Text(
              model.doctorRunning ? 'Checking' : 'Run Network Doctor',
            ),
          ),
        ),
        if (report != null) ...[
          const SizedBox(height: 12),
          WifiWatch(
            builder: (_, wifi) => _DoctorResult(report: report, wifi: wifi),
          ),
        ],
      ],
    );
  }
}

class _DoctorResult extends StatelessWidget {
  const _DoctorResult({required this.report, required this.wifi});

  final DoctorView report;
  final WifiView? wifi;

  @override
  Widget build(BuildContext context) {
    final tones = Tones.of(context);
    final rtt = report.relayRttMs;
    final isDesktop = AppScope.of(context).platform.isDesktop;
    final problems = [?wifiTip(wifi, isDesktop: isDesktop), ...report.problems];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (problems.isEmpty)
          Text(
            'No problems found.',
            style: TextStyle(color: tones.success, fontWeight: FontWeight.w600),
          ),
        for (final problem in problems)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              problem,
              style: TextStyle(
                color: tones.warning,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        const SizedBox(height: 8),
        _Fact('Wi-Fi', describeWifi(wifi)),
        _Fact('Relay', switch (report) {
          DoctorView(relayConnected: true) =>
            '${report.relayRegion ?? 'Connected'}'
                '${rtt == null ? '' : ', ${rtt.toStringAsFixed(0)} ms'}',
          DoctorView(internetEnabled: false) => 'Off',
          _ => 'Not reachable',
        }),
        _Fact('Router', switch (report.nat) {
          NatKind.unknown => 'Unknown',
          NatKind.open => 'Open, no address translation',
          NatKind.consistent => 'Direct connections likely',
          NatKind.perPeer => 'Strict, a relay may be needed',
          NatKind.udpBlocked => 'Blocks UDP, relay only',
        }),
        _Fact('Public IPv4', report.publicIpv4 ?? 'Unknown'),
        _Fact('Public IPv6', report.publicIpv6 ?? 'Unknown'),
        _Fact('Free space', switch (report.freeBytes) {
          final bytes? => formatBytes(bytes),
          null => 'Unknown',
        }),
        _Fact('Sparse files', switch (report.sparseFiles) {
          true => 'Supported',
          false => 'Not supported',
          null => 'Could not be tested',
        }),
        for (final adapter in report.adapters)
          _Fact(adapter.name, '${adapter.address}, ${_adapter(adapter)}'),
        _Fact('Device id', report.deviceId),
      ],
    );
  }

  static String _adapter(AdapterView adapter) => switch (adapter.class_) {
    AdapterClass.physical => 'used',
    AdapterClass.loopback => 'this device only',
    AdapterClass.linkLocal => 'no network',
    AdapterClass.virtual => 'virtual, skipped',
    AdapterClass.vpn => 'VPN, skipped',
    AdapterClass.cellular => 'mobile data, skipped',
  };
}

class _Fact extends StatelessWidget {
  const _Fact(this.name, this.value);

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
