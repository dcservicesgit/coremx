import 'package:flutter/foundation.dart';

/// Only UI commands/status. Never contains a server token or session key.
class PortalController extends ChangeNotifier {
  bool authenticated = false;
  bool notificationsEnabled = false;
  bool notificationsAvailable = false;
  String notificationStatus = 'Notifications are off';
  Future<bool> Function()? verifySession;
  Future<bool> Function()? signOut;
  Future<void> Function(bool enabled)? changeNotifications;
  Future<void> Function()? refresh;

  void session(bool value) {
    if (authenticated == value) return;
    authenticated = value;
    notifyListeners();
  }

  void notifications({
    required bool enabled,
    required bool available,
    required String status,
  }) {
    notificationsEnabled = enabled;
    notificationsAvailable = available;
    notificationStatus = status;
    notifyListeners();
  }

  void detach() {
    verifySession = null;
    signOut = null;
    changeNotifications = null;
    refresh = null;
  }
}
