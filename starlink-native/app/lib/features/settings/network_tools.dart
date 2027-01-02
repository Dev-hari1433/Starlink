import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import '../transfer/wifi_watch.dart';

/// Measures the connection alone, without reading or writing a file.
class SpeedTest extends StatelessWidget {
  const SpeedTest({super.key});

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
    Widget button(VoidCallback? onPressed) => FilledButton.icon(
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

class NetworkDoctor extends StatelessWidget {
  const NetworkDoctor({super.key});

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
        Fact('Wi-Fi', describeWifi(wifi)),
        Fact('Relay', switch (report) {
          DoctorView(relayConnected: true) =>
            '${report.relayRegion ?? 'Connected'}'
                '${rtt == null ? '' : ', ${rtt.toStringAsFixed(0)} ms'}',
          DoctorView(internetEnabled: false) => 'Off',
          _ => 'Not reachable',
        }),
        Fact('Router', switch (report.nat) {
          NatKind.unknown => 'Unknown',
          NatKind.open => 'Open, no address translation',
          NatKind.consistent => 'Direct connections likely',
          NatKind.perPeer => 'Strict, a relay may be needed',
          NatKind.udpBlocked => 'Blocks UDP, relay only',
        }),
        Fact('Public IPv4', report.publicIpv4 ?? 'Unknown'),
        Fact('Public IPv6', report.publicIpv6 ?? 'Unknown'),
        Fact('Free space', switch (report.freeBytes) {
          final bytes? => formatBytes(bytes),
          null => 'Unknown',
        }),
        Fact('Sparse files', switch (report.sparseFiles) {
          true => 'Supported',
          false => 'Not supported',
          null => 'Could not be tested',
        }),
        for (final adapter in report.adapters)
          Fact(adapter.name, '${adapter.address}, ${_adapter(adapter)}'),
        Fact('Device id', report.deviceId),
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
