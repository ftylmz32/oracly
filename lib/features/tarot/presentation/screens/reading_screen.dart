/// OR-1170 — Premium tarot reading screen.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../../features/insights/services/journey_personalization_builder.dart';
import '../../../../features/personal_discovery/providers/personal_discovery_providers.dart';
import '../../../../features/personal_discovery/services/personal_discovery_refresh.dart';
import '../../../../app/providers/app_providers.dart';
import '../../copy/tarot_revisit_copy.dart';
import '../../revisit/tarot_revisit_intent_store.dart';
import '../../../../core/auth/owner_history_scope.dart';
import '../../../../core/auth/user_local_data_isolation.dart';
import '../../../../core/copy/session_ending_copy.dart';
import '../../../../core/copy/resilience_copy.dart';
import '../../../../core/audio/oracly_feedback_gate.dart';
import '../../copy/tarot_polish_copy.dart';
import '../../economy/tarot_economy.dart';
import '../../economy/deep_tarot_pass_provider.dart';
import '../../economy/tarot_reading_charge.dart';
import '../../economy/tarot_reading_completion.dart';
import '../../../../core/copy/premium_copy.dart';
import '../../../gems/providers/gem_providers.dart';
import '../../../premium/services/premium_access.dart';
import '../../../../core/audio/oracly_sound_chamber.dart';
import '../../../../shared/ui/oracly_snackbar.dart';
import '../../../../core/theme/app_colors.dart';
import '../../../../core/theme/app_spacing.dart';
import '../../../../core/design_system/app_layout.dart';
import '../../../../core/theme/oracly_quiet_motion.dart';
import '../../../../core/theme/oracly_reduced_motion.dart';
import '../../../../features/ai/oracle_conversation/models/oracle_reading_context.dart';
import '../../../../features/ai/oracle_conversation/navigation/oracle_conversation_route.dart';
import '../../../../core/domain/models/reading.dart';
import '../../domain/models/reading_session.dart';
import '../../shared/tarot_scope.dart';
import '../theme/tarot_emotional_rhythm.dart';
import '../../theme/tarot_tokens.dart';
import '../animations/tarot_transition.dart';
import '../widgets/ai_reading/ai_reading_content.dart';
import '../widgets/ai_reading/reading_premium_body.dart';
import '../widgets/ai_reading/reading_result_mode.dart';
import '../widgets/ai_reading/reading_background.dart';
import '../widgets/ai_reading/reading_element_glow.dart';
import '../widgets/ai_reading/reading_element_theme.dart';
import '../widgets/ai_reading/reading_footer_actions.dart';
import '../widgets/ai_reading/reading_intro_phase.dart';
import '../widgets/ai_reading/reading_premium_scroll.dart';
import '../widgets/ai_reading/reading_premium_utils.dart';
import '../../../../features/discovery_share/services/discovery_share_builder.dart';
import '../../components/tarot_loading.dart';
import '../../components/tarot_error_state.dart';
import '../../interpretation/models/interpretation_error.dart';
import '../widgets/reading_history/reading_journal_note_sheet.dart';
import '../../../favorite_moments/presentation/widgets/save_favorite_moment_link.dart';
import '../../../quality_loop/widgets/quality_loop_gate.dart';
import '../../../../core/quality/quality_feature.dart';
import '../../../favorite_moments/services/favorite_moment_factory.dart';
import '../../../favorite_moments/models/favorite_moment.dart';
import '../../../reading_feedback/models/reading_feedback_category.dart';
import '../../../reading_feedback/presentation/widgets/reading_quality_actions.dart';
import '../../../../core/reading_version/adapters/tarot_version_content.dart';
import '../../../../core/reading_version/models/reading_version_group.dart';
import '../../../../core/reading_version/models/reading_version_kind.dart';
import '../../../../core/reading_version/providers/reading_version_providers.dart';
import '../../../../core/reading_version/services/reading_version_payload.dart';
import '../../../../core/reading_version/widgets/reading_version_host.dart';
import '../../../../core/memory/oracly_memory.dart';
import '../../services/journal_persist_gate.dart';
import '../../services/tarot_reading_load_path.dart';
import '../../services/tarot_session_interpretation_replay.dart';
import '../../../../core/l10n/l10n.dart';

