import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';
import '../../src/rust/api/types.dart';
import '../home/home_shell.dart';
import 'clipboard_history.dart';
import 'network_tools.dart';

enum _Relay { standard, custom }

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  TextEditingController? _name;
  TextEditingController? _relay;
  bool _ownRelay = false;
  String? _relayError;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final settings = AppScope.of(context).settings;
    _name ??= TextEditingController(text: settings.deviceName);
    if (_relay == null) {
      _relay = TextEditingController(text: settings.relayUrl);
      _ownRelay = settings.relayUrl != null;
    }
  }

  Future<void> _saveRelay(AppModel model) async {
    // An empty field is a choice that is not finished yet.
    final address = _ownRelay ? _relay!.text.trim() : null;
    if (address == '') return;
    final error = await model.setRelay(address);
    if (mounted) setState(() => _relayError = error);
  }

  @override
  void dispose() {
    _name?.dispose();
    _relay?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final settings = model.settings;
    final text = Theme.of(context).textTheme;
    Widget card(String title, List<Widget> children) => Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(title, style: text.titleMedium),
          ...children,
        ],
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const PageTitle('Settings'),
        SideBySide(
          first: [
            card('Save Folder', [
              const SizedBox(height: 4),
              Text(settings.downloadDir, style: text.bodySmall),
              if (model.platform.canPickSaveFolder) ...[
                const SizedBox(height: 8),
                Align(
                  alignment: Alignment.centerLeft,
                  child: OutlinedButton(
                    onPressed: model.chooseSaveFolder,
                    child: const Text('Change folder'),
                  ),
                ),
              ],
            ]),
            card('Trusted Devices', [
              const SizedBox(height: 4),
              if (model.trusted.isEmpty)
                Text(
                  'Files from trusted devices are accepted without asking.',
                  style: text.bodySmall,
                ),
              for (final device in model.trusted)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        device.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    TextButton(
                      onPressed: () => model.untrust(device),
                      child: const Text('Remove'),
                    ),
                  ],
                ),
            ]),
            const ClipboardHistory(),
            card('This device', [
              const SizedBox(height: 12),
              TextField(
                controller: _name,
                maxLength: 40,
                onSubmitted: model.setDeviceName,
                onTapOutside: (_) {
                  FocusManager.instance.primaryFocus?.unfocus();
                  unawaited(model.setDeviceName(_name!.text));
                },
                decoration: const InputDecoration(
                  labelText: 'Name of this device',
                  counterText: '',
                ),
              ),
              const SizedBox(height: 16),
              DropdownButtonFormField<ThemeMode>(
                initialValue: settings.themeMode,
                isExpanded: true,
                decoration: const InputDecoration(labelText: 'Appearance'),
                items: const [
                  DropdownMenuItem(
                    value: ThemeMode.system,
                    child: Text('Same as system'),
                  ),
                  DropdownMenuItem(
                    value: ThemeMode.light,
                    child: Text('Light'),
                  ),
                  DropdownMenuItem(value: ThemeMode.dark, child: Text('Dark')),
                ],
                onChanged: (value) {
                  if (value != null) unawaited(model.setThemeMode(value));
                },
              ),
              if (model.platform.hasExplorerMenu) ...[
                const SizedBox(height: 8),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  value: settings.explorerMenu,
                  onChanged: model.setExplorerMenu,
                  title: const Text('Add "Send with Starlink" to Explorer'),
                  subtitle: const Text(
                    'Right-click a file or folder to send it.',
                  ),
                ),
              ],
            ]),
          ],
          second: [
            card('Internet', [
              SwitchListTile(
                key: const Key('bond-mobile-data'),
                contentPadding: EdgeInsets.zero,
                value: settings.bondMobileData,
                onChanged: model.setBondMobileData,
                title: const Text('Bond Wi-Fi + Mobile Data (Internet Boost)'),
                subtitle: Text(
                  model.platform.hasMobileData
                      ? 'Uses both at once to send across the internet. Counts '
                            'towards your data plan. Not used between devices '
                            'on the same Wi-Fi.'
                      : 'Uses every internet connection of this computer at '
                            'once to send across the internet, such as Wi-Fi '
                            'and a phone with USB tethering. Can count towards '
                            'the data plan of the phone.',
                ),
              ),
              const SizedBox(height: 12),
              DropdownButtonFormField<_Relay>(
                key: const Key('relay-choice'),
                initialValue: _ownRelay ? _Relay.custom : _Relay.standard,
                isExpanded: true,
                decoration: const InputDecoration(
                  labelText: 'Relay server',
                  helperText: 'Only carries data when two networks allow no direct path.',
                  helperMaxLines: 2,
                ),
                items: [
                  DropdownMenuItem(
                    value: _Relay.standard,
                    child: Text(
                      model.defaultRelay == null
                          ? 'Default, public relays'
                          : 'Default, ${Uri.parse(model.defaultRelay!).host}',
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const DropdownMenuItem(
                    value: _Relay.custom,
                    child: Text('Custom Relay Server URL'),
                  ),
                ],
                onChanged: (value) {
                  setState(() => _ownRelay = value == _Relay.custom);
                  unawaited(_saveRelay(model));
                },
              ),
              if (_ownRelay) ...[
                const SizedBox(height: 12),
                TextField(
                  key: const Key('relay-url'),
                  controller: _relay,
                  autocorrect: false,
                  enableSuggestions: false,
                  keyboardType: TextInputType.url,
                  onSubmitted: (_) => _saveRelay(model),
                  onTapOutside: (_) {
                    FocusManager.instance.primaryFocus?.unfocus();
                    unawaited(_saveRelay(model));
                  },
                  decoration: InputDecoration(
                    labelText: 'Custom Relay Server URL',
                    hintText: 'relay.example.com',
                    errorText: _relayError,
                    errorMaxLines: 2,
                    helperText:
                        'Use the same one on all devices, and codes work from '
                        'anywhere.',
                    helperMaxLines: 3,
                  ),
                ),
              ],
            ]),
            card('Network Doctor + Link Speed Test', const [
              SizedBox(height: 12),
              SpeedTest(),
              SizedBox(height: 12),
              NetworkDoctor(),
            ]),
            Panel(
              padding: EdgeInsets.zero,
              child: ExpansionTile(
                title: Text('Advanced', style: text.titleMedium),
                shape: const Border(),
                tilePadding: const EdgeInsets.symmetric(horizontal: 20),
                childrenPadding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
                children: [
                  DropdownButtonFormField<Mode>(
                    key: const Key('mode'),
                    initialValue: settings.mode,
                    isExpanded: true,
                    decoration: const InputDecoration(
                      labelText: 'Connection',
                      helperText:
                          'Leave it on Smart Auto unless you are testing. '
                          'Anything else switches off other ways to connect.',
                      helperMaxLines: 4,
                    ),
                    items: [
                      for (final mode in Mode.values)
                        DropdownMenuItem(
                          value: mode,
                          child: Text(
                            modeLabel(mode),
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                    onChanged: (value) {
                      if (value != null) unawaited(model.setMode(value));
                    },
                  ),
                ],
              ),
            ),
          ],
        ),
      ],
    );
  }
}

String modeLabel(Mode mode) => switch (mode) {
  Mode.auto => 'Smart Auto',
  Mode.lan => 'Same network only (TCP)',
  Mode.anywhere => 'Internet protocol only (QUIC)',
};
