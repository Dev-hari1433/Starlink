import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/theme.dart';

class SettingsPanel extends StatefulWidget {
  const SettingsPanel({super.key});

  @override
  State<SettingsPanel> createState() => _SettingsPanelState();
}

class _SettingsPanelState extends State<SettingsPanel> {
  TextEditingController? _name;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _name ??= TextEditingController(
      text: AppScope.of(context).settings.deviceName,
    );
  }

  @override
  void dispose() {
    _name?.dispose();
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
