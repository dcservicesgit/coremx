import 'dart:convert';

import 'package:central_mobile/central_mobile.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:uuid/uuid.dart';

/// Saved server profiles only. Authentication remains in that origin's WebView.
class SavedAccount {
  SavedAccount({required this.id, required String origin, required this.name})
    : origin = CentralEndpoint(origin).origin.origin {
    if (!RegExp(r'^[a-zA-Z0-9_-]{1,128}$').hasMatch(id) ||
        name.trim().isEmpty ||
        name.length > 80 ||
        RegExp(r'[\x00-\x1f]').hasMatch(name)) {
      throw const FormatException('Invalid saved account');
    }
    CentralEndpoint(origin);
  }

  factory SavedAccount.create(String address, String name) {
    var value = address.trim();
    if (value.isEmpty ||
        value.length > 2048 ||
        RegExp(r'[\s\\]').hasMatch(value)) {
      throw const FormatException('Enter your server address.');
    }
    if (!value.contains('://')) value = 'https://$value';
    CentralEndpoint endpoint;
    try {
      endpoint = CentralEndpoint(value);
    } catch (_) {
      throw const FormatException('Enter a valid HTTPS server address.');
    }
    return SavedAccount(
      id: const Uuid().v4(),
      origin: endpoint.origin.origin,
      name: name.trim().isEmpty ? endpoint.origin.host : name.trim(),
    );
  }

  factory SavedAccount.fromJson(Map<String, dynamic> data) => SavedAccount(
    id: data['id'] as String,
    origin: data['origin'] as String,
    name: data['name'] as String,
  );
  final String id;
  final String origin;
  final String name;
  CentralEndpoint get endpoint => CentralEndpoint(origin);
  Map<String, String> toJson() => {'id': id, 'origin': origin, 'name': name};
}

class SavedAccounts {
  SavedAccounts({List<SavedAccount> accounts = const [], this.selectedId})
    : accounts = List.unmodifiable(accounts) {
    if (accounts.length > 20 ||
        accounts.map((a) => a.id).toSet().length != accounts.length ||
        accounts.map((a) => a.endpoint.origin.origin).toSet().length !=
            accounts.length ||
        (accounts.isNotEmpty && !accounts.any((a) => a.id == selectedId)) ||
        (accounts.isEmpty && selectedId != null)) {
      throw const FormatException('Invalid saved servers');
    }
  }
  final List<SavedAccount> accounts;
  final String? selectedId;
  SavedAccount? get selected =>
      accounts.where((a) => a.id == selectedId).firstOrNull;
  SavedAccount? forOrigin(String origin) {
    try {
      final canonical = CentralEndpoint(origin).origin.origin;
      return accounts.where((a) => a.origin == canonical).firstOrNull;
    } catch (_) {
      return null;
    }
  }

  SavedAccounts add(SavedAccount account) {
    if (forOrigin(account.origin) != null) {
      throw const FormatException('This server is already added.');
    }
    if (accounts.length >= 20) {
      throw const FormatException(
        'Remove an unused server before adding another.',
      );
    }
    return SavedAccounts(
      accounts: [...accounts, account],
      selectedId: account.id,
    );
  }

  SavedAccounts select(String id) =>
      SavedAccounts(accounts: accounts, selectedId: id);
  SavedAccounts remove(String id) {
    final remaining = accounts.where((a) => a.id != id).toList();
    return SavedAccounts(
      accounts: remaining,
      selectedId: selectedId == id ? remaining.firstOrNull?.id : selectedId,
    );
  }

  String encode() => jsonEncode({
    'version': 1,
    'selectedId': selectedId,
    'accounts': accounts.map((a) => a.toJson()).toList(),
  });
  factory SavedAccounts.decode(String value) {
    final data = jsonDecode(value) as Map<String, dynamic>;
    if (data['version'] != 1) {
      throw const FormatException('Unknown saved account version');
    }
    return SavedAccounts(
      selectedId: data['selectedId'] as String?,
      accounts: (data['accounts'] as List)
          .map((a) => SavedAccount.fromJson(a as Map<String, dynamic>))
          .toList(),
    );
  }
}

abstract class AccountRepository {
  Future<SavedAccounts> load();
  Future<void> save(SavedAccounts accounts);
}

class AccountNotification {
  AccountNotification(this.account, this.route);
  final SavedAccount account;
  final String route;
}

AccountNotification? resolveAccountNotification(
  SavedAccounts accounts,
  Map<String, dynamic> data,
) {
  try {
    final notification = MobileNotification.fromData(data);
    final origin =
        notification.serverOrigin ??
        (accounts.accounts.length == 1 ? accounts.selected?.origin : null);
    if (origin == null) return null;
    final account = accounts.forOrigin(origin);
    if (account == null) return null;
    final target = account.endpoint.resolveRoute(notification.route);
    if (target.path != '/mail') return null;
    return AccountNotification(account, notification.route);
  } catch (_) {
    return null;
  }
}

class SecureAccountRepository implements AccountRepository {
  SecureAccountRepository({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();
  final FlutterSecureStorage _storage;
  static const _key = 'coremx.accounts.v1';
  @override
  Future<SavedAccounts> load() async {
    final value = await _storage.read(key: _key);
    return value == null ? SavedAccounts() : SavedAccounts.decode(value);
  }

  @override
  Future<void> save(SavedAccounts accounts) =>
      _storage.write(key: _key, value: accounts.encode());
}
