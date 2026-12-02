import 'dart:async';
import 'dart:io';

import 'package:central_mobile/central_mobile.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:uuid/uuid.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

import 'accounts.dart';
import 'configuration.dart';
import 'portal_controller.dart';

class MobilePortal extends StatefulWidget {
  const MobilePortal({
    super.key,
    required this.account,
    required this.controller,
    required this.setup,
    required this.onNotification,
    this.initialRoute,
  });
  final SavedAccount account;
  final PortalController controller;
  final bool setup;
  final String? initialRoute;
  final void Function(Map<String, dynamic> data, bool open) onNotification;
  @override
  State<MobilePortal> createState() => _MobilePortalState();
}

class _MobilePortalState extends State<MobilePortal>
    with WidgetsBindingObserver {
  final _storage = const FlutterSecureStorage();
  final _subscriptions = <StreamSubscription<dynamic>>[];
  final _requests = <String, Completer<MobileBridgeReply?>>{};
  final _ready = Completer<void>();
  WebViewController? _web;
  Uri? _page;
  MobileRegistration? _registration;
  Timer? _timer;
  String? _error;
  bool _loading = true,
      _foreground = true,
      _checking = false,
      _enabling = false;
  bool _pushReady = false, _pushWanted = false, _disposed = false;
  String _notificationStatus = 'Notifications are off';
  CentralEndpoint get _endpoint => widget.account.endpoint;
  String get _preferenceKey => 'coremx.notifications.${widget.account.id}';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.controller.verifySession = _verifySession;
    widget.controller.signOut = _signOut;
    widget.controller.changeNotifications = (enabled) =>
        enabled ? _enableNotifications() : _disableNotifications();
    widget.controller.refresh = _refresh;
    unawaited(_initialize());
  }

  void _publishNotifications(String status) {
    _notificationStatus = status;
    if (!_disposed) {
      widget.controller.notifications(
        enabled: _pushWanted,
        available: _pushReady && !_enabling,
        status: status,
      );
    }
  }

  Future<void> _initialize() async {
    try {
      if (!Platform.isIOS && !Platform.isAndroid) {
        throw const FormatException('Use an iOS or Android device to connect.');
      }
      final controller = WebViewController();
      await controller.setJavaScriptMode(JavaScriptMode.unrestricted);
      await controller.addJavaScriptChannel(
        'CentralMobile',
        onMessageReceived: (message) {
          try {
            final reply = MobileBridgeReply.parse(message.message);
            final request = _requests.remove(reply.id);
            if (request != null && !request.isCompleted) {
              request.complete(reply);
            }
          } catch (_) {
            /* Untrusted and unrelated messages have no native authority. */
          }
        },
      );
      await controller.setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            final uri = Uri.tryParse(request.url);
            if (uri == null) return NavigationDecision.prevent;
            if (_endpoint.contains(uri)) return NavigationDecision.navigate;
            if (!request.isMainFrame && request.url == 'about:blank') {
              return NavigationDecision.navigate;
            }
            if (request.isMainFrame &&
                ['https', 'mailto', 'tel'].contains(uri.scheme)) {
              unawaited(launchUrl(uri, mode: LaunchMode.externalApplication));
            }
            return NavigationDecision.prevent;
          },
          onPageStarted: (url) {
            _page = Uri.tryParse(url);
            if (mounted && !_disposed) {
              setState(() {
                _loading = true;
                _error = null;
              });
            }
          },
          onPageFinished: (url) {
            _page = Uri.tryParse(url);
            if (mounted && !_disposed) {
              setState(() => _loading = false);
              if (!_ready.isCompleted) _ready.complete();
              unawaited(_checkSession());
              if (!widget.setup) unawaited(_syncRegistration());
            }
          },
          onWebResourceError: (error) {
            if (error.isForMainFrame == true && mounted && !_disposed) {
              setState(() {
                _loading = false;
                _error = 'Couldn’t connect to this server. Check the address and your connection.';
              });
            }
          },
        ),
      );
      if (controller.platform is AndroidWebViewController) {
        final android = controller.platform as AndroidWebViewController;
        if (await android.isWebViewFeatureSupported(
          WebViewFeatureType.webAuthentication,
        )) {
          await android.setWebAuthenticationSupport(
            WebAuthenticationSupport.forApp,
          );
        }
      }
      if (_disposed) return;
      _web = controller;
      final route = _endpoint.resolveRoute(widget.initialRoute ?? '/mail');
      if (route.path != '/mail') {
        throw const FormatException('Invalid mailbox link.');
      }
      await controller.loadRequest(route);
      if (mounted) setState(() {});
      _timer = Timer.periodic(Duration(seconds: widget.setup ? 2 : 30), (_) {
        if (!_foreground || _disposed) return;
        if (widget.setup) {
          unawaited(_checkSession());
        } else {
          unawaited(
            _pushReady && _pushWanted && _registration == null
                ? _enableNotifications(requestPermission: false)
                : _syncRegistration(),
          );
        }
      });
      if (!widget.setup && MobileConfiguration.pushEnabled) {
        try {
          await _initializePush();
        } catch (_) {
          _publishNotifications('Notifications unavailable');
        }
      } else {
        _publishNotifications('Notifications unavailable');
      }
    } catch (_) {
      if (mounted && !_disposed) {
        setState(() {
          _error = 'Couldn’t open this server. Please try again.';
          _loading = false;
        });
      }
    }
  }

  Future<MobileBridgeReply?> _request(String operation) async {
    if (_disposed) return null;
    try {
      await _ready.future.timeout(const Duration(seconds: 15));
      if (_disposed ||
          _web == null ||
          _page == null ||
          !_endpoint.contains(_page!) ||
          _loading) {
        return null;
      }
      final id = const Uuid().v4();
      final completer = Completer<MobileBridgeReply?>();
      _requests[id] = completer;
      final script = switch (operation) {
        'register' => registrationScript(
          requestId: id,
          registration: _registration!,
        ),
        'unregister' => unregistrationScript(
          requestId: id,
          installationId: widget.account.id,
        ),
        _ => sessionScript(requestId: id, signOut: operation == 'signout'),
      };
      try {
        await _web!.runJavaScript(script);
        return await completer.future.timeout(const Duration(seconds: 10));
      } finally {
        _requests.remove(id);
      }
    } catch (_) {
      return null;
    }
  }

  Future<bool> _verifySession() async {
    final reply = await _request('session');
    final verified = reply?.status == 'ok';
    if (!_disposed) widget.controller.session(verified);
    return verified;
  }

  Future<void> _checkSession() async {
    if (_checking || _loading || _disposed) return;
    _checking = true;
    try {
      await _verifySession();
    } finally {
      _checking = false;
    }
  }

  Future<bool> _signOut() async {
    final reply = await _request('signout');
    if (reply?.status != 'ok') return false;
    _registration = null;
    _pushWanted = false;
    await _storage.write(key: _preferenceKey, value: 'false');
    _publishNotifications('Notifications are off');
    return true;
  }

  Future<void> _initializePush() async {
    if (Firebase.apps.isEmpty) {
      await Firebase.initializeApp(
        options: MobileConfiguration.firebaseOptions(),
      );
    }
    await FirebaseMessaging.instance.setAutoInitEnabled(false);
    if (_disposed) return;
    _pushReady = true;
    _pushWanted = await _storage.read(key: _preferenceKey) == 'true';
    if (_disposed) return;
    _publishNotifications(
      _pushWanted ? 'Connecting notifications…' : 'Notifications are off',
    );
    _subscriptions.add(
      FirebaseMessaging.onMessageOpenedApp.listen(
        (message) => widget.onNotification(message.data, true),
      ),
    );
    _subscriptions.add(
      FirebaseMessaging.onMessage.listen(
        (message) => widget.onNotification(message.data, false),
      ),
    );
    _subscriptions.add(
      // HTTP v1 requires registration tokens; onRegistered returns newer FID targets.
      // ignore: deprecated_member_use
      FirebaseMessaging.instance.onTokenRefresh.listen((token) {
        unawaited(_updateToken(token));
      }),
    );
    final initial = await FirebaseMessaging.instance.getInitialMessage();
    if (_disposed) return;
    if (initial != null) widget.onNotification(initial.data, true);
    if (_pushWanted && !_disposed) {
      await _enableNotifications(requestPermission: false);
    }
  }

  Future<void> _enableNotifications({bool requestPermission = true}) async {
    if (_enabling || !_pushReady || widget.setup || _disposed) return;
    _enabling = true;
    _publishNotifications('Connecting notifications…');
    try {
      final messaging = FirebaseMessaging.instance;
      final settings = requestPermission
          ? await messaging.requestPermission()
          : await messaging.getNotificationSettings();
      if (settings.authorizationStatus != AuthorizationStatus.authorized &&
          settings.authorizationStatus != AuthorizationStatus.provisional) {
        _pushWanted = false;
        _publishNotifications('Allow notifications in your device settings.');
        return;
      }
      _pushWanted = true;
      await _storage.write(key: _preferenceKey, value: 'true');
      await messaging.setAutoInitEnabled(true);
      if (_disposed) return;
      if (Platform.isIOS && await messaging.getAPNSToken() == null) {
        _publishNotifications('Connecting notifications…');
        return;
      }
      // ignore: deprecated_member_use
      final token = await messaging.getToken();
      if (token == null) throw StateError('Push unavailable');
      await _updateToken(token);
    } catch (_) {
      _publishNotifications(
        'Couldn’t connect notifications. Please try again.',
      );
    } finally {
      _enabling = false;
      _publishNotifications(_notificationStatus);
    }
  }

  Future<void> _disableNotifications() async {
    if (_enabling || _disposed) return;
    _enabling = true;
    _publishNotifications('Turning notifications off…');
    try {
      final reply = await _request('unregister');
      if (!['ok', 'signin'].contains(reply?.status)) {
        throw StateError('Unregister unavailable');
      }
      _pushWanted = false;
      _registration = null;
      await _storage.write(key: _preferenceKey, value: 'false');
      _publishNotifications('Notifications are off');
    } finally {
      _enabling = false;
      _publishNotifications(_notificationStatus);
    }
  }

  Future<void> _updateToken(String token) async {
    if (!_pushWanted || _disposed || widget.setup) return;
    _registration = MobileRegistration(
      appId: 'coremx',
      installationId: widget.account.id,
      platform: Platform.isIOS ? 'ios' : 'android',
      token: token,
    );
    await _syncRegistration();
  }

  Future<void> _syncRegistration() async {
    if (!_foreground || _registration == null || widget.setup || _disposed) {
      return;
    }
    final reply = await _request('register');
    if (_disposed) return;
    _publishNotifications(switch (reply?.status) {
      'ok' => 'Notifications are on',
      'signin' => 'Sign in to connect notifications',
      _ => 'Connecting notifications…',
    });
  }

  Future<void> _refresh() async {
    if (!_disposed &&
        _web != null &&
        _page != null &&
        _endpoint.contains(_page!)) {
      await _web!.runJavaScript(
        'window.dispatchEvent(new Event("coremx-mail-changed"));',
      );
    }
  }

  @override
  void didUpdateWidget(covariant MobilePortal oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.initialRoute != oldWidget.initialRoute &&
        widget.initialRoute != null &&
        _web != null) {
      final target = _endpoint.resolveRoute(widget.initialRoute!);
      if (target.path == '/mail') unawaited(_web!.loadRequest(target));
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (_foreground) {
      unawaited(_checkSession());
      unawaited(_syncRegistration());
      unawaited(_refresh());
    }
  }

  @override
  void dispose() {
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    widget.controller.detach();
    _timer?.cancel();
    for (final request in _requests.values) {
      if (!request.isCompleted) request.complete(null);
    }
    _requests.clear();
    for (final subscription in _subscriptions) {
      unawaited(subscription.cancel());
    }
    // Stop the old origin's scripts/workers without deleting other servers' data.
    final web = _web;
    if (web != null) {
      unawaited(web.loadHtmlString('<html></html>').catchError((_) {}));
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      if (_loading) const LinearProgressIndicator(),
      if (_error != null)
        Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            children: [
              Text(_error!),
              TextButton(
                onPressed: () {
                  setState(() => _error = null);
                  unawaited(_web?.reload());
                },
                child: const Text('Try again'),
              ),
            ],
          ),
        ),
      if (_web != null) Expanded(child: WebViewWidget(controller: _web!)),
    ],
  );
}
