/// Layered gold action. A real button, not a flat fill.
library;

import 'package:flutter/material.dart';

import '../../../core/visual/oracly_metal_button.dart';

class IntentGoldButton extends StatelessWidget {
  const IntentGoldButton({
    super.key,
    required this.label,
    required this.onTap,
    this.enabled = true,
    this.height = 48,
  });

  final String label;
  final VoidCallback? onTap;
  final bool enabled;
  final double height;

  @override
  Widget build(BuildContext context) {
    return OraclyMetalButton(
      label: label,
      onTap: onTap,
      enabled: enabled,
      height: height,
    );
  }
}
