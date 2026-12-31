import 'package:material_ui/material_ui.dart';

import 'core/app_model.dart';
import 'core/theme.dart';
import 'features/home/home_shell.dart';

class StarlinkApp extends StatelessWidget {
  const StarlinkApp({super.key, required this.model});

  final AppModel model;

  @override
  Widget build(BuildContext context) => AppScope(
    model: model,
    child: Builder(
      builder: (context) => MaterialApp(
        title: 'Starlink',
        debugShowCheckedModeBanner: false,
        theme: starlinkTheme(Brightness.light),
        darkTheme: starlinkTheme(Brightness.dark),
        themeMode: AppScope.of(context).settings.themeMode,
        home: const HomeShell(),
      ),
    ),
  );
}
