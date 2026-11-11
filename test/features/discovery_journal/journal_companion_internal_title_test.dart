/// The journal never shows the app's internal Luna session title
/// ("OR Companion", legacy brand, English) as if it were user content;
/// a real user-visible title still shows.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/domain/models/conversation_record.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/discovery_journal/services/discovery_journal_map.dart';

ConversationRecord _record(String title) => ConversationRecord(
  id: 'c1',
  title: title,
  kind: 'general',
  messagesJson: const [
    {'role': 'user', 'text': 'merhaba'},
  ],
  createdAt: DateTime(2026, 11, 11),
  updatedAt: DateTime(2026, 11, 11, 12),
);

void main() {
  setUp(() => OraclyL10n.bind('tr'));

  test('internal session title is not shown as preview or theme', () {
    final entry = DiscoveryJournalMap.conversation(_record('OR Companion'));
    expect(entry.preview, isNot(contains('OR Companion')));
    expect(entry.themes.join(' '), isNot(contains('OR Companion')));
    expect(entry.title, isNotEmpty); // localized "Luna" journal title
  });

  test('a real conversation title is still shown', () {
    final entry = DiscoveryJournalMap.conversation(_record('İş değişikliği'));
    expect(entry.preview, 'İş değişikliği');
  });
}
