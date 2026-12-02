import 'package:material_ui/material_ui.dart';

import 'accounts.dart';
import 'portal_controller.dart';

typedef PortalBuilder = Widget Function(
  BuildContext context,
  SavedAccount account,
  PortalController controller,
  bool setup,
  String? initialRoute,
);

class AddAccountWizard extends StatefulWidget {
  const AddAccountWizard({
    super.key,
    required this.accounts,
    required this.portalBuilder,
    required this.onFinish,
    this.initialAddress = '',
    this.onCancel,
  });
  final SavedAccounts accounts;
  final PortalBuilder portalBuilder;
  final Future<void> Function(SavedAccount account) onFinish;
  final VoidCallback? onCancel;
  final String initialAddress;
  @override
  State<AddAccountWizard> createState() => _AddAccountWizardState();
}

class _AddAccountWizardState extends State<AddAccountWizard> {
  late final _address = TextEditingController(text: widget.initialAddress);
  final _name = TextEditingController();
  final _form = GlobalKey<FormState>();
  final _controller = PortalController();
  SavedAccount? _candidate;
  String? _error;
  bool _saving = false;
  @override
  void dispose() {
    _address.dispose();
    _name.dispose();
    super.dispose();
  }

  void _continue() {
    if (!_form.currentState!.validate()) return;
    try {
      final account = SavedAccount.create(_address.text, _name.text);
      widget.accounts.add(account); // Check duplicates before opening sign-in.
      setState(() {
        _candidate = account;
        _error = null;
      });
    } on FormatException catch (e) {
      setState(() => _error = e.message);
    }
  }

  Future<void> _finish() async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (!(await _controller.verifySession?.call() ?? false)) {
        throw const FormatException('Sign in to your server to finish setup.');
      }
      await widget.onFinish(_candidate!);
    } on FormatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Couldn’t save this account. Please try again.',
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Text(_candidate == null ? 'Add account' : 'Sign in'),
      leading: _candidate != null
          ? IconButton(
              tooltip: 'Back',
              icon: const Icon(Icons.arrow_back),
              onPressed: _saving
                  ? null
                  : () => setState(() {
                      _candidate = null;
                      _controller.session(false);
                      _error = null;
                    }),
            )
          : widget.onCancel == null
          ? null
          : IconButton(
              tooltip: 'Cancel',
              icon: const Icon(Icons.close),
              onPressed: widget.onCancel,
            ),
    ),
    body: SafeArea(
      child: _candidate == null
          ? Center(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(24),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 420),
                  child: Form(
                    key: _form,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        const Icon(Icons.mail_outline, size: 40),
                        const SizedBox(height: 24),
                        Text(
                          'Your mail, in one place',
                          style: Theme.of(context).textTheme.headlineSmall,
                        ),
                        const SizedBox(height: 8),
                        const Text(
                          'Enter the server address provided by your organization.',
                        ),
                        const SizedBox(height: 28),
                        TextFormField(
                          key: const Key('server-address'),
                          controller: _address,
                          keyboardType: TextInputType.url,
                          autocorrect: false,
                          enableSuggestions: false,
                          decoration: const InputDecoration(
                            labelText: 'Server address',
                            hintText: 'mail.example.com',
                            border: OutlineInputBorder(),
                          ),
                          validator: (value) {
                            try {
                              SavedAccount.create(value ?? '', '');
                              return null;
                            } on FormatException catch (e) {
                              return e.message;
                            }
                          },
                        ),
                        const SizedBox(height: 16),
                        TextFormField(
                          key: const Key('account-name'),
                          controller: _name,
                          maxLength: 80,
                          decoration: const InputDecoration(
                            labelText: 'Account name (optional)',
                            hintText: 'Work',
                            border: OutlineInputBorder(),
                          ),
                          onFieldSubmitted: (_) => _continue(),
                        ),
                        if (_error != null)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: Text(
                              _error!,
                              style: TextStyle(
                                color: Theme.of(context).colorScheme.error,
                              ),
                            ),
                          ),
                        FilledButton(
                          onPressed: _continue,
                          child: const Text('Continue'),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            )
          : Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                  child: Row(
                    children: [
                      const Icon(Icons.lock_outline, size: 16),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          _candidate!.origin,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                  ),
                ),
                Expanded(
                  child: widget.portalBuilder(
                    context,
                    _candidate!,
                    _controller,
                    true,
                    null,
                  ),
                ),
                if (_error != null)
                  Padding(
                    padding: const EdgeInsets.all(12),
                    child: Text(
                      _error!,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.all(16),
                  child: ListenableBuilder(
                    listenable: _controller,
                    builder: (context, _) => SizedBox(
                      width: double.infinity,
                      child: FilledButton(
                        onPressed: _controller.authenticated && !_saving
                            ? _finish
                            : null,
                        child: Text(_saving ? 'Finishing…' : 'Finish setup'),
                      ),
                    ),
                  ),
                ),
              ],
            ),
    ),
  );
}

