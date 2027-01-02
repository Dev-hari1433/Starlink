import 'package:material_ui/material_ui.dart';

/// Colors with a meaning that Material has no name for.
@immutable
class Tones extends ThemeExtension<Tones> {
  const Tones({
    required this.success,
    required this.warning,
    required this.muted,
    required this.line,
    required this.code,
  });

  final Color success;
  final Color warning;

  /// Secondary text.
  final Color muted;
  final Color line;

  /// Behind a code of this device. Always dark, with white text.
  final Color code;

  static const light = Tones(
    success: Color(0xFF047857),
    warning: Color(0xFF8A5300),
    muted: Color(0xFF636368),
    line: Color(0xFFE3E3E7),
    code: Color(0xFF000000),
  );
  static const dark = Tones(
    success: Color(0xFF34D399),
    warning: Color(0xFFF5B84A),
    muted: Color(0xFFAEAEB4),
    line: Color(0xFF2C2C2E),
    code: Color(0xFF2C2C2E),
  );

  static Tones of(BuildContext context) =>
      Theme.of(context).extension<Tones>()!;

  @override
  Tones copyWith({
    Color? success,
    Color? warning,
    Color? muted,
    Color? line,
    Color? code,
  }) => Tones(
    success: success ?? this.success,
    warning: warning ?? this.warning,
    muted: muted ?? this.muted,
    line: line ?? this.line,
    code: code ?? this.code,
  );

  @override
  Tones lerp(Tones? other, double t) => other == null
      ? this
      : Tones(
          success: Color.lerp(success, other.success, t)!,
          warning: Color.lerp(warning, other.warning, t)!,
          muted: Color.lerp(muted, other.muted, t)!,
          line: Color.lerp(line, other.line, t)!,
          code: Color.lerp(code, other.code, t)!,
        );
}

const _lightScheme = ColorScheme(
  brightness: Brightness.light,
  primary: Color(0xFF0B2BD6),
  onPrimary: Color(0xFFFFFFFF),
  primaryContainer: Color(0xFFEEF1FF),
  onPrimaryContainer: Color(0xFF0822B0),
  secondary: Color(0xFF000000),
  onSecondary: Color(0xFFFFFFFF),
  error: Color(0xFFB42318),
  onError: Color(0xFFFFFFFF),
  surface: Color(0xFFF5F5F7),
  onSurface: Color(0xFF000000),
  surfaceContainerLowest: Color(0xFFFFFFFF),
  surfaceContainerLow: Color(0xFFFFFFFF),
  surfaceContainer: Color(0xFFFFFFFF),
  surfaceContainerHigh: Color(0xFFFFFFFF),
  surfaceContainerHighest: Color(0xFFF2F2F4),
  onSurfaceVariant: Color(0xFF48484A),
  outline: Color(0xFF8A8A92),
  outlineVariant: Color(0xFFE3E3E7),
  inverseSurface: Color(0xFF1C1C1E),
  onInverseSurface: Color(0xFFFFFFFF),
);

const _darkScheme = ColorScheme(
  brightness: Brightness.dark,
  primary: Color(0xFF9DADFF),
  onPrimary: Color(0xFF07103F),
  primaryContainer: Color(0xFF1C2660),
  onPrimaryContainer: Color(0xFFDDE3FF),
  secondary: Color(0xFFFFFFFF),
  onSecondary: Color(0xFF000000),
  error: Color(0xFFFF9184),
  onError: Color(0xFF3B0803),
  surface: Color(0xFF000000),
  onSurface: Color(0xFFFFFFFF),
  surfaceContainerLowest: Color(0xFF1C1C1E),
  surfaceContainerLow: Color(0xFF1C1C1E),
  surfaceContainer: Color(0xFF1C1C1E),
  surfaceContainerHigh: Color(0xFF2C2C2E),
  surfaceContainerHighest: Color(0xFF2C2C2E),
  onSurfaceVariant: Color(0xFFC7C7CC),
  outline: Color(0xFF7C7C80),
  outlineVariant: Color(0xFF3A3A3C),
  inverseSurface: Color(0xFFF5F5F7),
  onInverseSurface: Color(0xFF000000),
);

/// For codes, where every character counts.
const monoFont = 'GeistMono';