/// Cinematic interpretation — intro, staggered sections, premium actions.
class ReadingScreen extends ConsumerStatefulWidget {
  const ReadingScreen({super.key});

  @override
  ConsumerState<ReadingScreen> createState() => _ReadingScreenState();
}

class _ReadingScreenState extends ConsumerState<ReadingScreen>
    with TickerProviderStateMixin {
  late final AnimationController _intro;
  late final AnimationController _content;
  late final AnimationController _exit;
  late final AnimationController _ambient;
  AiReadingContent? _contentData;
  ReadingResultMode? _modeOverride;
  String? _loadError;
  bool _loading = true;
  bool _exiting = false;
  bool _journalPersistFailed = false;
  final JournalPersistGate _journalGate = JournalPersistGate();
  int _loadToken = 0;
  String _ownerAtLoad = '';
  int _epochAtLoad = 0;
  String? _savedReadingId;
  int _versionReloadToken = 0;

  @override
  void initState() {
    super.initState();
    _intro = AnimationController(
      vsync: this,
      duration: ReadingIntroTimeline.duration,
    );
    _content = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 3000),
    );
    _exit = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 620),
    );
    _ambient = AnimationController(
      vsync: this,
      duration: TarotTokens.ambientLoop,
    );
    WidgetsBinding.instance.addPostFrameCallback((_) => _loadReading());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    OraclyQuietMotion.ambient(context, _ambient);
  }

  Future<void> _loadReading() async {
    final token = ++_loadToken;
    final storage = ref.read(localStorageProvider);
    _ownerAtLoad =
        storage.getString(UserLocalDataIsolation.ownerKey)?.trim() ?? '';
    _epochAtLoad = UserLocalDataIsolation.accountSwitchEpoch.value;
    final reading = TarotScope.of(context).reading;
    var session = reading.session;

    if (session == null) {
      await Future<void>.delayed(Duration.zero);
      session = reading.session;
    }

    if (!mounted || token != _loadToken) return;
    if (session == null || session.drawnCards.isEmpty) {
      setState(() {
        _loading = false;
        _loadError = TarotPolishCopy.readingUnavailable;
      });
      return;
    }

    // Capture provider-backed dependencies before the first awaited boundary.
    // This method may outlive the screen after navigation; a disposed WidgetRef
    // must never be touched by its continuation.
    final localStorage = ref.read(localStorageProvider);
    final walletService = ref.read(gemWalletServiceProvider);
    final walletController = ref.read(gemWalletProvider);
    final analytics = ref.read(analyticsServiceProvider);
    final priorReadings = ref.read(readingHistoryProvider).valueOrNull ?? [];
    final discovery = ref.read(personalDiscoveryProfileProvider).valueOrNull;
    // Deep Tarot is an active-Premium privilege; captured here, before the
    // first awaited boundary below. The server re-checks the membership.
    final premiumActive = PremiumAccess.isActive(context);
    final passStatus = ref.read(deepTarotPassStatusProvider);
    final passAvailable = passStatus.hasPass;
    var journeyHints = JourneyPersonalizationBuilder.fromHistory(
      priorReadings,
      excludeSessionId: session.id,
      extraThemeLabels: discovery?.personalizationThemes ?? const [],
    );
    try {
      journeyHints = journeyHints.withMemory(
        ref
            .read(oraclyMemoryRetrieverProvider)
            .forInterpretation(
              query: session.intention.text,
              currentType: OraclyReadingType.tarot,
            ),
      );
    } catch (_) {
      // Connected context is optional; the Tarot reading remains available.
    }
    final revisit = await TarotRevisitIntentStore(localStorage).consume();
    if (revisit != null) {
      journeyHints = journeyHints.withRevisit(
        priorExcerpt: revisit.priorExcerpt,
        instruction: TarotRevisitCopy.revisitInstruction(revisit.mode),
      );
    }
    AiReadingContent? content;
    String? loadError;
    final charge = TarotReadingCharge(
      walletService,
      localStorage,
      analytics: analytics,
      premiumActive: () => premiumActive,
      passAvailable: () => passAvailable,
    );
    try {
      content = await TarotReadingLoadPath.resolve(
        session: session,
        charge: charge,
        completion: TarotReadingCompletion(charge: charge),
        generate: () =>
            reading.resolveInterpretationContent(journeyHints: journeyHints),
        shouldCommit: () => mounted && token == _loadToken,
      );
    } on InterpretationException catch (e) {
      content = null;
      loadError = e.message;
    } catch (_) {
      content = null;
      loadError = null;
    }
    // Balance must track a settlement even if the user left mid-load.
    // Use the captured controller/service only — never a disposed WidgetRef.
    final cached = walletService.cachedBalance;
    if (cached != null) {
      try {
        await walletController.acceptAuthoritativeBalance(cached);
      } catch (_) {}
    } else {
      try {
        await walletController.reload();
      } catch (_) {}
    }
    if (content == null) {
      if (mounted && token == _loadToken) {
        setState(() {
          _loading = false;
          _loadError = loadError;
        });
      }
      return;
    }
    final latest = reading.session ?? session;
    if (content.isJournalEligible) {
      final mode =
          latest.interpretationResultMode ??
          ReadingResultModeResolver.of(latest.spread).name;
      await reading.updateSession(
        latest.copyWith(
          interpretation: content.fullInterpretation,
          interpretationResultMode: mode,
          interpretationSource: content.sourceAttributionKnown
              ? content.interpretationSource.name
              : latest.interpretationSource,
          interpretationDeliveryKind: content.deliveryKind.name,
          interpretationLocale: latest.interpretationLocale ?? OraclyL10n.code,
        ),
      );
    }
    // Paid content is persisted before UI gates — navigation must not drop it.
    if (!mounted || token != _loadToken) return;
    final modeOverride =
        TarotSessionInterpretationReplay.hasPersistedBody(
          reading.session ?? latest,
        )
        ? TarotSessionInterpretationReplay.resultModeOf(
            reading.session ?? latest,
          )
        : null;
    setState(() {
      _contentData = content;
      _modeOverride = modeOverride;
      _loadError = null;
      _loading = false;
    });
    if (!premiumActive && passAvailable) {
      // A pass was used server-side: show the new count on the next entry.
      unawaited(passStatus.refresh());
    }
    if (content.isSafetyResponse) {
      // Safety is help, not a completed Tarot ceremony.
      _intro.value = 1;
      _content.value = 1;
    } else {
      OraclyFeedbackGate.playCue(OraclySoundCue.journeyComplete);
      _startRevealSequence();
    }
    // Safety responses are visible help only — never auto-journal as a reading.
    if (content.isJournalEligible) {
      _persistToJournal();
    }
  }

  void _startRevealSequence() {
    if (!mounted) return;
    if (OraclyReducedMotion.of(context)) {
      _intro.value = 1;
      _content.value = 1;
      return;
    }

    void startContentReveal() {
      if (!mounted) return;
      if (_content.status == AnimationStatus.completed) return;
      if (_content.status != AnimationStatus.forward) {
        _content.forward(from: 0);
      }
    }

    if (_intro.status == AnimationStatus.completed) {
      startContentReveal();
      return;
    }

    _intro.forward(from: 0).whenComplete(startContentReveal);

    // Safety net: intro is ~1s — ensure section reveal cannot stall silently.
    Future<void>.delayed(const Duration(milliseconds: 1200), () {
      if (!mounted) return;
      if (_content.value < 0.01) {
        assert(() {
          debugPrint(
            '[ReadingScreen] Section reveal did not start; forcing content animation.',
          );
          return true;
        }());
        startContentReveal();
      }
    });
  }

  @override
  void dispose() {
    _intro.dispose();
    _content.dispose();
    _exit.dispose();
    _ambient.dispose();
    super.dispose();
  }

  Future<void> _newReading() async {
    if (_exiting) return;
    setState(() => _exiting = true);
    await _exit.forward();
    if (!mounted) return;
    TarotScope.of(context).reading.resetSession();
    Navigator.of(context).popUntil((route) => route.isFirst);
  }

  /// Auto-saves the reading to History/Journal. Idempotent: [saveFromSession]
  /// always persists under the stable session id, so a retry after a
  /// failure (or a duplicate call) upserts the same entry rather than
  /// creating a copy. Concurrent auto-save + manual Save coalesce through
  /// [_journalGate] so side-effects run once. Every failure is caught here —
  /// this method is called unawaited from the load path, so an uncaught
  /// exception would otherwise escape into the global error zone while the
  /// reading still looks saved to the user.
  Future<void> _persistToJournal({bool offerNote = false}) async {
    await _journalGate.run(
      body: _persistToJournalBody,
      offerNote: offerNote,
      onOfferNote: _offerPersonalNote,
    );
  }

  /// Durable commit point: history (inside saveFromSession, via
  /// ReadingService.saveReading -> HistoryRepository.saveReading) and the
  /// exactly-once reading count (ReadingService -> recordReadingCompletion)
  /// are the CORE persistence — required before this can report success.
  /// Version seeding is bundled into that same core requirement: it is
  /// cheap, purely local, and idempotent by rootId (ReadingVersionService
  /// .seedOriginal no-ops if a group already exists), so retrying it
  /// together with the save is free and a reading is never marked "saved"
  /// while its version history is missing.
  ///
  /// [_journalGate.completed] is set ONLY after every one of those calls
  /// has returned successfully — never before. Everything below that line
  /// (analytics, cache invalidation) is best-effort and wrapped so it can
  /// never turn an already-durable save into a user-visible failure or
  /// re-arm the "save failed, tap Retry" banner for work that has nothing
  /// left to retry.
  Future<void> _persistToJournalBody() {
    return OwnerHistoryScope.bind(
      ownerId: _ownerAtLoad,
      epoch: _epochAtLoad,
      body: _persistJournalForOwner,
    );
  }

  Future<void> _persistJournalForOwner() async {
    if (_journalGate.completed) return;
    final reading = TarotScope.of(context).reading;
    final session = reading.session;
    final content = _contentData;
    if (session == null || content == null) return;
    // Defensive: safety delivery must never become a ReadingModel / memory source.
    if (!content.isJournalEligible) return;

    ReadingSession completed;
    ReadingModel? saved;
    try {
      completed = session.status == ReadingSessionStatus.completed
          ? session
          : await reading.completeSession();
      saved = await ref
          .read(readingServiceProvider)
          .saveFromSession(
            session: completed,
            aiSummary: content.fullInterpretation ?? content.generalMeaning,
            resultMode:
                completed.interpretationResultMode ??
                ReadingResultModeResolver.of(completed.spread).name,
            interpretationSource: content.interpretationSource.name,
            deliveryKind: content.deliveryKind.name,
          );
      if (saved != null) {
        await ref
            .read(readingVersionServiceProvider)
            .seedOriginal(
              rootId: saved.id,
              kind: ReadingVersionKind.tarot,
              data: ReadingVersionPayload.tarot(saved.aiSummary),
            );
      }
    } on OwnerHistoryRejected {
      return;
    } catch (e) {
      debugPrint('[ReadingScreen] journal persist failed: $e');
      if (!mounted) return;
      setState(() => _journalPersistFailed = true);
      _showJournalPersistFailedFeedback();
      return;
    }

    // Every core step above succeeded — this reading IS durably saved.
    _journalGate.completed = true;
    _savedReadingId = saved?.id;
    if (mounted && _journalPersistFailed) {
      setState(() => _journalPersistFailed = false);
    }

    // Best-effort only from here — none of this may flip
    // _journalPersistFailed; the durable save above already succeeded.
    try {
      ref
          .read(analyticsServiceProvider)
          .logReadingCompleted(spreadType: completed.spread.name);
    } catch (e) {
      debugPrint('[ReadingScreen] analytics (best-effort) failed: $e');
    }
    try {
      ref.invalidate(readingHistoryProvider);
      // A saved reading means this is no longer the user's first session --
      // without this, the Soulmate prerequisite gate (isFirstSessionProvider)
      // keeps its stale cached value and never lets Soulmate unlock after a
      // real completed daily-card reading.
      ref.invalidate(isFirstSessionProvider);
      PersonalDiscoveryRefresh.invalidate(ref);
    } catch (e) {
      debugPrint('[ReadingScreen] cache invalidation (best-effort) failed: $e');
    }
  }

  void _showJournalPersistFailedFeedback() {
    if (!mounted) return;
    OraclySnackBar.error(
      context,
      ResilienceCopy.readingSaveFailed,
      action: SnackBarAction(
        label: ResilienceCopy.retryAction,
        textColor: AppColors.goldLight,
        onPressed: () {
          // ignore: unawaited_futures
          _persistToJournal();
        },
      ),
    );
  }

  Future<void> _offerPersonalNote() async {
    if (!mounted || _savedReadingId == null) return;
    final content = _contentData;
    final note = await showReadingJournalNoteSheet(
      context: context,
      cardName: content?.cardName ?? '',
    );
    if (note == null || note.isEmpty) return;
    await ref
        .read(readingServiceProvider)
        .updatePersonalNote(readingId: _savedReadingId!, note: note);
    ref.invalidate(readingHistoryProvider);
    PersonalDiscoveryRefresh.invalidate(ref);
  }

  Future<void> _saveReading() async {
    if (_contentData?.isJournalEligible != true) return;
    await _persistToJournal(offerNote: true);
    if (!mounted || !_journalGate.completed) return;
    OraclySnackBar.success(context, SessionEndingCopy.saveConfirmation);
  }

  FavoriteMoment? _tarotMomentDraft() {
    final session = TarotScope.of(context).reading.session;
    final content = _contentData;
    if (session == null || content == null || !content.isJournalEligible) {
      return null;
    }
    final card = ReadingPremiumUtils.primaryCard(content);
    final primary = content.drawnCards.isEmpty
        ? null
        : content.drawnCards.first;
    return FavoriteMomentFactory.tarotLive(
      sessionId: session.id,
      at: session.completedAt ?? DateTime.now(),
      cardName: content.cardName,
      cardAsset: card?.image ?? content.imageAsset,
      insight: content.fullInterpretation ?? content.generalMeaning,
      isReversed: primary?.isReversed ?? false,
    );
  }

  Future<FavoriteMoment?> _prepareTarotMoment() async {
    await _persistToJournal();
    final id = _savedReadingId;
    if (id == null) return _tarotMomentDraft();
    final readings = ref.read(readingHistoryProvider).valueOrNull ?? const [];
    for (final reading in readings) {
      if (reading.id == id) return FavoriteMomentFactory.tarot(reading);
    }
    return _tarotMomentDraft();
  }

  Future<bool> _reinterpretWithoutCharge() async {
    if (_contentData?.isSafetyResponse == true) return false;

    final reading = TarotScope.of(context).reading;
    final session = reading.session;
    if (session == null) throw StateError('no session');
    setState(() => _loading = true);
    try {
      final content = await reading.resolveInterpretationContent(
        forceRefresh: true,
      );
      if (!mounted) return false;

      // Safety is help, not a Tarot revision — never persist or version it.
      if (content.isSafetyResponse) {
        setState(() {
          _contentData = content;
          _loading = false;
        });
        return false;
      }

      final summary = content.fullInterpretation ?? content.generalMeaning;
      final savedId = _savedReadingId;
      var changed = true;
      if (savedId != null) {
        final result = await ref
            .read(readingVersionServiceProvider)
            .tryAppendRevision(
              rootId: savedId,
              kind: ReadingVersionKind.tarot,
              data: ReadingVersionPayload.tarot(summary),
            );
        if (!mounted) return false;
        changed = result.added;
        if (!changed) {
          setState(() => _loading = false);
          return false;
        }
        final readings = await ref
            .read(historyRepositoryProvider)
            .getReadings();
        if (!mounted) return false;
        for (final item in readings) {
          if (item.id == savedId || item.sessionId == savedId) {
            await ref
                .read(historyRepositoryProvider)
                .saveReading(item.copyWith(aiSummary: summary));
            break;
          }
        }
        _versionReloadToken++;
        ref.invalidate(readingHistoryProvider);
        PersonalDiscoveryRefresh.invalidate(ref);
      }
      await reading.updateSession(
        (reading.session ?? session).copyWith(interpretation: summary),
      );
      if (!mounted) return false;
      final restored = reading.session ?? session;
      setState(() {
        _contentData = content;
        _modeOverride = TarotSessionInterpretationReplay.resultModeOf(restored);
        _loading = false;
      });
      _content.value = 1;
      return changed;
    } catch (_) {
      if (mounted) setState(() => _loading = false);
      rethrow;
    }
  }

  void _applyTarotVersion(ReadingVersionGroup group) {
    final entry = group.activeEntry;
    final base = _contentData;
    if (entry == null || base == null) return;
    setState(() {
      _contentData = tarotContentWithSummary(
        base,
        ReadingVersionPayload.tarotSummary(entry.data),
      );
    });
  }

  void _openOracleConversation() {
    final reading = TarotScope.of(context).reading;
    final session = reading.session;
    final content = _contentData;
    if (session == null || content == null || content.isSafetyResponse) return;

    openOracleConversation(
      context,
      readingContext: OracleReadingContext.fromSession(
        session: session,
        content: content,
      ),
    );
  }

  double _panelOpacityFor(double sectionMaster) {
    return Curves.easeOutCubic.transform(
      (sectionMaster / 0.12).clamp(0.0, 1.0),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return Scaffold(
        backgroundColor: AppColors.background,
        body: TarotLoading(message: TarotPolishCopy.interpreting),
      );
    }

    if (_contentData == null) {
      final session = TarotScope.of(context).reading.session;
      // A Deep Tarot reading without active Premium says so (never a Gem
      // message — nothing is priced in Gems any more).
      final needsPremium = session != null &&
          TarotEconomy.requiresPremium(session.spread) &&
          !PremiumAccess.isActive(context) &&
          !ref.read(deepTarotPassStatusProvider).hasPass;
      return Scaffold(
        backgroundColor: AppColors.background,
        body: TarotErrorState(
          message: needsPremium
              ? PremiumCopy.accessRequired
              : (_loadError ?? TarotPolishCopy.interpretFailed),
          onRetry: () {
            setState(() {
              _loading = true;
              _loadError = null;
            });
            _loadReading();
          },
        ),
      );
    }

    final contentData = _contentData!;
    final session = TarotScope.of(context).reading.session;
    final card = ReadingPremiumUtils.primaryCard(contentData);
    final elementTheme = ReadingElementTheme.fromCard(card);

    return QualityLoopGate(
      feature: QualityFeature.tarot,
      child: PopScope(
        canPop: true,
        child: Scaffold(
          backgroundColor: AppColors.background,
          body: Stack(
            fit: StackFit.expand,
            children: [
              AnimatedBuilder(
                animation: _ambient,
                builder: (context, _) {
                  final ambientT = _ambient.value;
                  final livingIntensity =
                      0.62 +
                      _content.value * 0.08 +
                      TarotEmotionalRhythm.peakPulse(
                            _content.value,
                            centre: 0.08,
                            width: 0.10,
                          ) *
                          0.12;

                  return Stack(
                    fit: StackFit.expand,
                    children: [
                      Positioned.fill(
                        child: ReadingBackground(
                          fogIntensity: livingIntensity,
                          phase: ambientT,
                        ),
                      ),
                      ReadingElementGlow(
                        theme: elementTheme,
                        phase: ambientT,
                        intensity: _panelOpacityFor(_content.value) * 0.82,
                      ),
                    ],
                  );
                },
              ),
              AnimatedBuilder(
                animation: _intro,
                builder: (context, child) {
                  final introOpacity = ReadingIntroTimeline.introOpacity(
                    _intro.value,
                  );
                  final cardLift = ReadingIntroTimeline.cardLift(_intro.value);
                  final showIntro = introOpacity > 0.01;
                  return Stack(
                    fit: StackFit.expand,
                    children: [
                      if (showIntro)
                        SafeArea(
                          child: ReadingIntroPhase(
                            content: contentData,
                            progress: introOpacity,
                            cardLift: cardLift,
                          ),
                        ),
                      child!,
                    ],
                  );
                },
                child: SafeArea(
                  child: Column(
                    children: [
                      AnimatedBuilder(
                        animation: Listenable.merge([_intro, _content]),
                        builder: (context, _) {
                          final introOpacity =
                              ReadingIntroTimeline.introOpacity(_intro.value);
                          final showIntro = introOpacity > 0.01;
                          final sectionMaster = _content.value;
                          if (!showIntro || sectionMaster > 0.05) {
                            return SizedBox(height: AppSpacing.xl);
                          }
                          return const SizedBox.shrink();
                        },
                      ),
                      Expanded(
                        child: AnimatedBuilder(
                          animation: _intro,
                          builder: (context, child) {
                            final showIntro =
                                ReadingIntroTimeline.introOpacity(
                                  _intro.value,
                                ) >
                                0.01;
                            return ReadingPremiumScrollView(
                              kicker:
                                  contentData.spreadLabel ??
                                  contentData.cardName,
                              padding: EdgeInsets.only(
                                top: showIntro ? 0 : AppSpacing.md,
                                bottom: AppLayout.contentBottomBreath,
                              ),
                              child: child!,
                            );
                          },
                          child: Align(
                            alignment: Alignment.topCenter,
                            child: ConstrainedBox(
                              constraints: const BoxConstraints(
                                maxWidth: TarotTokens.maxContentWidth,
                              ),
                              child: AnimatedBuilder(
                                animation: Listenable.merge([_content, _exit]),
                                builder: (context, _) {
                                  final sectionMaster = _content.value;
                                  final exitProgress = _exit.value;
                                  final draft = _tarotMomentDraft();
                                  return Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      ReadingPremiumBody(
                                        content: contentData,
                                        spread: session?.spread,
                                        modeOverride: _modeOverride,
                                        sectionMaster: sectionMaster,
                                        panelOpacity: _panelOpacityFor(
                                          sectionMaster,
                                        ),
                                        ambientPhase: _ambient.value,
                                        exitProgress: exitProgress,
                                      ),
                                      ReadingFooterActions(
                                        progress: readingFooterProgress(
                                          sectionMaster,
                                        ),
                                        exitProgress: exitProgress,
                                        onNewReading: _exiting
                                            ? null
                                            : _newReading,
                                        onSave:
                                            contentData.isJournalEligible &&
                                                !_journalGate.completed
                                            ? _saveReading
                                            : null,
                                        onAskOracle:
                                            contentData.isSafetyResponse
                                            ? null
                                            : _openOracleConversation,
                                        onAddReflection:
                                            contentData.isJournalEligible &&
                                                _journalGate.completed
                                            ? _offerPersonalNote
                                            : null,
                                        shareDiscovery:
                                            contentData.isSafetyResponse
                                            ? null
                                            : DiscoveryShareBuilder.tarot(
                                                theme:
                                                    contentData.spreadLabel ??
                                                    contentData.readingTheme,
                                                cardName: contentData.cardName,
                                                cardAsset:
                                                    contentData.imageAsset,
                                                isReversed:
                                                    contentData
                                                        .drawnCards
                                                        .isEmpty
                                                    ? false
                                                    : contentData
                                                          .drawnCards
                                                          .first
                                                          .isReversed,
                                              ),
                                      ),
                                      if (draft != null && sectionMaster > 0.45)
                                        SaveFavoriteMomentLink(
                                          draft: draft,
                                          prepare: _prepareTarotMoment,
                                        ),
                                      if (_savedReadingId != null &&
                                          sectionMaster > 0.45)
                                        ReadingVersionHost(
                                          rootId: _savedReadingId!,
                                          kind: ReadingVersionKind.tarot,
                                          reloadToken: _versionReloadToken,
                                          onSelect: _applyTarotVersion,
                                        ),
                                      TarotReadingQualityActionsSlot(
                                        content: contentData,
                                        sectionMaster: sectionMaster,
                                        retry: _reinterpretWithoutCharge,
                                      ),
                                      SizedBox(
                                        height: AppLayout.scrollBottomInset(
                                          context,
                                        ),
                                      ),
                                    ],
                                  );
                                },
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Quality/retry slot for a finished Tarot reading — hidden for safety.
class TarotReadingQualityActionsSlot extends StatelessWidget {
  const TarotReadingQualityActionsSlot({
    super.key,
    required this.content,
    required this.sectionMaster,
    required this.retry,
  });

  final AiReadingContent content;
  final double sectionMaster;
  final Future<bool> Function() retry;

  @override
  Widget build(BuildContext context) {
    if (sectionMaster <= 0.45 || content.isSafetyResponse) {
      return const SizedBox.shrink();
    }
    return ReadingQualityActions(
      feature: QualityFeature.tarot,
      retry: retry,
      selectedContent:
          [
                content.fullInterpretation,
                content.generalMeaning,
                content.love,
                content.career,
                content.money,
                content.spiritualGuidance,
                content.dailyAdvice,
                content.closingMessage,
              ]
              .whereType<String>()
              .where((part) => part.trim().isNotEmpty)
              .join('\n\n'),
    );
  }
}

/// Smooth transition from card reveal into AI reading.
Route<T> readingRitualRoute<T>({
  required Widget page,
  RouteSettings? settings,
}) {
  return tarotRitualDepthHandoffRoute<T>(
    page: page,
    settings: settings,
    duration: TarotTokens.ritualReadingHandoff,
  );
}
