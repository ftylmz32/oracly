/// Account-scoped intent memory. One key, wiped with the owner.
library;

import 'dart:convert';

import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/data/datasources/local_storage.dart';
import '../../../core/modules/oracly_feature_id.dart';
import '../models/intent_snapshot.dart';
import '../models/user_intent.dart';

class IntentStore {
  const IntentStore(this._storage);

  static const key = 'oracly_intent_v1';

  final LocalStorage _storage;

  String get _owner =>
      _storage.getString(UserLocalDataIsolation.ownerKey)?.trim() ?? '';

  IntentSnapshot load() {
    final raw = _storage.getString(key);
    if (raw == null || raw.isEmpty) return IntentSnapshot.empty;
    try {
      final json = jsonDecode(raw);
      if (json is! Map) return IntentSnapshot.empty;
      if (json['owner'] != _owner) return IntentSnapshot.empty;
      return _read(json);
    } catch (_) {
      return IntentSnapshot.empty;
    }
  }

  Future<IntentSnapshot> select(UserIntent intent) {
    final current = load();
    final past = [...current.pastIntents];
    final previous = current.intent;
    if (previous != null && previous != intent && !past.contains(previous)) {
      past.add(previous);
    }
    final same = previous == intent;
    return _write(
      IntentSnapshot(
        status: IntentStatus.selected,
        intent: intent,
        useHistory: current.useHistory,
        lastFeature: same ? current.lastFeature : null,
        lastDay: same ? current.lastDay : null,
        baselineIds: same ? current.baselineIds : null,
        pastIntents: past,
      ),
    );
  }

  Future<IntentSnapshot> skip() {
    final current = load();
    return _write(
      IntentSnapshot(
        status: IntentStatus.skipped,
        useHistory: current.useHistory,
        pastIntents: current.pastIntents,
      ),
    );
  }

  Future<IntentSnapshot> setUseHistory(bool enabled) {
    final current = load();
    return _write(
      IntentSnapshot(
        status: current.status,
        intent: current.intent,
        useHistory: enabled,
        lastFeature: current.lastFeature,
        lastDay: current.lastDay,
        baselineIds: current.baselineIds,
        pastIntents: current.pastIntents,
      ),
    );
  }

  Future<IntentSnapshot> markStarted(
    OraclyFeatureId feature,
    String day,
    List<String>? baselineIds,
  ) {
    final current = load();
    if (!current.isSelected) return Future.value(current);
    return _write(
      IntentSnapshot(
        status: current.status,
        intent: current.intent,
        useHistory: current.useHistory,
        lastFeature: feature,
        lastDay: day,
        baselineIds: baselineIds,
        pastIntents: current.pastIntents,
      ),
    );
  }

  Future<IntentSnapshot> clear() async {
    final removed = await _storage.remove(key);
    if (!removed) return load();
    return IntentSnapshot.empty;
  }

  Future<IntentSnapshot> _write(IntentSnapshot snapshot) async {
    await _storage.setString(key, jsonEncode(_json(snapshot)));
    return snapshot;
  }

  Map<String, Object?> _json(IntentSnapshot snapshot) => {
        'owner': _owner,
        'status': snapshot.status.name,
        'intent': snapshot.intent?.name,
        'useHistory': snapshot.useHistory,
        'lastFeature': snapshot.lastFeature?.name,
        'lastDay': snapshot.lastDay,
        if (snapshot.baselineIds != null) 'baseline': snapshot.baselineIds,
        'past': [for (final item in snapshot.pastIntents) item.name],
      };

  IntentSnapshot _read(Map json) {
    return IntentSnapshot(
      status: IntentSnapshot.statusOf(json['status']),
      intent: IntentSnapshot.intentOf(json['intent']),
      useHistory: json['useHistory'] == true,
      lastFeature: IntentSnapshot.featureOf(json['lastFeature']),
      lastDay: json['lastDay'] as String?,
      baselineIds: IntentSnapshot.idsOf(json['baseline']),
      pastIntents: [
        for (final name in (json['past'] as List?) ?? const [])
          ?IntentSnapshot.intentOf(name),
      ],
    );
  }
}
