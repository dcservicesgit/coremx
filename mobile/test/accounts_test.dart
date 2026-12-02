import 'package:flutter_test/flutter_test.dart';
import 'package:coremx_mobile/accounts.dart';

void main() {
  test('profiles normalize origins, reject unsafe URLs and prohibit shared-origin duplicates', () {
    final work = SavedAccount.create('mail.example.test/', 'Work');
    expect(work.origin, 'https://mail.example.test');
    for (final origin in [
      'http://mail.test',
      'https://user:password@mail.test',
      'https://mail.test/path',
      'https://mail.test?token=secret',
      'mail.test\\path',
      'https://mail.test#fragment',
    ]) {
      expect(() => SavedAccount.create(origin, ''), throwsFormatException);
    }
    final accounts = SavedAccounts().add(work);
    expect(
      () => accounts.add(
        SavedAccount.create('https://mail.example.test', 'Other'),
      ),
      throwsFormatException,
    );
    expect(SavedAccounts.decode(accounts.encode()).selected!.name, 'Work');
    expect(accounts.remove(work.id).selected, isNull);
    expect(accounts.encode(), isNot(contains('token')));
  });
  test('notifications select saved origins without enrolling servers or redirecting outside mail', () {
    final work = SavedAccount.create('work.example.test', 'Work');
    final personal = SavedAccount.create('personal.example.test', 'Personal');
    final accounts = SavedAccounts().add(work).add(personal);
    Map<String, dynamic> notification({
      String? origin,
      String route = '/mail?message=one',
    }) => {
      'version': '1',
      'eventId': 'event',
      'route': route,
      'serverOrigin': ?origin,
    };
    expect(
      resolveAccountNotification(
        accounts,
        notification(origin: work.origin),
      )!.account.id,
      work.id,
    );
    expect(
      resolveAccountNotification(
        accounts,
        notification(origin: 'https://unknown.test'),
      ),
      isNull,
    );
    expect(
      resolveAccountNotification(
        accounts,
        notification(origin: work.origin, route: '//unknown.test/mail'),
      ),
      isNull,
    );
    expect(
      resolveAccountNotification(
        accounts,
        notification(origin: work.origin, route: '/admin/auth'),
      ),
      isNull,
    );
    expect(resolveAccountNotification(accounts, notification()), isNull);
    expect(
      resolveAccountNotification(
        SavedAccounts().add(work),
        notification(),
      )!.account.id,
      work.id,
    );
  });
  test('invalid saved selection is rejected instead of connecting to a different server', () {
    final work = SavedAccount.create('work.example.test', 'Work');
    expect(
      () => SavedAccounts(accounts: [work], selectedId: 'unknown'),
      throwsFormatException,
    );
    expect(
      () => SavedAccounts.decode('{"version":2,"accounts":[]}'),
      throwsFormatException,
    );
  });
}
