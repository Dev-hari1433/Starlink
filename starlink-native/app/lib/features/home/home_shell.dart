import 'dart:async';

import 'package:desktop_drop/desktop_drop.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../clipboard/clipboard_panel.dart';
import '../diagnostics/diagnostics_panel.dart';
import '../pairing/connect_panel.dart';
import '../pairing/prompts.dart';
import '../transfer/transfer_list.dart';
import 'boost_card.dart';
import 'mode_switcher.dart';
import 'send_panel.dart';
import 'settings_panel.dart';

/// From this width on, everything fits side by side.
const wideLayout = 900.0;

class HomeShell extends StatefulWidget {
  const HomeShell({super.key});

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  final _scaffold = GlobalKey<ScaffoldMessengerState>();
  StreamSubscription<String>? _messages;
  int _tab = 0;
  bool _dropping = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _messages ??= AppScope.of(context).messages.listen((message) {
      _scaffold.currentState
        ?..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(message)));
    });
  }

  @override
  void dispose() {
    unawaited(_messages?.cancel());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final wide = MediaQuery.sizeOf(context).width >= wideLayout;
    Widget body = wide
        ? _Wide(dropping: _dropping)
        : _Narrow(
            tab: _tab,
            dropping: _dropping,
            onTab: (tab) => setState(() => _tab = tab),
          );
    if (model.platform.isDesktop) {
      body = DropTarget(
        onDragEntered: (_) => setState(() => _dropping = true),
        onDragExited: (_) => setState(() => _dropping = false),
        onDragDone: (details) {
          setState(() {
            _dropping = false;
            _tab = 0;
          });
          unawaited(
            model.addDropped([for (final file in details.files) file.path]),
          );
        },
        child: body,
      );
    }
    return PromptLayer(
      child: ScaffoldMessenger(key: _scaffold, child: body),
    );
  }
}

class _Wide extends StatelessWidget {
  const _Wide({required this.dropping});

  final bool dropping;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final width = MediaQuery.sizeOf(context).width;
    // Larger text needs more width for the three modes side by side.
    final roomy = width >= MediaQuery.textScalerOf(context).scale(1000);
    return Scaffold(
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 16, 16, 16),
              child: Row(
                children: [
                  Text('Starlink', style: text.titleMedium),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Text(
                      model.settings.deviceName,
                      style: text.bodySmall,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (roomy)
                    const ModeSwitcher(wide: true)
                  else
                    const SizedBox(
                      width: 280,
                      child: ModeSwitcher(wide: false),
                    ),
                  const SizedBox(width: 8),
                  IconButton(
                    tooltip: 'Settings',
                    onPressed: () => _openSettings(context, model),
                    icon: const Icon(Icons.settings_outlined),
                  ),
                ],
              ),
            ),
            const Divider(),
            Expanded(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 380,
                    child: _Scroll(
                      padding: const EdgeInsets.fromLTRB(24, 20, 12, 24),
                      children: [
                        SendPanel(dropping: dropping),
                        const SizedBox(height: 12),
                        const ConnectPanel(),
                        const SizedBox(height: 12),
                        const ReceivePanel(),
                        const SizedBox(height: 12),
                        const ClipboardPanel(),
                      ],
                    ),
                  ),
                  Expanded(
                    child: _Scroll(
                      padding: const EdgeInsets.fromLTRB(12, 20, 24, 24),
                      children: [
                        Text('Transfers', style: text.titleMedium),
                        const SizedBox(height: 12),
                        const TransferList(),
                        const SizedBox(height: 4),
                        const DiagnosticsPanel(),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  static void _openSettings(BuildContext context, AppModel model) {
    showDialog<void>(
      context: context,
      builder: (_) => AppScope(
        model: model,
        child: Dialog(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460),
            child: const SingleChildScrollView(child: SettingsPanel()),
          ),
        ),
      ),
    );
  }
}

class _Narrow extends StatelessWidget {
  const _Narrow({
    required this.tab,
    required this.dropping,
    required this.onTab,
  });

  final int tab;
  final bool dropping;
  final ValueChanged<int> onTab;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final running = model.transfers.where((each) => !each.isEnded).length;
    const gap = SizedBox(height: 12);
    final (title, children) = switch (tab) {
      0 => (
        'Starlink',
        [
          if (running > 0) ...[
            _RunningHint(count: running, onTap: () => onTab(2)),
            gap,
          ],
          SendPanel(dropping: dropping),
          gap,
          const ConnectPanel(),
          gap,
          if (model.platform.canBoost) ...[const BoostCard(), gap],
          const ModeSwitcher(wide: false),
        ],
      ),
      1 => (
        'Receive',
        [
          if (running > 0) ...[
            _RunningHint(count: running, onTap: () => onTab(2)),
            gap,
          ],
          const ReceivePanel(openAtOnce: true),
          gap,
          const ConnectPanel(),
          if (model.platform.canBoost) ...[gap, const BoostCard()],
        ],
      ),
      2 => ('Transfers', const [TransferList()]),
      3 => ('Clipboard', const [ClipboardPanel()]),
      _ => ('More', const [DiagnosticsPanel(), gap, SettingsPanel()]),
    };
    return Scaffold(
      body: SafeArea(
        bottom: false,
        child: _Scroll(
          key: ValueKey(tab),
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
          children: [
            Text(title, style: Theme.of(context).textTheme.headlineSmall),
            const SizedBox(height: 16),
            ...children,
          ],
        ),
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: tab,
        onDestinationSelected: onTab,
        destinations: [
          const NavigationDestination(
            icon: Icon(Icons.send_outlined),
            selectedIcon: Icon(Icons.send),
            label: 'Send',
          ),
          const NavigationDestination(
            icon: Icon(Icons.download_outlined),
            selectedIcon: Icon(Icons.download),
            label: 'Receive',
          ),
          NavigationDestination(
            icon: Badge.count(
              count: running,
              isLabelVisible: running > 0,
              child: const Icon(Icons.swap_vert),
            ),
            label: 'Transfers',
          ),
          const NavigationDestination(
            icon: Icon(Icons.content_paste),
            label: 'Clipboard',
          ),
          const NavigationDestination(
            icon: Icon(Icons.more_horiz),
            label: 'More',
          ),
        ],
      ),
    );
  }
}

class _RunningHint extends StatelessWidget {
  const _RunningHint({required this.count, required this.onTap});

  final int count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Panel(
    padding: EdgeInsets.zero,
    child: ListTile(
      onTap: onTap,
      title: Text(
        count == 1 ? '1 transfer running' : '$count transfers running',
      ),
      trailing: const Icon(Icons.chevron_right),
    ),
  );
}

class _Scroll extends StatelessWidget {
  const _Scroll({super.key, required this.padding, required this.children});

  final EdgeInsets padding;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    padding: padding,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: children,
    ),
  );
}
