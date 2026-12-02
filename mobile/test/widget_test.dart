import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:coremx_mobile/main.dart';
import 'package:coremx_mobile/accounts.dart';
import 'package:coremx_mobile/portal_controller.dart';

class MemoryAccounts implements AccountRepository {
  SavedAccounts state = SavedAccounts();
  bool failLoad = false, failSave = false, allowSignOut = true;
  final signedOut = <String>[];
  @override
  Future<SavedAccounts> load() async {
    if (failLoad) throw StateError('storage unavailable');
    return state;
  }

  @override
  Future<void> save(SavedAccounts accounts) async {
    if (failSave) throw StateError('storage unavailable');
    state = accounts;
  }
}

Widget testPortal(
  MemoryAccounts repository,
  BuildContext context,
  SavedAccount account,
  PortalController controller,
  bool setup,
  String? route,
) {
  controller.verifySession = () async => controller.authenticated;
  controller.signOut = () async {
    if (repository.allowSignOut) repository.signedOut.add(account.origin);
    return repository.allowSignOut;
  };
  return Center(
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text('Portal: ${account.origin}'),
        if (setup)
          TextButton(
            onPressed: () => controller.session(true),
            child: const Text('Complete server sign-in'),
          ),
      ],
    ),
  );
}

Future<void> start(WidgetTester tester, MemoryAccounts repository) async {
  await tester.pumpWidget(
    CoreMxApp(
      repository: repository,
      portalBuilder: (context, account, controller, setup, route) =>
          testPortal(repository, context, account, controller, setup, route),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> add(WidgetTester tester, String address, String name) async {
  await tester.enterText(find.byKey(const Key('server-address')), address);
  await tester.enterText(find.byKey(const Key('account-name')), name);
  await tester.ensureVisible(find.text('Continue'));
  await tester.tap(find.text('Continue'));
  await tester.pumpAndSettle();
}

Future<void> finish(WidgetTester tester) async {
  await tester.tap(find.text('Complete server sign-in'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Finish setup'));
  await tester.pumpAndSettle();
}

Future<void> servers(WidgetTester tester) async {
  await tester.tap(find.byTooltip('App settings'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Servers'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'removing an inactive server signs out that server and preserves the other account',
    (tester) async {
      final repository = MemoryAccounts();
      repository.state = SavedAccounts()
          .add(SavedAccount.create('work.example.test', 'Work'))
          .add(SavedAccount.create('personal.example.test', 'Personal'));
      await start(tester, repository);
      await servers(tester);
      await tester.tap(find.byTooltip('Remove Work'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, 'Remove'));
      await tester.pumpAndSettle();
      expect(repository.signedOut, ['https://work.example.test']);
      expect(repository.state.accounts.single.name, 'Personal');
      expect(repository.state.selected!.name, 'Personal');
    },
  );
  testWidgets('first launch requires server sign-in before saving an account', (
    tester,
  ) async {
    final repository = MemoryAccounts();
    await start(tester, repository);
    expect(find.text('Add account'), findsOneWidget);
    await add(tester, 'work.example.test', 'Work');
    expect(repository.state.accounts, isEmpty);
    expect(
      tester
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'Finish setup'),
          )
          .onPressed,
      isNull,
    );
    await finish(tester);
    expect(repository.state.selected!.name, 'Work');
    expect(find.byTooltip('App settings'), findsOneWidget);
    expect(find.text('Portal: https://work.example.test'), findsOneWidget);
  });
  testWidgets(
    'settings exposes Servers; add, switch and restore the last selected account',
    (tester) async {
      final repository = MemoryAccounts();
      await start(tester, repository);
      await add(tester, 'work.example.test', 'Work');
      await finish(tester);
      await servers(tester);
      await tester.tap(find.text('Add account'));
      await tester.pumpAndSettle();
      await add(tester, 'personal.example.test', 'Personal');
      await finish(tester);
      expect(repository.state.accounts.length, 2);
      expect(
        find.text('Portal: https://personal.example.test'),
        findsOneWidget,
      );
      await servers(tester);
      await tester.tap(find.text('Work'));
      await tester.pumpAndSettle();
      expect(repository.state.selected!.name, 'Work');
      await tester.pumpWidget(const SizedBox());
      await tester.pumpAndSettle();
      await start(tester, repository);
      expect(find.text('Portal: https://work.example.test'), findsOneWidget);
      expect(find.byKey(const Key('server-address')), findsNothing);
    },
  );
  testWidgets(
    'removal requires confirmed sign-out and the final account returns to setup',
    (tester) async {
      final repository = MemoryAccounts();
      repository.state = SavedAccounts().add(
        SavedAccount.create('work.example.test', 'Work'),
      );
      repository.allowSignOut = false;
      await start(tester, repository);
      await servers(tester);
      await tester.tap(find.byTooltip('Remove Work'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, 'Remove'));
      await tester.pumpAndSettle();
      expect(repository.state.accounts.length, 1);
      expect(
        find.textContaining('Couldn’t complete this change'),
        findsOneWidget,
      );
      repository.allowSignOut = true;
      await tester.tap(find.byTooltip('Remove Work'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, 'Remove'));
      await tester.pumpAndSettle();
      expect(repository.state.accounts, isEmpty);
      expect(find.byKey(const Key('server-address')), findsOneWidget);
    },
  );
  testWidgets(
    'failed storage never silently resets accounts or completes setup',
    (tester) async {
      final repository = MemoryAccounts()..failLoad = true;
      await start(tester, repository);
      expect(
        find.text('Couldn’t load your accounts. Please try again.'),
        findsOneWidget,
      );
      expect(find.byKey(const Key('server-address')), findsNothing);
      repository.failLoad = false;
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      await add(tester, 'work.example.test', 'Work');
      repository.failSave = true;
      await finish(tester);
      expect(repository.state.accounts, isEmpty);
      expect(
        find.text('Couldn’t save this account. Please try again.'),
        findsOneWidget,
      );
    },
  );
}
