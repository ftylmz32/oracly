/// OR-1130 — Deployment environment identifiers.
library;

enum AppEnvironment {
  development,
  staging,
  production,
  qa;

  bool get isDevelopment => this == AppEnvironment.development;
  bool get isStaging => this == AppEnvironment.staging;
  bool get isProduction => this == AppEnvironment.production;
  bool get isPlayQa => this == AppEnvironment.qa;

  /// Raw `APP_ENV` spellings this enum knows by name. Anything else (missing,
  /// blank, typo) only falls through to [development] in [fromString] and
  /// is refused by the release startup gate (D-199).
  static const knownRawValues = {
    'internal',
    'staging',
    'stage',
    'production',
    'prod',
    'qa',
    'play-qa',
    'development',
    'local',
  };

  static bool isKnownRaw(String? value) =>
      knownRawValues.contains(value?.toLowerCase().trim());

  static AppEnvironment fromString(String? value) {
    return switch (value?.toLowerCase().trim()) {
      'internal' || 'staging' || 'stage' => AppEnvironment.staging,
      'production' || 'prod' => AppEnvironment.production,
      'qa' || 'play-qa' => AppEnvironment.qa,
      _ => AppEnvironment.development,
    };
  }
}
