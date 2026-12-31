import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';

/// The last 30 seconds of a transfer's speed.
class SpeedGraph extends StatelessWidget {
  const SpeedGraph({super.key, required this.samples, required this.live});

  final List<int> samples;

  /// Drawn in the accent color while data moves.
  final bool live;

  @override
  Widget build(BuildContext context) {
    final color = live
        ? Theme.of(context).colorScheme.primary
        : Tones.of(context).muted;
    return Semantics(
      label: 'Speed over the last 30 seconds',
      child: SizedBox(
        height: 56,
        width: double.infinity,
        child: CustomPaint(
          painter: _GraphPainter(
            // The list grows in place, so the painter keeps its own copy.
            List.of(samples),
            color,
            Tones.of(context).line,
          ),
        ),
      ),
    );
  }
}

class _GraphPainter extends CustomPainter {
  _GraphPainter(this.samples, this.color, this.line);

  final List<int> samples;
  final Color color;
  final Color line;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawLine(
      Offset(0, size.height - 0.5),
      Offset(size.width, size.height - 0.5),
      Paint()..color = line,
    );
    if (samples.length < 2) return;
    final peak = samples.reduce((a, b) => a > b ? a : b);
    if (peak == 0) return;
    final step = size.width / (speedSamples - 1);
    final start = size.width - step * (samples.length - 1);
    final path = Path();
    for (final (index, sample) in samples.indexed) {
      final x = start + step * index;
      final y = size.height - 2 - (size.height - 6) * sample / peak;
      index == 0 ? path.moveTo(x, y) : path.lineTo(x, y);
    }
    final area = Path.from(path)
      ..lineTo(size.width, size.height)
      ..lineTo(start, size.height)
      ..close();
    canvas
      ..drawPath(area, Paint()..color = color.withValues(alpha: 0.14))
      ..drawPath(
        path,
        Paint()
          ..color = color
          ..style = PaintingStyle.stroke
          ..strokeJoin = StrokeJoin.round
          ..strokeWidth = 2,
      );
  }

  @override
  bool shouldRepaint(_GraphPainter old) => true;
}
