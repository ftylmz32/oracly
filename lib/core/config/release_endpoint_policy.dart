/// Shared HTTPS / anti-localhost policy for release-locked client endpoints.
library;

abstract final class ReleaseEndpointPolicy {
  ReleaseEndpointPolicy._();

  static bool rejectsDeveloperNetworking({
    required bool isDevelopment,
    required bool releaseLocked,
  }) =>
      releaseLocked || !isDevelopment;

  /// localhost names, 127/8, 0/8, `::1`, `::` and IPv4 inside IPv6.
  static bool isLoopbackUrl(String? raw) {
    final host = _bareHost(raw);
    if (host == null || host.isEmpty) return false;
    if (host == 'localhost' || host.endsWith('.localhost')) return true;
    final v4 = _ipv4Of(host) ?? _embeddedIpv4(_ipv6Of(host));
    return v4 != null && (v4 >> 24 == 127 || v4 >> 24 == 0);
  }

  /// Loopback, `.local`, RFC 1918, link-local, ULA, and numeric-looking
  /// hosts that do not parse (fail closed).
  static bool isPrivateOrLanUrl(String? raw) {
    final host = _bareHost(raw);
    if (host == null || host.isEmpty) return false;
    if (isLoopbackUrl(raw)) return true;
    if (host == 'local' || host.endsWith('.local')) return true;
    final v6 = _ipv6Of(host);
    final v4 = _ipv4Of(host) ?? _embeddedIpv4(v6);
    if (v4 != null) {
      final a = v4 >> 24, b = (v4 >> 16) & 0xff;
      return a == 10 ||
          (a == 172 && b >= 16 && b <= 31) ||
          (a == 192 && b == 168) ||
          (a == 169 && b == 254);
    }
    if (v6 != null) {
      return v6[0] & 0xfe00 == 0xfc00 || v6[0] & 0xffc0 == 0xfe80;
    }
    return host.contains(':') || RegExp(r'(^|\.)(0x|\d)[^.]*$').hasMatch(host);
  }

  static bool isHttpsUrl(String? raw) {
    final trimmed = raw?.trim() ?? '';
    if (trimmed.isEmpty) return false;
    try {
      return Uri.parse(trimmed).scheme.toLowerCase() == 'https';
    } catch (_) {
      return trimmed.toLowerCase().startsWith('https://');
    }
  }

  /// Permanent 0% iOS revision. The stable service host has no consent record.
  static const iosReleaseHost = 'ios---oracly-api-uya7zqzwra-ew.a.run.app';
  static const stableServiceHost = 'oracly-api-uya7zqzwra-ew.a.run.app';

  static bool isRejectedReleaseHost(String? host) {
    if (host == null || host.isEmpty) return true;
    if (host.contains('qa') || host.contains('staging')) return true;
    if (host == stableServiceHost) return true;
    if (host.contains('---')) return host != iosReleaseHost;
    return false;
  }

  /// Empty / developer-only / non-HTTPS (when locked) → null (fail closed).
  static String? sanitize({
    required String? raw,
    required bool isDevelopment,
    required bool releaseLocked,
  }) {
    final trimmed = raw?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    final locked = rejectsDeveloperNetworking(
      isDevelopment: isDevelopment,
      releaseLocked: releaseLocked,
    );
    if (!locked) return trimmed;
    if (!_isPublicDnsName(_hostOf(trimmed))) return null;
    if (isRejectedReleaseHost(_hostOf(trimmed))) return null;
    if (isLoopbackUrl(trimmed)) return null;
    if (isPrivateOrLanUrl(trimmed)) return null;
    if (!isHttpsUrl(trimmed)) return null;
    if (trimmed.toLowerCase().contains('replace_with') ||
        trimmed.toLowerCase().contains('placeholder')) {
      return null;
    }
    return trimmed;
  }

  /// Uri.parse percent-encodes template hosts such as `<REQUIRED_REAL_HOST>`
  /// instead of throwing, so only a dotted DNS name counts as public.
  static bool _isPublicDnsName(String? host) =>
      host != null &&
      RegExp(r'^[a-z0-9-]+(\.[a-z0-9-]+)+$').hasMatch(host);

  /// Lower-case, trimmed host as Uri reports it (trailing dots kept).
  static String? _hostOf(String? raw) {
    final trimmed = raw?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    try {
      return Uri.parse(trimmed).host.trim().toLowerCase();
    } catch (_) {
      return null;
    }
  }

  /// [_hostOf] without brackets, IPv6 zone id or trailing dots.
  static String? _bareHost(String? raw) => _hostOf(raw)
      ?.replaceAll(RegExp(r'^\[|\]$'), '')
      .replaceAll(RegExp(r'%.*$'), '')
      .replaceAll(RegExp(r'\.+$'), '');

  /// inet_aton: 1–4 parts, decimal / `0x` hex / leading-zero octal.
  static int? _ipv4Of(String host) {
    final parts = host.split('.');
    if (parts.length > 4) return null;
    final m = RegExp(r'^(?:0x([0-9a-f]*)|0([0-7]*)|([1-9]\d*))$');
    var value = 0;
    for (var i = 0; i < parts.length; i++) {
      final g = m.firstMatch(parts[i]);
      if (g == null) return null;
      final n = g[1] != null
          ? (g[1]!.isEmpty ? 0 : int.tryParse(g[1]!, radix: 16))
          : g[2] != null
              ? (g[2]!.isEmpty ? 0 : int.tryParse(g[2]!, radix: 8))
              : int.tryParse(g[3]!);
      final bits = i == parts.length - 1 ? 32 - 8 * i : 8;
      if (n == null || n < 0 || n >= 1 << bits) return null;
      value |= i == parts.length - 1 ? n : n << (24 - 8 * i);
    }
    return value;
  }

  /// Eight 16-bit groups, or null when [host] is not an IPv6 literal.
  static List<int>? _ipv6Of(String host) {
    if (!host.contains(':')) return null;
    final halves = host.split('::');
    if (halves.length > 2) return null;
    List<int>? groups(String s) {
      final out = <int>[];
      final parts = s.isEmpty ? const <String>[] : s.split(':');
      for (var i = 0; i < parts.length; i++) {
        final v4 = i == parts.length - 1 && parts[i].contains('.')
            ? _ipv4Of(parts[i])
            : null;
        if (v4 != null) {
          out..add(v4 >> 16)..add(v4 & 0xffff);
        } else if (RegExp(r'^[0-9a-f]{1,4}$').hasMatch(parts[i])) {
          out.add(int.parse(parts[i], radix: 16));
        } else {
          return null;
        }
      }
      return out;
    }
    final head = groups(halves[0]);
    final tail = halves.length == 2 ? groups(halves[1]) : const <int>[];
    if (head == null || tail == null) return null;
    final fill = 8 - head.length - tail.length;
    if (halves.length == 2 ? fill < 1 : fill != 0) return null;
    return [...head, ...List.filled(fill, 0), ...tail];
  }

  /// IPv4 carried by `::a.b.c.d` / `::ffff:a.b.c.d` (also covers `::1`, `::`).
  static int? _embeddedIpv4(List<int>? g) =>
      g != null && g.take(5).every((x) => x == 0) && (g[5] == 0 || g[5] == 0xffff)
          ? (g[6] << 16) | g[7]
          : null;
}