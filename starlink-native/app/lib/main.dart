import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences_platform_interface/types.dart';

import 'app.dart';
import 'core/app_model.dart';
import 'core/desktop_platform.dart';
import 'core/explorer_menu.dart';
import 'core/mobile_platform.dart';
import 'core/settings.dart';
import 'core/shared_platform.dart';
import 'core/single_instance.dart';
import 'core/theme.dart';
import 'core/windows_state.dart';
import 'src/rust/api/engine.dart';
import 'src/rust/api/types.dart';
import 'src/rust/frb_generated.dart';

Future<void> main(List<String> arguments) async {
  WidgetsFlutterBinding.ensureInitialized();
  try {
    final model = await _start(arguments);
    if (model != null) runApp(StarlinkApp(model: model));
  } on Object catch (error) {
    runApp(_StartFailed(message: readableError(error)));
  }
}

Future<AppModel?> _start(List<String> arguments) async {
  final roaming = await getApplicationSupportDirectory();
  final windows = Platform.isWindows
      ? WindowsState.locate(Platform.environment)
      : null;
  final support = windows?.dir ?? roaming;
  final stateDir = windows?.engine ?? Directory('${support.path}/engine');
  final isDesktop = Platform.isWindows || Platform.isMacOS || Platform.isLinux;

  final SharedPlatform platform;
  final String name;
  final String downloads;
  SingleInstance? instance;
  DesktopPlatform? desktop;
  if (isDesktop) {
    final paths = [
      for (final argument in arguments)
        if (FileSystemEntity.typeSync(argument) !=
            FileSystemEntityType.notFound)
          File(argument).absolute.path,
    ];
    instance = await SingleInstance.claim(support, paths);
    if (instance == null) exit(0);
    await windows?.adopt(roaming);
    platform = desktop = DesktopPlatform();
    name = Platform.localHostname;
    final folder = await getDownloadsDirectory();
    // Linux without desktop folders has no answer.
    final home = Platform.environment['HOME'];
    final base =
        folder?.path ?? (home == null ? support.path : '$home/Downloads');
    downloads = '$base${Platform.pathSeparator}Starlink';
    arguments = paths;
  } else {
    final mobile = MobilePlatform();
    final info = await mobile.deviceInfo();
    platform = mobile;
    name = info.name;
    downloads = info.downloadDir;
  }

  LicenseRegistry.addLicense(_fontLicenses);
  await RustLib.init();
  final settings = await AppSettings.load(
    defaultName: name,
    defaultDir: downloads,
    storage: windows?.preferences ?? const SharedPreferencesOptions(),
  );
  if (platform.hasExplorerMenu) {
    // The installer or its removal may have changed it.
    await settings.setExplorerMenu(await ExplorerMenu.isRegistered());
  }
  final engine = await Engine.start(
    config: EngineConfig(
      deviceName: settings.deviceName,
      stateDir: stateDir.path,
      downloadDir: settings.downloadDir,
      mode: settings.mode,
      internet: true,
      relayUrl: settings.relayUrl,
      discovery: true,
    ),
  );
  final model = AppModel(
    engine: engine,
    platform: platform,
    settings: settings,
    defaultRelay: defaultRelayUrl(),
    checkRelay: (text) => checkRelayUrl(text: text),
  );

  if (desktop != null) {
    desktop.onQuit = engine.shutdown;
    // The native window exists once the first frame is drawn.
    WidgetsBinding.instance.addPostFrameCallback((_) => desktop?.startTray());
    instance?.paths.listen((paths) {
      desktop?.showWindow();
      unawaited(model.addDropped(paths));
    });
    unawaited(model.addDropped(arguments));
  }
  if (platform is MobilePlatform) unawaited(platform.takeShared());
  unawaited(_ignoreErrors(platform.startNotifications()));
  return model;
}

/// Notifications are welcome but not needed.
Future<void> _ignoreErrors(Future<void> work) async {
  try {
    await work;
  } on Object catch (error) {
    debugPrint('notifications are off: $error');
  }
}

class _StartFailed extends StatelessWidget {
  const _StartFailed({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: starlinkTheme(Brightness.light),
    darkTheme: starlinkTheme(Brightness.dark),
    home: Scaffold(
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('Starlink could not start'),
              const SizedBox(height: 8),
              SelectableText(message, textAlign: TextAlign.center),
              const SizedBox(height: 8),
              const Text('Close other copies of Starlink and open it again.'),
            ],
          ),
        ),
      ),
    ),
  );
}

Stream<LicenseEntry> _fontLicenses() async* {
  for (final font in ['MonaSans', 'GeistMono']) {
    final text = await rootBundle.loadString('assets/fonts/$font-OFL.txt');
    yield LicenseEntryWithLineBreaks([font], text);
  }
}
