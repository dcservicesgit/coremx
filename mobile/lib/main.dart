import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'account_screens.dart';
import 'accounts.dart';
import 'configuration.dart';
import 'portal.dart';
import 'portal_controller.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(CoreMxApp());
}

class CoreMxApp extends StatelessWidget {
  CoreMxApp({super.key, AccountRepository? repository, this.portalBuilder})
    : repository = repository ?? SecureAccountRepository();
  final AccountRepository repository;
  final PortalBuilder? portalBuilder;
  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'CoreMX',
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff1769c2)),
      appBarTheme: const AppBarTheme(centerTitle: false, toolbarHeight: 52),
    ),
    darkTheme: ThemeData(
      colorScheme: ColorScheme.fromSeed(
        seedColor: const Color(0xff78adff),
        brightness: Brightness.dark,
      ),
      appBarTheme: const AppBarTheme(centerTitle: false, toolbarHeight: 52),
    ),
    home: AccountHome(repository: repository, portalBuilder: portalBuilder),
  );
}

class AccountHome extends StatefulWidget {
  const AccountHome({super.key, required this.repository, this.portalBuilder});
  final AccountRepository repository;
  final PortalBuilder? portalBuilder;
  @override
  State<AccountHome> createState() => _AccountHomeState();
}

class _AccountHomeState extends State<AccountHome> {
  SavedAccounts? _accounts;
  final _activeController = ValueNotifier(PortalController());
  PortalController get _controller => _activeController.value;
  String? _error, _route;
  bool _adding = false;
  @override
  void initState() {
    super.initState();
    unawaited(_restore());
  }

  Future<void> _restore() async {
    try {
      final accounts = await widget.repository.load();
      if (mounted) {
        setState(() {
          _accounts = accounts;
          _error = null;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Couldn’t load your accounts. Please try again.',
        );
      }
    }
  }

  Future<void> _save(SavedAccounts accounts) async {
    await widget.repository.save(accounts);
    if (!mounted) return;
    setState(() {
      if (_accounts?.selectedId != accounts.selectedId) {
        _activeController.value = PortalController();
        _route = null;
      }
      _accounts = accounts;
    });
  }

  Widget _portal(
    BuildContext context,
    SavedAccount account,
    PortalController controller,
    bool setup,
    String? initialRoute,
  ) =>
      widget.portalBuilder?.call(
        context,
        account,
        controller,
        setup,
        initialRoute,
      ) ??
      MobilePortal(
        key: ValueKey('portal-${account.id}-$setup'),
        account: account,
        controller: controller,
        setup: setup,
        initialRoute: initialRoute,
        onNotification: _notification,
      );

  Future<void> _add() async {
    if (_adding) return;
    _adding = true;
    try {
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (context) => AddAccountWizard(
            accounts: _accounts!,
            portalBuilder: _portal,
            onCancel: () => Navigator.pop(context),
            onFinish: (account) async {
              await _save(_accounts!.add(account));
              if (context.mounted) {
                Navigator.of(context).popUntil((route) => route.isFirst);
              }
            },
          ),
        ),
      );
    } finally {
      _adding = false;
    }
  }

  Future<void> _select(SavedAccount account) async {
    if (_accounts!.selectedId != account.id) {
      await _save(_accounts!.select(account.id));
    }
    if (mounted) Navigator.of(context).popUntil((route) => route.isFirst);
  }

  Future<void> _remove(SavedAccount account) async {
    if (_accounts!.selectedId != account.id) {
      await _save(_accounts!.select(account.id));
      await WidgetsBinding.instance.endOfFrame;
    }
    final signedOut = await _controller.signOut?.call() ?? false;
    if (!signedOut) {
      throw StateError('Sign-out must be confirmed before removal');
    }
    await _save(_accounts!.remove(account.id));
    if (mounted && _accounts!.accounts.isEmpty) {
      Navigator.of(context).popUntil((route) => route.isFirst);
    }
  }

  void _settings() {
    Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (context) => ValueListenableBuilder(
          valueListenable: _activeController,
          builder: (context, controller, _) => AppSettingsScreen(
            controller: controller,
            onServers: () => Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (context) => ServersScreen(
                  accounts: () => _accounts!,
                  onAdd: _add,
                  onSelect: _select,
                  onRemove: _remove,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  void _notification(Map<String, dynamic> data, bool open) {
    if (!mounted || _accounts == null) return;
    try {
      final notification = resolveAccountNotification(_accounts!, data);
      if (notification == null) return;
      final account = notification.account;
      if (!open) {
        if (account.id == _accounts!.selectedId) {
          unawaited(_controller.refresh?.call());
        }
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('New mail · ${account.name}'),
            action: SnackBarAction(
              label: 'Open',
              onPressed: () => _notification(data, true),
            ),
          ),
        );
        return;
      }
      unawaited(_openMail(account, notification.route));
    } catch (_) {
      /* Invalid notification versions, routes and origins are ignored. */
    }
  }

  Future<void> _openMail(SavedAccount account, String route) async {
    try {
      if (_accounts!.selectedId != account.id) {
        await _save(_accounts!.select(account.id));
      }
      if (!mounted) return;
      setState(() => _route = route);
      Navigator.of(context).popUntil((route) => route.isFirst);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Couldn’t open this account. Please try again.'),
          ),
        );
      }
    }
  }

  @override
  void dispose() {
    _activeController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_accounts == null) {
      return Scaffold(
        body: Center(
          child: _error == null
              ? const CircularProgressIndicator()
              : Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(_error!),
                    TextButton(
                      onPressed: _restore,
                      child: const Text('Try again'),
                    ),
                  ],
                ),
        ),
      );
    }
    if (_accounts!.accounts.isEmpty) {
      return AddAccountWizard(
        accounts: _accounts!,
        portalBuilder: _portal,
        initialAddress: MobileConfiguration.initialAddress,
        onFinish: (account) => _save(_accounts!.add(account)),
      );
    }
    final account = _accounts!.selected!;
    return Scaffold(
      appBar: AppBar(
        title: Text(account.name),
        actions: [
          IconButton(
            tooltip: 'App settings',
            icon: const Icon(Icons.settings_outlined),
            onPressed: _settings,
          ),
        ],
      ),
      body: SafeArea(
        child: _portal(context, account, _controller, false, _route),
      ),
    );
  }
}
