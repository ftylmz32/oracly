import 'package:flutter/material.dart';

import '../../shared/widgets/oracly_pressable.dart';
import 'metal_surface_painter.dart';

class OraclyMetalButton extends StatelessWidget {
  const OraclyMetalButton({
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
    return OraclyPressable(
      onTap: enabled ? onTap : null,
      label: label,
      borderRadius: BorderRadius.circular(height / 2),
      child: SizedBox(
        height: height,
        width: double.infinity,
        child: CustomPaint(
          painter: MetalSurfacePainter(enabled: enabled),
          child: Center(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: height < 44 ? 14 : 16,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0,
                  height: 1,
                  color: enabled
                      ? const Color(0xFF2A1608)
                      : const Color(0xFF8A7A62),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
