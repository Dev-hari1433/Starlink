import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';

/// How the current connection works. Closed until someone asks.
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
        _Measurements(),
        SizedBox(height: 16),
        _SpeedTest(),
        SizedBox(height: 12),
        _Doctor(),
      ],
    ),
  );
}

class _Measurements extends StatelessWidget {
  const _Measurements();

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final transfer = model.focused;
    final memory = model.engine.memory();
    String mib(int bytes) => (bytes / (1024 * 1024)).toStringAsFixed(0);
    final rtt = transfer?.rttMs;
    final measured = transfer != null && transfer.path.isNotEmpty;
    final hint = transfer?.bottleneckHint ?? '';
    String mbps(double? value) => value == null || value <= 0
        ? '–'
        : formatBits((value * 1e6 / 8).round());
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (hint.isNotEmpty && !transfer!.isEnded)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              hint,
              key: const Key('bottleneck'),
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
          ),
        _Fact('Route', measured ? transfer.path : 'No connection yet'),
        _Fact(
          'Speed',
          measured
              ? '${formatBits(transfer.bytesPerSec)} '
                    '(${formatRate(transfer.bytesPerSec)})'
              : '–',
        ),
        _Fact(
          'Average speed',
          measured ? formatBits(transfer.averageBytesPerSec) : '–',
        ),
        _Fact("Sender's disk, reading", mbps(transfer?.diskReadMbps)),
        _Fact('Network', mbps(transfer?.wireMbps)),
        _Fact("Receiver's disk, writing", switch (transfer?.fsyncMs ?? 0) {
          0 => mbps(transfer?.diskWriteMbps),
          final ms => '${mbps(transfer?.diskWriteMbps)}, flushing $ms ms',
        }),
        _Fact(
          'Waiting for buffers',
          measured ? '${transfer.poolWaitPct}%' : '–',
        ),
        _Fact(
          'Losses',
          measured
              ? '${transfer.congestionEvents} slowdowns, '
                    '${transfer.retransmittedBlocks} blocks repeated'
              : '–',
        ),
        _Fact(
          'Round trip',
          rtt == null ? '–' : '${rtt.toStringAsFixed(rtt < 10 ? 2 : 0)} ms',
        ),
        _Fact(
          'Final check',
          transfer?.phase == Phase.completed
              ? '${transfer!.verifyMs.toStringAsFixed(2)} ms'
              : '–',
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
    Widget button(VoidCallback? onPressed) => OutlinedButton.icon(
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
          _DoctorResult(report: report),
        ],
      ],
    );
  }
}

class _DoctorResult extends StatelessWidget {
  const _DoctorResult({required this.report});

  final DoctorView report;

  @override
  Widget build(BuildContext context) {
    final tones = Tones.of(context);
    final rtt = report.relayRttMs;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (report.problems.isEmpty)
          Text(
            'No problems found.',
            style: TextStyle(color: tones.success, fontWeight: FontWeight.w600),
          ),
        for (final problem in report.problems)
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
