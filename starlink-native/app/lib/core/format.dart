/// `1536000` → `1.5 MB`.
String formatBytes(int value) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var scaled = value.toDouble();
  var unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit++;
  }
  return unit == 0
      ? '$value B'
      : '${scaled.toStringAsFixed(scaled < 10 ? 1 : 0)} ${units[unit]}';
}

/// `154000000` → `1.23 Gbps`.
String formatBits(int bytesPerSec) {
  final bits = bytesPerSec * 8;
  if (bits >= 1e9) return '${(bits / 1e9).toStringAsFixed(2)} Gbps';
  if (bits >= 1e6) return '${(bits / 1e6).toStringAsFixed(0)} Mbps';
  return '${(bits / 1e3).toStringAsFixed(0)} Kbps';
}

String formatRate(int bytesPerSec) => '${formatBytes(bytesPerSec)}/s';

String formatDuration(int milliseconds) {
  final seconds = (milliseconds / 1000).ceil();
  String two(int value) => value.toString().padLeft(2, '0');
  if (seconds >= 3600) {
    return '${seconds ~/ 3600} h ${two(seconds % 3600 ~/ 60)} min';
  }
  if (seconds >= 60) return '${seconds ~/ 60}:${two(seconds % 60)} min';
  return '$seconds s';
}

String formatFiles(int count) => count == 1 ? '1 file' : '$count files';

/// The last part of a path on any system.
String fileName(String path) {
  final trimmed = path.replaceAll(RegExp(r'[/\\]+$'), '');
  return trimmed.split(RegExp(r'[/\\]')).last;
}

/// `K7M2QX` → `K7M 2QX`.
String formatCode(String code) =>
    code.length == 6 ? '${code.substring(0, 3)} ${code.substring(3)}' : code;
