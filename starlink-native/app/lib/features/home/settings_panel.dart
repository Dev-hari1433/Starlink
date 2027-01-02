import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';

enum _Relay { standard, custom }

class SettingsPanel extends StatefulWidget {
  const SettingsPanel({super.key});

  @override
  State<SettingsPanel> createState() => _SettingsPanelState();
}

class _SettingsPanelState extends State<SettingsPanel> {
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
    return Panel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Settings', style: text.titleMedium),
          const SizedBox(height: 16),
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
          Text('Save received files in', style: text.titleSmall),
          const SizedBox(height: 4),
          Text(settings.downloadDir, style: text.bodySmall),
          if (model.platform.isDesktop) ...[
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton(
                onPressed: model.chooseSaveFolder,
                child: const Text('Change folder'),
              ),
            ),
          ],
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
              DropdownMenuItem(value: ThemeMode.light, child: Text('Light')),
              DropdownMenuItem(value: ThemeMode.dark, child: Text('Dark')),
            ],
            onChanged: (value) {
              if (value != null) unawaited(model.setThemeMode(value));
            },
          ),
          const SizedBox(height: 16),
          DropdownButtonFormField<_Relay>(
            key: const Key('relay-choice'),
            initialValue: _ownRelay ? _Relay.custom : _Relay.standard,
            isExpanded: true,
            decoration: const InputDecoration(
              labelText: 'Relay',
              helperText: 'Helps when two networks allow no direct path.',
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
                child: Text('Custom regional relay'),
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
                labelText: 'Relay address',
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
          if (model.platform.hasMobileData) ...[
            const SizedBox(height: 16),
            Text('Performance', style: text.titleSmall),
            SwitchListTile(
              key: const Key('bond-mobile-data'),
              contentPadding: EdgeInsets.zero,
              value: settings.bondMobileData,
              onChanged: model.setBondMobileData,
              title: const Text('Bond Wi-Fi + Mobile Data'),
              subtitle: const Text(
                'Uses both at once to send across the internet. Counts '
                'towards your data plan. Not used between devices on the '
                'same Wi-Fi.',
              ),
            ),
          ],
          if (model.platform.hasExplorerMenu) ...[
            const SizedBox(height: 8),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              value: settings.explorerMenu,
              onChanged: model.setExplorerMenu,
              title: const Text('Add "Send with Starlink" to Explorer'),
              subtitle: const Text('Right-click a file or folder to send it.'),
            ),
          ],
          const SizedBox(height: 16),
          Text('Trusted devices', style: text.titleSmall),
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
        ],
      ),
    );
  }
}
