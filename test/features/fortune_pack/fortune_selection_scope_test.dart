import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/fortune_pack/entry/paid_fortune_create_mode.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_status.dart';

void main() {
  test('a coffee credit covers only coffee for the same account', () {
    const coffee = (accountId: 'alice', readingType: ReadingType.coffee);
    expect(
      fortuneSelectionCovers(
        coffee,
        readingType: ReadingType.coffee,
        accountId: 'alice',
      ),
      isTrue,
    );
    expect(
      fortuneSelectionCovers(
        coffee,
        readingType: ReadingType.palm,
        accountId: 'alice',
      ),
      isFalse,
    );
    expect(
      fortuneSelectionCovers(
        coffee,
        readingType: ReadingType.coffee,
        accountId: 'bob',
      ),
      isFalse,
    );
    expect(
      fortuneSelectionCovers(
        null,
        readingType: ReadingType.coffee,
        accountId: 'alice',
      ),
      isFalse,
    );
    expect(
      fortuneSelectionCovers(
        coffee,
        readingType: ReadingType.coffee,
        accountId: '',
      ),
      isFalse,
    );
  });
}
