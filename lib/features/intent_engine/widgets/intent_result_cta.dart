import 'package:flutter/material.dart';

import '../../../core/visual/metal_surface_painter.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class IntentResultCta extends StatelessWidget {
  const IntentResultCta({super.key, required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    const ink = Color(0xFF2A1608);
    return OraclyPressable(
      onTap: onTap,
      label: label,
      borderRadius: BorderRadius.circular(23),
      child: SizedBox(
        height: 46,
        width: double.infinity,
        child: CustomPaint(
          painter: const MetalSurfacePainter(),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Flexible(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Text(
                      label,
                      maxLines: 1,
                      style: const TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w700,
                        letterSpacing: 0,
                        height: 1,
                        color: ink,
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                const Icon(Icons.chevron_right_rounded, size: 20, color: ink),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
