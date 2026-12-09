/// Phase body for El Falı.
library;

import 'package:flutter/material.dart';
import '../../../core/navigation/oracly_routes.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../fortune_pack/entry/fortune_pack_entry_provider.dart';
import '../../fortune_pack/entry/paid_fortune_create_mode.dart';
import '../../reading_operation/models/reading_operation_status.dart';
import '../../fortune_pack/free_access/free_fortune_access_entry.dart';
import '../../reading_commerce/copy/reading_commerce_copy.dart';
import '../../reading_commerce/presentation/reading_credit_link.dart';
import '../../reading_operation/presentation/reading_ai_consent_link.dart';
import '../controllers/palm_reading_controller.dart';
import '../copy/palm_copy.dart';
import 'palm_capture_view.dart';
import 'palm_error_view.dart';
import 'palm_landing_view.dart';
import 'palm_loading_view.dart';
import 'palm_result_view.dart';

class PalmReferenceBody extends ConsumerWidget {
  const PalmReferenceBody({
    super.key,
    required this.controller,
    required this.onAnalyze,
    this.busy = false,
  });

  final PalmReadingController controller;
  final VoidCallback onAnalyze;
  final bool busy;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final landing = PalmLandingView(
      hand: controller.hand,
      onHand: controller.selectHand,
      analysisAvailable: controller.analysisAvailable,
      cameraEnabled: controller.images.cameraAvailable,
      onCamera: () {
        // Chamber capture lives on PalmCaptureView — avoid OS picker dual path.
        controller.startCapture();
      },
      onGallery: () async {
        controller.startCapture();
        await controller.pickGallery();
      },
      freeAccess: FreeFortuneAccessEntry(
        kind: 'palm',
        paidReading: fortuneSelectionCovers(
          ref.watch(selectedFortuneReadingProvider),
          readingType: ReadingType.palm,
          accountId: ref.watch(fortunePackEntryBindingProvider).accountId,
        ),
      ),
    );
    return switch (controller.phase) {
      PalmPhase.entry => landing,
      PalmPhase.capture => PalmCaptureView(
        controller: controller,
        busy: busy,
        onAnalyze: onAnalyze,
      ),
      PalmPhase.analyzing => PalmLoadingView(
        message: PalmCopy.analyzing,
        subtitle: PalmCopy.analyzingHint,
        imagePath: controller.image?.path,
        onAccelerate: controller.canAccelerate
            ? controller.accelerateWaiting
            : null,
        accelerating: controller.accelerating,
        accelerationError: controller.accelerationError,
        accelerationCost: controller.accelerationCost,
        liveState: controller.liveState,
      ),
      PalmPhase.result when controller.reading != null => PalmResultView(
        // BATCH 3A.2: controller.reading is already the composed,
        // authoritative reading produced by PalmFortuneComposer at
        // analysis time — re-composing here was redundant and, before
        // this batch, was also the second place a legacy template
        // could have silently replaced valid backend text.
        reading: controller.reading!,
        onNewPalm: controller.backToEntry,
        onReinterpret: !controller.canReinterpret
            ? null
            : () async {
                await controller.reinterpret();
                return controller.lastVersionAdded;
              },
        versionReloadToken: controller.versionReloadToken,
      ),
      // Never fall through to landing with a silent empty result.
      PalmPhase.result => PalmErrorView(
        message: PalmCopy.analysisFailed,
        canRetrySameImage: controller.image != null,
        onRetry: controller.image != null ? onAnalyze : controller.retryCapture,
        onBack: controller.backToEntry,
      ),
      PalmPhase.error => Column(
        children: [
          Expanded(
            child: PalmErrorView(
            message: controller.needsReadingCredit
                ? ReadingCommerceCopy.creditNeeded
                : controller.errorMessage ?? PalmCopy.analysisFailed,
            canRetrySameImage:
                controller.lastError?.canRetrySameImage == true &&
                controller.image != null,
            onRetry: () {
              final retrySame =
                  controller.lastError?.canRetrySameImage == true &&
                  controller.image != null;
              if (retrySame) {
                onAnalyze();
              } else {
                controller.retryCapture();
              }
            },
            onBack: controller.backToEntry,
          ),
          ),
          if (controller.needsReadingCredit)
            ReadingCreditLink(onOpen: () => Navigator.of(context).pushNamed(
              OraclyRoutes.palm, arguments: const {'usePurchasedCredit': true})),
          if (controller.needsAiConsent) const ReadingAiConsentLink(),
        ],
      ),
    };
  }
}