class AppSettingsScreen extends StatelessWidget {
  const AppSettingsScreen({
    super.key,
    required this.controller,
    required this.onServers,
  });
  final PortalController controller;
  final VoidCallback onServers;
  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('App settings')),
    body: SafeArea(
      child: ListenableBuilder(
        listenable: controller,
        builder: (context, _) => ListView(
          children: [
            ListTile(
              leading: const Icon(Icons.dns_outlined),
              title: const Text('Servers'),
              trailing: const Icon(Icons.chevron_right),
              onTap: onServers,
            ),
            const Divider(height: 1),
            SwitchListTile(
              title: const Text('Notifications'),
              subtitle: Text(controller.notificationStatus),
              value: controller.notificationsEnabled,
              onChanged: controller.notificationsAvailable
                  ? (enabled) async {
                      try {
                        await controller.changeNotifications?.call(enabled);
                      } catch (_) {
                        if (context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(
                              content: Text(
                                'Couldn’t change notifications. Please try again.',
                              ),
                            ),
                          );
                        }
                      }
                    }
                  : null,
            ),
          ],
        ),
      ),
    ),
  );
}

class ServersScreen extends StatefulWidget {
  const ServersScreen({
    super.key,
    required this.accounts,
    required this.onAdd,
    required this.onSelect,
    required this.onRemove,
  });
  final SavedAccounts Function() accounts;
  final Future<void> Function() onAdd;
  final Future<void> Function(SavedAccount) onSelect;
  final Future<void> Function(SavedAccount) onRemove;
  @override
  State<ServersScreen> createState() => _ServersScreenState();
}

class _ServersScreenState extends State<ServersScreen> {
  bool _busy = false;
  String? _error;
  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Couldn’t complete this change. Check your connection and try again.',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _remove(SavedAccount account) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Remove account?'),
        content: Text(
          'Sign out of ${account.name} and remove it from this app? Your mail stays on the server.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Remove'),
          ),
        ],
      ),
    );
    if (confirmed == true) await _run(() => widget.onRemove(account));
  }

  @override
  Widget build(BuildContext context) {
    final accounts = widget.accounts();
    return Scaffold(
      appBar: AppBar(title: const Text('Servers')),
      body: SafeArea(
        child: ListView(
          children: [
            if (_busy) const LinearProgressIndicator(),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.all(16),
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            ...accounts.accounts.map(
              (account) => ListTile(
                leading: Icon(
                  account.id == accounts.selectedId
                      ? Icons.check_circle
                      : Icons.account_circle_outlined,
                  color: account.id == accounts.selectedId
                      ? Theme.of(context).colorScheme.primary
                      : null,
                ),
                title: Text(account.name),
                subtitle: Text(account.origin),
                onTap: _busy
                    ? null
                    : () => _run(() => widget.onSelect(account)),
                trailing: IconButton(
                  tooltip: 'Remove ${account.name}',
                  icon: const Icon(Icons.remove_circle_outline),
                  onPressed: _busy ? null : () => _remove(account),
                ),
              ),
            ),
            ListTile(
              leading: const Icon(Icons.add),
              title: const Text('Add account'),
              onTap: _busy ? null : () => _run(widget.onAdd),
            ),
          ],
        ),
      ),
    );
  }
}
