/// QAP-1.1 — alternate host spellings in the shared release endpoint policy.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/release_endpoint_policy.dart';

void main() {
  String? locked(String raw) => ReleaseEndpointPolicy.sanitize(
        raw: raw,
        isDevelopment: false,
        releaseLocked: true,
      );

  test('locked sanitize rejects short and hex loopback / LAN IPv4', () {
    for (final raw in [
      'https://127.1/v1/ai/complete',
      'https://0x7f.0.0.1/v1/ai/complete',
      'https://10.1/v1/ai/complete',
      'https://oracly-api-uya7zqzwra-ew.a.run.app./v1/ai/complete',
    ]) {
      expect(locked(raw), isNull, reason: raw);
    }
  });

  test('loopback and LAN helpers understand alternate representations', () {
    for (final raw in [
      'https://127.1/',
      'https://0x7f.0.0.1/',
      'https://2130706433/',
      'https://0177.0.0.1/',
      'https://[::1]/',
      'https://[::]/',
      'https://[::ffff:127.0.0.1]/',
      'https://localhost./',
      'https://api.localhost/',
      'https://0.0.0.0/',
    ]) {
      expect(ReleaseEndpointPolicy.isLoopbackUrl(raw), isTrue, reason: raw);
    }
    for (final raw in [
      'https://10.1/',
      'https://172.16.0.1/',
      'https://0xc0.0xa8.0.1/',
      'https://169.254.1.1/',
      'https://[fd00::1]/',
      'https://[fe80::1]/',
      'https://[::ffff:192.168.1.2]/',
      'https://printer.local./',
      'https://0x7g.1/',
    ]) {
      expect(ReleaseEndpointPolicy.isPrivateOrLanUrl(raw), isTrue,
          reason: raw);
    }
    for (final raw in [
      'https://8.8.8.8/',
      'https://api.example-oracly.app/',
      'https://1password.com/',
      'https://[2001:4860::8888]/',
    ]) {
      expect(ReleaseEndpointPolicy.isLoopbackUrl(raw), isFalse, reason: raw);
      expect(ReleaseEndpointPolicy.isPrivateOrLanUrl(raw), isFalse,
          reason: raw);
    }
  });

  test('public, stable and tagged host rules are unchanged', () {
    const public = 'https://api.example-oracly.app/x';
    expect(locked(public), public);
    expect(
      locked('https://${ReleaseEndpointPolicy.stableServiceHost}/v1'),
      isNull,
    );
    const ios = 'https://${ReleaseEndpointPolicy.iosReleaseHost}/v1';
    expect(locked(ios), ios);
    expect(locked('https://abc---oracly-api-uya7zqzwra-ew.a.run.app/v1'),
        isNull);
    expect(locked('http://api.example-oracly.app/x'), isNull);
  });

  test('unlocked development still accepts local proxies', () {
    for (final raw in [
      'http://127.0.0.1:8787/v1/ai/complete',
      'http://10.0.2.2:8787/v1/ai/complete',
    ]) {
      expect(
        ReleaseEndpointPolicy.sanitize(
          raw: raw,
          isDevelopment: true,
          releaseLocked: false,
        ),
        raw,
      );
    }
  });
}
