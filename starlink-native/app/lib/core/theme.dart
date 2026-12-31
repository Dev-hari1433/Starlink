import 'package:material_ui/material_ui.dart';

/// Colors with a meaning that Material has no name for.
@immutable
class Tones extends ThemeExtension<Tones> {
  const Tones({
    required this.success,
    required this.warning,
    required this.muted,
    required this.line,
  });

  final Color success;
  final Color warning;

  /// Secondary text.
  final Color muted;
  final Color line;

  static const light = Tones(
    success: Color(0xFF047857),
    warning: Color(0xFF8A5300),
    muted: Color(0xFF5A5A60),
    line: Color(0xFFDEDEE3),
  );
  static const dark = Tones(
    success: Color(0xFF34D399),
    warning: Color(0xFFF5B84A),
    muted: Color(0xFFA6AAB5),
    line: Color(0xFF2B2F39),
  );

  static Tones of(BuildContext context) =>
      Theme.of(context).extension<Tones>()!;

  @override
  Tones copyWith({Color? success, Color? warning, Color? muted, Color? line}) =>
      Tones(
        success: success ?? this.success,
        warning: warning ?? this.warning,
        muted: muted ?? this.muted,
        line: line ?? this.line,
      );

  @override
  Tones lerp(Tones? other, double t) => other == null
      ? this
      : Tones(
          success: Color.lerp(success, other.success, t)!,
          warning: Color.lerp(warning, other.warning, t)!,
          muted: Color.lerp(muted, other.muted, t)!,
          line: Color.lerp(line, other.line, t)!,
        );
}

const _lightScheme = ColorScheme(
  brightness: Brightness.light,
  primary: Color(0xFF0B2BD6),
  onPrimary: Color(0xFFFFFFFF),
  primaryContainer: Color(0xFFE6EAFF),
  onPrimaryContainer: Color(0xFF081C8F),
  secondary: Color(0xFF17181C),
  onSecondary: Color(0xFFFFFFFF),
  error: Color(0xFFB42318),
  onError: Color(0xFFFFFFFF),
  surface: Color(0xFFF5F5F7),
  onSurface: Color(0xFF0E0F12),
  surfaceContainerLowest: Color(0xFFFFFFFF),
  surfaceContainerLow: Color(0xFFFFFFFF),
  surfaceContainer: Color(0xFFFFFFFF),
  surfaceContainerHigh: Color(0xFFFFFFFF),
  surfaceContainerHighest: Color(0xFFECECF0),
  onSurfaceVariant: Color(0xFF5A5A60),
  outline: Color(0xFF8A8A92),
  outlineVariant: Color(0xFFDEDEE3),
  inverseSurface: Color(0xFF17181C),
  onInverseSurface: Color(0xFFFFFFFF),
);

const _darkScheme = ColorScheme(
  brightness: Brightness.dark,
  primary: Color(0xFF9DADFF),
  onPrimary: Color(0xFF07103F),
  primaryContainer: Color(0xFF1C2660),
  onPrimaryContainer: Color(0xFFDDE3FF),
  secondary: Color(0xFFF1F2F5),
  onSecondary: Color(0xFF14161B),
  error: Color(0xFFFF9184),
  onError: Color(0xFF3B0803),
  surface: Color(0xFF0C0D11),
  onSurface: Color(0xFFF1F2F5),
  surfaceContainerLowest: Color(0xFF15171D),
  surfaceContainerLow: Color(0xFF15171D),
  surfaceContainer: Color(0xFF15171D),
  surfaceContainerHigh: Color(0xFF1B1E26),
  surfaceContainerHighest: Color(0xFF252933),
  onSurfaceVariant: Color(0xFFA6AAB5),
  outline: Color(0xFF7B808D),
  outlineVariant: Color(0xFF2B2F39),
  inverseSurface: Color(0xFFF1F2F5),
  onInverseSurface: Color(0xFF14161B),
);

ThemeData starlinkTheme(Brightness brightness) {
  final dark = brightness == Brightness.dark;
  final scheme = dark ? _darkScheme : _lightScheme;
  final tones = dark ? Tones.dark : Tones.light;
  final base = ThemeData(colorScheme: scheme, useMaterial3: true);
  final text = base.textTheme;
  final shape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(10));
  const label = TextStyle(fontSize: 14, fontWeight: FontWeight.w600);
  return base.copyWith(
    extensions: [tones],
    scaffoldBackgroundColor: scheme.surface,
    dividerTheme: DividerThemeData(color: tones.line, space: 1, thickness: 1),
    textTheme: text.copyWith(
      headlineSmall: text.headlineSmall?.copyWith(
        fontSize: 26,
        height: 1.15,
        fontWeight: FontWeight.w700,
        letterSpacing: -0.6,
      ),
      titleMedium: text.titleMedium?.copyWith(
        fontSize: 16,
        fontWeight: FontWeight.w600,
        letterSpacing: -0.1,
      ),
      titleSmall: text.titleSmall?.copyWith(
        fontSize: 14,
        fontWeight: FontWeight.w600,
      ),
      bodyMedium: text.bodyMedium?.copyWith(fontSize: 14, height: 1.4),
      bodySmall: text.bodySmall?.copyWith(
        fontSize: 13,
        height: 1.35,
        color: tones.muted,
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size(48, 44),
        shape: shape,
        textStyle: label,
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(48, 44),
        shape: shape,
        side: BorderSide(color: tones.line),
        foregroundColor: scheme.onSurface,
        textStyle: label,
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        minimumSize: const Size(48, 44),
        shape: shape,
        textStyle: label,
      ),
    ),
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: scheme.surfaceContainerHighest,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(10),
        borderSide: BorderSide.none,
      ),
    ),
    navigationBarTheme: NavigationBarThemeData(
      height: 68,
      backgroundColor: scheme.surfaceContainer,
      indicatorColor: scheme.primaryContainer,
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

/// A bordered surface, the only kind of card in the app.
class Panel extends StatelessWidget {
  const Panel({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(16),
  });

  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) => Material(
    color: Theme.of(context).colorScheme.surfaceContainer,
    shape: RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(16),
      side: BorderSide(color: Tones.of(context).line),
    ),
    clipBehavior: Clip.antiAlias,
    child: Padding(padding: padding, child: child),
  );
}
