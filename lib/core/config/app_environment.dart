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

  static AppEnvironment fromString(String? value) {
    return switch (value?.toLowerCase().trim()) {
      'internal' || 'staging' || 'stage' => AppEnvironment.staging,
      'production' || 'prod' => AppEnvironment.production,
      'qa' || 'play-qa' => AppEnvironment.qa,
      _ => AppEnvironment.development,
    };
  }
}
