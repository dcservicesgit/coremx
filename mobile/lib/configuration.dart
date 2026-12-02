import 'dart:io';

import 'package:firebase_core/firebase_core.dart';

class MobileConfiguration {
  static const pushEnabled = bool.fromEnvironment('COREMX_PUSH_ENABLED');
  // Optional wizard suggestion, never an automatically enrolled server.
  static const initialAddress = String.fromEnvironment('COREMX_ORIGIN');

  static FirebaseOptions firebaseOptions() {
    const apiKey = String.fromEnvironment('FIREBASE_API_KEY');
    const appId = String.fromEnvironment('FIREBASE_APP_ID');
    const senderId = String.fromEnvironment('FIREBASE_MESSAGING_SENDER_ID');
    const projectId = String.fromEnvironment('FIREBASE_PROJECT_ID');
    const bundleId = String.fromEnvironment('FIREBASE_IOS_BUNDLE_ID');
    if ([apiKey, appId, senderId, projectId].any((value) => value.isEmpty) ||
        (Platform.isIOS && bundleId.isEmpty)) {
      throw const FormatException(
        'Push configuration is incomplete for this build.',
      );
    }
    return FirebaseOptions(
      apiKey: apiKey,
      appId: appId,
      messagingSenderId: senderId,
      projectId: projectId,
      iosBundleId: Platform.isIOS ? bundleId : null,
    );
  }
}
