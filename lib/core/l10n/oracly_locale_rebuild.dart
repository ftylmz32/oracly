/// Language change without a restart: most screens read strings through
/// static [OraclyL10n] getters (no inherited dependency), and `const`
/// subtrees are never rebuilt by their parents. When the app language
/// changes, every element below is marked dirty once, after the frame, so
/// all visible text is re-read in the new language. Navigation stacks and
/// widget state are kept (nothing is re-created).
library;

import 'package:flutter/widgets.dart';

class OraclyLocaleRebuild extends StatefulWidget {
  const OraclyLocaleRebuild({
    super.key,
    required this.code,
    required this.child,
  });

  final String code;
  final Widget child;

  @override
  State<OraclyLocaleRebuild> createState() => _OraclyLocaleRebuildState();
}

class _OraclyLocaleRebuildState extends State<OraclyLocaleRebuild> {
  @override
  void didUpdateWidget(OraclyLocaleRebuild oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.code == widget.code) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      void mark(Element element) {
        element.markNeedsBuild();
        element.visitChildren(mark);
      }

      (context as Element).visitChildren(mark);
    });
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