/// The look of the Starlink website: Mona Sans, black and white with one cobalt
/// accent, round buttons, and large soft cards.
ThemeData starlinkTheme(Brightness brightness) {
  final dark = brightness == Brightness.dark;
  final scheme = dark ? _darkScheme : _lightScheme;
  final tones = dark ? Tones.dark : Tones.light;
  final base = ThemeData(
    colorScheme: scheme,
    useMaterial3: true,
    fontFamily: 'MonaSans',
  );
  final text = base.textTheme;
  const shape = StadiumBorder();
  const padding = EdgeInsets.symmetric(horizontal: 18, vertical: 10);
  final label = text.labelLarge?.copyWith(
    fontSize: 14,
    fontWeight: FontWeight.w600,
    letterSpacing: 0,
  );
  return base.copyWith(
    extensions: [tones],
    scaffoldBackgroundColor: scheme.surface,
    dividerTheme: DividerThemeData(color: tones.line, space: 1, thickness: 1),
    textTheme: text.copyWith(
      headlineMedium: text.headlineMedium?.copyWith(
        fontSize: 32,
        height: 1.1,
        fontWeight: FontWeight.w500,
        letterSpacing: -1.1,
      ),
      headlineSmall: text.headlineSmall?.copyWith(
        fontSize: 26,
        height: 1.15,
        fontWeight: FontWeight.w500,
        letterSpacing: -0.8,
      ),
      titleMedium: text.titleMedium?.copyWith(
        fontSize: 17,
        fontWeight: FontWeight.w600,
        letterSpacing: -0.2,
      ),
      titleSmall: text.titleSmall?.copyWith(
        fontSize: 14,
        fontWeight: FontWeight.w600,
        letterSpacing: 0,
      ),
      bodyLarge: text.bodyLarge?.copyWith(fontSize: 15, letterSpacing: 0),
      bodyMedium: text.bodyMedium?.copyWith(
        fontSize: 14,
        height: 1.4,
        letterSpacing: 0,
      ),
      bodySmall: text.bodySmall?.copyWith(
        fontSize: 13,
        height: 1.4,
        letterSpacing: 0,
        color: tones.muted,
      ),
      labelLarge: label,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size(48, 46),
        padding: padding,
        shape: shape,
        backgroundColor: scheme.secondary,
        foregroundColor: scheme.onSecondary,
        textStyle: label,
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(48, 46),
        padding: padding,
        shape: shape,
        side: BorderSide(color: scheme.outlineVariant),
        backgroundColor: scheme.surfaceContainer,
        foregroundColor: scheme.onSurface,
        textStyle: label,
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        minimumSize: const Size(48, 46),
        shape: shape,
        foregroundColor: scheme.primary,
        textStyle: label,
      ),
    ),
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: scheme.surfaceContainerHighest,
      contentPadding: const EdgeInsets.symmetric(horizontal: 18, vertical: 16),
      // Keeps the label inside the field.
      border: UnderlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: BorderSide.none,
      ),
    ),
    navigationBarTheme: NavigationBarThemeData(
      height: 68,
      backgroundColor: scheme.surfaceContainer,
      indicatorColor: scheme.primaryContainer,
      labelTextStyle: WidgetStateProperty.resolveWith(
        (states) => label?.copyWith(
          fontSize: 12,
          color: states.contains(WidgetState.selected)
              ? scheme.onSurface
              : scheme.onSurfaceVariant,
        ),
      ),
      iconTheme: WidgetStateProperty.resolveWith(
        (states) => IconThemeData(
          color: states.contains(WidgetState.selected)
              ? scheme.onPrimaryContainer
              : scheme.onSurfaceVariant,
        ),
      ),
    ),
    snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating),
  );
}

/// A white card, the only kind of surface in the app.
class Panel extends StatelessWidget {
  const Panel({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(20),
  });

  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      borderRadius: BorderRadius.circular(24),
      boxShadow: [
        if (Theme.of(context).brightness == Brightness.light)
          const BoxShadow(
            color: Color(0x0A000000),
            blurRadius: 24,
            offset: Offset(0, 8),
          ),
      ],
    ),
    child: Material(
      color: Theme.of(context).colorScheme.surfaceContainer,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(24),
        side: BorderSide(color: Tones.of(context).line),
      ),
      clipBehavior: Clip.antiAlias,
      child: Padding(padding: padding, child: child),
    ),
  );
}

/// A short fact with a colored dot, such as the way a transfer takes.
class Pill extends StatelessWidget {
  const Pill(this.text, {super.key, this.color});

  final String text;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final color = this.color ?? Theme.of(context).colorScheme.primary;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Dot(color),
            const SizedBox(width: 8),
            Flexible(
              child: Text(
                text,
                style: TextStyle(
                  fontSize: 13,
                  height: 1.3,
                  fontWeight: FontWeight.w600,
                  color: color,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class Dot extends StatelessWidget {
  const Dot(this.color, {super.key});

  final Color color;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    child: const SizedBox.square(dimension: 8),
  );
}
