import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../src/rust/api/types.dart';

String modeLabel(Mode mode) => switch (mode) {
  Mode.auto => 'Auto (Fastest)',
  Mode.lan => 'Same Wi-Fi (LAN TCP)',
  Mode.anywhere => 'Anywhere (QUIC P2P)',
};

/// Chooses the transport for new transfers.
class ModeSwitcher extends StatelessWidget {
  const ModeSwitcher({super.key, required this.wide});

  final bool wide;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final mode = model.settings.mode;
    if (wide) {
      return SegmentedButton<Mode>(
        showSelectedIcon: false,
        segments: [
          for (final value in Mode.values)
            ButtonSegment(value: value, label: Text(modeLabel(value))),
        ],
        selected: {mode},
        onSelectionChanged: (selection) => model.setMode(selection.first),
      );
    }
    return DropdownButtonFormField<Mode>(
      initialValue: mode,
      isExpanded: true,
      decoration: const InputDecoration(labelText: 'Connection'),
      items: [
        for (final value in Mode.values)
          DropdownMenuItem(value: value, child: Text(modeLabel(value))),
      ],
      onChanged: (value) {
        if (value != null) unawaited(model.setMode(value));
      },
    );
  }
}
