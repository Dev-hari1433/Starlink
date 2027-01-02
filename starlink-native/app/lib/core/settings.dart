import 'package:material_ui/material_ui.dart' show ThemeMode;
import 'package:shared_preferences/shared_preferences.dart';

import '../src/rust/api/types.dart';

/// Choices that survive a restart.
class AppSettings {
  AppSettings(
    this._store, {
    required this.defaultName,
    required this.defaultDir,
  });

  final SharedPreferencesWithCache _store;
  final String defaultName;
  final String defaultDir;

  static Future<AppSettings> load({
    required String defaultName,
    required String defaultDir,
    SharedPreferencesOptions storage = const SharedPreferencesOptions(),
  }) async => AppSettings(
    await SharedPreferencesWithCache.create(
      sharedPreferencesOptions: storage,
      cacheOptions: const SharedPreferencesWithCacheOptions(),
    ),
    defaultName: defaultName,
    defaultDir: defaultDir,
  );

  String get deviceName => _store.getString('deviceName') ?? defaultName;
  String get downloadDir => _store.getString('downloadDir') ?? defaultDir;
  bool get explorerMenu => _store.getBool('explorerMenu') ?? false;

  /// Costs mobile data, so nobody gets it without asking.
  bool get bondMobileData => _store.getBool('bondMobileData') ?? false;

  /// Address of the person's own relay. Without one, the default is used.
  String? get relayUrl => _store.getString('relayUrl');

  /// Lets Wi-Fi and a cable carry a transfer together.
  bool get bondCable => _store.getBool('bondCable') ?? true;

  /// Automatic unless somebody chose otherwise under "Advanced". What older
  /// versions kept under `mode` came from a switch on the main screen that was
  /// easy to forget, so it no longer counts.
  Mode get mode => _named(Mode.values, 'modeOverride') ?? Mode.auto;
  ThemeMode get themeMode =>
      _named(ThemeMode.values, 'themeMode') ?? ThemeMode.system;

  Future<void> setDeviceName(String value) =>
      _store.setString('deviceName', value);
  Future<void> setDownloadDir(String value) =>
      _store.setString('downloadDir', value);
  Future<void> setExplorerMenu(bool value) =>
      _store.setBool('explorerMenu', value);
  Future<void> setBondMobileData(bool value) =>
      _store.setBool('bondMobileData', value);
  Future<void> setRelayUrl(String? value) => value == null
      ? _store.remove('relayUrl')
      : _store.setString('relayUrl', value);
  Future<void> setBondCable(bool value) => _store.setBool('bondCable', value);
  Future<void> setMode(Mode value) =>
      _store.setString('modeOverride', value.name);
  Future<void> setThemeMode(ThemeMode value) =>
      _store.setString('themeMode', value.name);

  T? _named<T extends Enum>(List<T> values, String key) =>
      values.asNameMap()[_store.getString(key)];
}
