import '../src/rust/api/types.dart';
import 'format.dart';

/// Whether a radio is on the fast band. `null` when nobody knows.
bool? isFastBand(int? frequencyMhz) =>
    frequencyMhz == null || frequencyMhz == 0 ? null : frequencyMhz >= 4900;

/// The way a transfer takes, in words people know.
extension RouteView on TransferView {
  bool get isBonded =>
      networks.length > 1 &&
      phase != Phase.completed &&
      phase != Phase.cancelled &&
      phase != Phase.failed;

  /// For example `Direct 5 GHz` or `Bonded: Wi-Fi + USB (540 Mbps)`. `null`
  /// before there is a connection.
  String? routeLabel({bool boosting = false, int? frequencyMhz}) {
    if (route == null) return null;
    final names = [for (final network in networks) network.name]..sort(_order);
    if (names.length > 1) {
      final all = names.map((name) => name == 'USB Direct' ? 'USB' : name);
      if (!isBonded) return {...all}.join(' + ');
      final sum = networks.fold(0, (sum, each) => sum + each.bytesPerSec);
      final speed = sum > 0 ? ' (${formatBits(sum)})' : '';
      return 'Bonded: ${all.join(' + ')}$speed';
    }
    final name = names.firstOrNull;
    if (route == RouteKind.quicRelay) return '${_relayName()} Relay';
    return switch (name) {
      'Wi-Fi' when directWifi || boosting => switch (isFastBand(frequencyMhz)) {
        true => 'Direct 5 GHz',
        false => 'Direct 2.4 GHz',
        null => 'Direct Wi-Fi',
      },
      'Wi-Fi' => 'Same Wi-Fi',
      'USB' || 'USB Direct' => 'USB cable',
      'Internet' => 'Direct Internet P2P',
      'Network' || null =>
        route == RouteKind.lanTcp ? 'Local network' : 'Direct Internet P2P',
      _ => name,
    };
  }

  /// `QUIC Relay (India)` → `India`.
  String _relayName() =>
      RegExp(r'\((.+)\)').firstMatch(path)?.group(1) ?? 'Internet';

  /// Wi-Fi first, as it is always there.
  static int _order(String a, String b) => _rank(a) - _rank(b);
  static int _rank(String name) => name == 'Wi-Fi' ? 0 : 1;
}
