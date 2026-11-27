import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../shared/widgets/oracly_asset_image.dart';
import '../models/user_intent.dart';

/// Result-card medallion. The intention panel keeps its own glyphs.
class IntentEmblem extends StatelessWidget {
  const IntentEmblem({super.key, required this.intent, this.size = 84});

  final UserIntent intent;
  final double size;

  static const art = <UserIntent, String>{
    UserIntent.love: AppAssets.intentLove,
    UserIntent.peace: AppAssets.intentPeace,
    UserIntent.future: AppAssets.intentFuture,
    UserIntent.direction: AppAssets.intentDirection,
    UserIntent.selfDiscovery: AppAssets.intentSelf,
    UserIntent.beginning: AppAssets.intentBeginning,
    UserIntent.dreams: AppAssets.intentDreams,
    UserIntent.open: AppAssets.intentOpen,
  };

  @override
  Widget build(BuildContext context) {
    return OraclyAssetImage(
      assetPath: art[intent] ?? AppAssets.intentOpen,
      width: size,
      height: size,
      fit: BoxFit.cover,
      cacheCapPx: 384,
    );
  }
}
