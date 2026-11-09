/// A held fortune the signed-in account may ask the server to settle.
class FortunePackHeldOperation {
  const FortunePackHeldOperation({required this.operationId, required this.readingType});

  final String operationId;
  final String readingType;

  bool get opensResult => readingType == 'coffee' || readingType == 'palm';
}

class FortunePackHeldCheck {
  const FortunePackHeldCheck(this.disposition);

  final String disposition;

  bool get opensResult => disposition == 'consumed';
  bool get returnsCredit => disposition == 'refunded';
  bool get staysWaiting => disposition == 'still_unknown' || disposition == 'unavailable' || disposition == 'not_found' || disposition == 'disabled';
}

List<FortunePackHeldOperation> fortunePackHeldOperations(Object? raw) {
  if (raw is! List) return const [];
  final found = <FortunePackHeldOperation>[];
  for (final item in raw) {
    if (item is! Map) continue;
    final operationId = item['operationId'];
    final readingType = item['readingType'];
    if (operationId is! String || !RegExp(r'^[a-f0-9]{32}$').hasMatch(operationId)) continue;
    if (readingType != 'coffee' && readingType != 'palm') continue;
    found.add(FortunePackHeldOperation(operationId: operationId, readingType: readingType));
  }
  return found;
}

FortunePackHeldCheck fortunePackHeldCheck(Object? body) {
  final data = body is Map && body['data'] is Map ? body['data'] as Map : body;
  final disposition = data is Map ? data['disposition']?.toString() : null;
  return switch (disposition) {
    'consumed' || 'refunded' || 'revoked' || 'still_unknown' || 'disabled' || 'not_found' || 'unavailable' =>
      FortunePackHeldCheck(disposition!),
    _ => const FortunePackHeldCheck('unavailable'),
  };
}
