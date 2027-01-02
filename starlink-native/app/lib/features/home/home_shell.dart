import 'dart:async';

import 'package:desktop_drop/desktop_drop.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/app_model.dart';
import '../../core/format.dart';
import '../../core/phase.dart';
import '../../core/theme.dart';
import '../pairing/prompts.dart';
import '../receive/receive_page.dart';
import '../send/send_page.dart';
import '../settings/settings_page.dart';
import '../transfer/transfer_list.dart';

/// From this width on, the destinations stand at the side.
const wideLayout = 800.0;

/// The only places of the app. Settings open from the corner.
enum Destination {
  send('Send', Icons.arrow_upward),
  receive('Receive', Icons.arrow_downward),
  transfers('Transfers', Icons.swap_vert);

  const Destination(this.label, this.icon);

  final String label;
  final IconData icon;
}

class HomeShell extends StatefulWidget {
  const HomeShell({super.key});

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  final _scaffold = GlobalKey<ScaffoldMessengerState>();
  final _subscriptions = <StreamSubscription<void>>[];
  Destination _current = Destination.send;
  bool _inSettings = false;
  bool _dropping = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_subscriptions.isNotEmpty) return;
    final model = AppScope.of(context);
    _subscriptions
      ..add(
        model.messages.listen((message) {
          _scaffold.currentState
            ?..hideCurrentSnackBar()
            ..showSnackBar(SnackBar(content: Text(message)));
        }),
      )
      ..add(model.started.listen((_) => _open(Destination.transfers)));
  }

  @override
  void dispose() {
    for (final subscription in _subscriptions) {
      unawaited(subscription.cancel());
    }
    super.dispose();
  }

  void _open(Destination destination) => setState(() {
    _current = destination;
    _inSettings = false;
  });

  void _toggleSettings() => setState(() => _inSettings = !_inSettings);

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final wide = MediaQuery.sizeOf(context).width >= wideLayout;
    final running = model.transfers.where((each) => !each.isEnded).length;
    final page = _Scroll(
      key: ValueKey((_current, _inSettings)),
      wide: wide,
      children: [
        if (_inSettings)
          const SettingsPage()
        else ...[
          if (running > 0 && _current != Destination.transfers)
            _RunningHint(onTap: () => _open(Destination.transfers)),
          switch (_current) {
            Destination.send => SendPage(dropping: _dropping),
            Destination.receive => const ReceivePage(),
            Destination.transfers => const TransferList(),
          },
        ],
      ],
    );
    Widget body = Scaffold(
      body: SafeArea(
        bottom: wide,
        child: Column(
          children: [
            _TopBar(inSettings: _inSettings, onSettings: _toggleSettings),
            Expanded(
              child: wide
                  ? Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _SideBar(
                          current: _inSettings ? null : _current,
                          running: running,
                          onOpen: _open,
                        ),
                        Expanded(child: page),
                      ],
                    )
                  : page,
            ),
          ],
        ),
      ),
      bottomNavigationBar: wide
          ? null
          : NavigationBar(
              key: const Key('destinations'),
              selectedIndex: _current.index,
              onDestinationSelected: (index) =>
                  _open(Destination.values[index]),
              destinations: [
                for (final destination in Destination.values)
                  NavigationDestination(
                    icon: _RunningBadge(
                      destination: destination,
                      running: running,
                    ),
                    label: destination.label,
                  ),
              ],
            ),
    );
    if (model.platform.isDesktop) {
      body = DropTarget(
        onDragEntered: (_) => setState(() => _dropping = true),
        onDragExited: (_) => setState(() => _dropping = false),
        onDragDone: (details) {
          _dropping = false;
          _open(Destination.send);
          unawaited(
            model.addDropped([for (final file in details.files) file.path]),
          );
        },
        child: body,
      );
    }
    // The back button of a phone leaves the settings before the app.
    return PopScope(
      canPop: !_inSettings,
      onPopInvokedWithResult: (popped, _) {
        if (!popped) _toggleSettings();
      },
      child: PromptLayer(
        child: ScaffoldMessenger(key: _scaffold, child: body),
      ),
    );
  }
}

/// The same on every device and every screen.
class _TopBar extends StatelessWidget {
  const _TopBar({required this.inSettings, required this.onSettings});

