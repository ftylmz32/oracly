/// Changing the app language must update every visible string at once —
/// including const subtrees that read static OraclyL10n getters — without
/// recreating widgets (navigation / state preserved).
library;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/core/l10n/oracly_locale_rebuild.dart';

class _StaticLabel extends StatelessWidget {
  const _StaticLabel();

  @override
  Widget build(BuildContext context) =>
      Text(OraclyL10n.t('daily_msg.prompt'), textDirection: TextDirection.ltr);
}

class _Counter extends StatefulWidget {
  const _Counter();
  @override
  State<_Counter> createState() => _CounterState();
}

class _CounterState extends State<_Counter> {
  int taps = 0;
  @override
  Widget build(BuildContext context) => GestureDetector(
    onTap: () => setState(() => taps++),
    child: Text('taps:$taps', textDirection: TextDirection.ltr),
  );
}

class _Host extends StatefulWidget {
  const _Host();
  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  String code = 'en';
  void switchTo(String next) {
    OraclyL10n.bind(next); // OraclyApp binds before rebuilding
    setState(() => code = next);
  }

  @override
  Widget build(BuildContext context) => OraclyLocaleScope(
    code: code,
    child: OraclyLocaleRebuild(
      code: code,
      child: const Column(children: [_StaticLabel(), _Counter()]),
    ),
  );
}

void main() {
  tearDown(() => OraclyL10n.bind('tr'));

  testWidgets('const subtree re-reads strings after a language switch', (
    tester,
  ) async {
    OraclyL10n.bind('en');
    await tester.pumpWidget(const _Host());
    expect(find.text('SET ASIDE FOR YOU'), findsOneWidget);

    await tester.tap(find.text('taps:0'));
    await tester.pump();
    expect(find.text('taps:1'), findsOneWidget);

    tester.state<_HostState>(find.byType(_Host)).switchTo('tr');
    await tester.pump(); // frame with the new code
    await tester.pump(); // post-frame rebuild of the const subtree
    expect(find.text('BUGÜN SANA AYRILAN'), findsOneWidget);
    expect(find.text('SET ASIDE FOR YOU'), findsNothing);
    // State kept: nothing was re-created.
    expect(find.text('taps:1'), findsOneWidget);
  });

  testWidgets('same language does not force a rebuild', (tester) async {
    OraclyL10n.bind('tr');
    await tester.pumpWidget(const _Host());
    tester.state<_HostState>(find.byType(_Host)).switchTo('tr');
    await tester.pump();
    await tester.pump();
    expect(find.text('BUGÜN SANA AYRILAN'), findsOneWidget);
  });
}
