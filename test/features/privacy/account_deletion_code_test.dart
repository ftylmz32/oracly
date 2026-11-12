import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/privacy/copy/privacy_control_copy.dart';
import 'package:oracly_new/features/privacy/presentation/widgets/privacy_deletion_code_tile.dart';
import 'package:oracly_new/features/privacy/providers/privacy_control_providers.dart';
import 'package:oracly_new/features/privacy/services/account_deletion_code_service.dart';
import 'package:oracly_new/features/reading_operation/services/reading_operation_gateway.dart';

const _code = 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01';

class _Sender {
  _Sender(this.status, [this.body]);
  final int status;
  final Map<String, dynamic>? body;
  final calls = <(String, String, Map<String, Object>?)>[];

  Future<ReadingOperationWire?> call(
    String method,
    String path,
    Map<String, Object>? body,
  ) async {
    calls.add((method, path, body));
    return ReadingOperationWire(statusCode: status, json: this.body);
  }
}

void main() {
  setUp(() => OraclyL10n.bind('tr'));

  group('AccountDeletionCodeService', () {
    test('posts to the issue endpoint and returns a well-formed code', () async {
      final sender = _Sender(201, {'success': true, 'data': {'code': _code}});
      final result = await AccountDeletionCodeService(send: sender.call).issue();
      expect(result.code, _code);
      expect(sender.calls.single.$1, 'POST');
      expect(sender.calls.single.$2, '/v1/account/deletion-code');
      expect(sender.calls.single.$3, isEmpty);
    });

    test('maps busy, rate limit and every other failure; never accepts a malformed code', () async {
      Future<DeletionCodeResult> run(int status, [Map<String, dynamic>? body]) =>
          AccountDeletionCodeService(send: _Sender(status, body).call).issue();
      expect((await run(409)).failure, DeletionCodeFailure.busy);
      expect((await run(429)).failure, DeletionCodeFailure.rateLimited);
      expect((await run(503)).failure, DeletionCodeFailure.unavailable);
      expect((await run(201, {'data': {'code': 'not-a-code'}})).code, isNull);
      expect((await run(200, {'data': {'code': _code}})).code, isNull);
      expect(
        (await const AccountDeletionCodeService(send: null).issue()).failure,
        DeletionCodeFailure.unavailable,
      );
      final throwing = AccountDeletionCodeService(
        send: (_, _, _) async => throw StateError('offline'),
      );
      expect((await throwing.issue()).failure, DeletionCodeFailure.unavailable);
    });
  });

  group('PrivacyDeletionCodeTile', () {
    Future<_Sender> pump(WidgetTester tester, _Sender sender) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            accountDeletionCodeServiceProvider.overrideWithValue(
              AccountDeletionCodeService(send: sender.call),
            ),
          ],
          child: const MaterialApp(
            home: Scaffold(body: PrivacyDeletionCodeTile()),
          ),
        ),
      );
      await tester.pumpAndSettle();
      return sender;
    }

    testWidgets('asks first, then shows the code once and lets it be copied', (tester) async {
      String? copied;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String?;
          }
          return null;
        },
      );
      final sender = await pump(
        tester,
        _Sender(201, {'success': true, 'data': {'code': _code}}),
      );

      await tester.tap(find.text(PrivacyControlCopy.deletionCode));
      await tester.pumpAndSettle();
      expect(find.text(PrivacyControlCopy.deletionCodeConfirmBody), findsOneWidget);
      expect(sender.calls, isEmpty, reason: 'nothing is requested before confirmation');

      await tester.tap(find.text(PrivacyControlCopy.deletionCodeConfirmAction));
      await tester.pumpAndSettle();
      expect(sender.calls, hasLength(1));
      expect(find.byKey(const ValueKey('deletion-code-value')), findsOneWidget);
      expect(find.text(_code), findsOneWidget);
      expect(find.text(PrivacyControlCopy.deletionCodeResultBody), findsOneWidget);

      await tester.tap(find.text(PrivacyControlCopy.deletionCodeCopy));
      await tester.pumpAndSettle();
      expect(copied, _code);

      await tester.tap(find.text(PrivacyControlCopy.deletionCodeDone));
      await tester.pumpAndSettle();
      expect(find.text(_code), findsNothing);
    });

    testWidgets('cancel sends nothing', (tester) async {
      final sender = await pump(tester, _Sender(201, {'data': {'code': _code}}));
      await tester.tap(find.text(PrivacyControlCopy.deletionCode));
      await tester.pumpAndSettle();
      await tester.tap(find.text(OraclyL10n.t(L10nKeys.cancel)));
      await tester.pumpAndSettle();
      expect(sender.calls, isEmpty);
      expect(find.text(_code), findsNothing);
    });

    testWidgets('a deletion in progress shows the busy message, no code', (tester) async {
      await pump(tester, _Sender(409));
      await tester.tap(find.text(PrivacyControlCopy.deletionCode));
      await tester.pumpAndSettle();
      await tester.tap(find.text(PrivacyControlCopy.deletionCodeConfirmAction));
      await tester.pumpAndSettle();
      expect(find.text(PrivacyControlCopy.deletionCodeBusy), findsOneWidget);
      expect(find.byKey(const ValueKey('deletion-code-value')), findsNothing);
    });
  });
}