  final bool inSettings;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 10, 12, 10),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'STARLINK',
                  semanticsLabel: 'Starlink',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: text.titleMedium?.copyWith(letterSpacing: 2.4),
                ),
                Text(
                  model.settings.deviceName,
                  style: text.bodySmall,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          IconButton(
            tooltip: inSettings ? 'Close settings' : 'Settings',
            onPressed: onSettings,
            icon: Icon(inSettings ? Icons.close : Icons.settings_outlined),
          ),
        ],
      ),
    );
  }
}

class _SideBar extends StatelessWidget {
  const _SideBar({
    required this.current,
    required this.running,
    required this.onOpen,
  });

  /// `null` while the settings are open.
  final Destination? current;
  final int running;
  final ValueChanged<Destination> onOpen;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return SizedBox(
      key: const Key('destinations'),
      width: 196,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(12, 8, 8, 12),
        children: [
          for (final destination in Destination.values)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: ListTile(
                selected: destination == current,
                selectedTileColor: scheme.secondary,
                selectedColor: scheme.onSecondary,
                iconColor: scheme.onSurfaceVariant,
                textColor: scheme.onSurface,
                shape: const StadiumBorder(),
                leading: _RunningBadge(
                  destination: destination,
                  running: running,
                ),
                title: Text(
                  destination.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
                onTap: () => onOpen(destination),
              ),
            ),
        ],
      ),
    );
  }
}

/// Counts what runs, next to "Transfers".
class _RunningBadge extends StatelessWidget {
  const _RunningBadge({required this.destination, required this.running});

  final Destination destination;
  final int running;

  @override
  Widget build(BuildContext context) => Badge.count(
    count: running,
    isLabelVisible: running > 0 && destination == Destination.transfers,
    backgroundColor: Theme.of(context).colorScheme.primary,
    textColor: Theme.of(context).colorScheme.onPrimary,
    child: Icon(destination.icon),
  );
}

/// What moves right now, on the screens that do not show it.
class _RunningHint extends StatelessWidget {
  const _RunningHint({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final model = AppScope.of(context);
    final text = Theme.of(context).textTheme;
    final running = model.transfers.where((each) => !each.isEnded).toList();
    final speed = running.fold(0, (sum, each) => sum + each.bytesPerSec);
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Panel(
        padding: EdgeInsets.zero,
        child: ListTile(
          contentPadding: const EdgeInsets.symmetric(horizontal: 20),
          onTap: onTap,
          title: Text(
            running.length == 1
                ? '1 transfer running'
                : '${running.length} transfers running',
            style: text.titleSmall,
          ),
          subtitle: speed > 0 ? Text(formatBits(speed)) : null,
          trailing: const Icon(Icons.arrow_forward, size: 20),
        ),
      ),
    );
  }
}

class _Scroll extends StatelessWidget {
  const _Scroll({super.key, required this.wide, required this.children});

  final bool wide;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    padding: wide
        ? const EdgeInsets.fromLTRB(16, 8, 28, 32)
        : const EdgeInsets.fromLTRB(16, 8, 16, 24),
    child: Align(
      alignment: Alignment.topLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 1120),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: children,
        ),
      ),
    ),
  );
}

/// The large words at the top of a page.
class PageTitle extends StatelessWidget {
  const PageTitle(this.title, {super.key});

  final String title;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 8, bottom: 16),
    child: Semantics(
      header: true,
      child: Text(title, style: Theme.of(context).textTheme.headlineMedium),
    ),
  );
}

/// Two columns where there is room, otherwise one below the other.
class SideBySide extends StatelessWidget {
  const SideBySide({super.key, required this.first, required this.second});

  final List<Widget> first;
  final List<Widget> second;

  @override
  Widget build(BuildContext context) {
    final room = MediaQuery.sizeOf(context).width;
    // Larger text needs more room.
    final wide = room >= MediaQuery.textScalerOf(context).scale(880);
    Widget column(List<Widget> children) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 16,
      children: children,
    );
    if (!wide) return column([...first, ...second]);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(child: column(first)),
        const SizedBox(width: 16),
        Expanded(child: column(second)),
      ],
    );
  }
}
