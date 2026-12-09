/// D-200 — POSITIVE allowlist of local development backends on which a
/// debug development build may run an in-app account deletion.
///
/// Deliberately not ReleaseEndpointPolicy.isPrivateOrLanUrl: that helper is
/// a rejection test and fails closed by answering "private" for anything it
/// cannot parse, for `.local`, link-local and any host containing ':'.
/// Here only exact, literal shapes pass:
///  * `localhost`, IPv6 loopback `::1`, IPv4 loopback 127.0.0.0/8;
///  * RFC 1918 IPv4 literals 10/8 (incl. the Android emulator 10.0.2.2),
///    172.16/12 and 192.168/16.
/// Everything else (DNS names, `.local`, 169.254/16, other IPv6, octal /
/// hex / short IPv4 spellings, unparsable input) is refused.
library;

abstract final class DevBackendAllowlist {
  DevBackendAllowlist._();

  static final _octet = RegExp(r'^(0|[1-9][0-9]{0,2})$');

  static bool allows(String? rawUrl) {
    final raw = rawUrl?.trim() ?? '';
    if (raw.isEmpty) return false;
    final uri = Uri.tryParse(raw);
    if (uri == null) return false;
    final scheme = uri.scheme.toLowerCase();
    if (scheme != 'http' && scheme != 'https') return false;
    if (uri.userInfo.isNotEmpty) return false;
    final host = uri.host.toLowerCase();
    if (host == 'localhost' || host == '::1') return true;
    final ip = _ipv4(host);
    if (ip == null) return false;
    final (a, b) = (ip[0], ip[1]);
    return a == 127 ||
        a == 10 ||
        (a == 172 && b >= 16 && b <= 31) ||
        (a == 192 && b == 168);
  }

  /// Strict dotted-decimal IPv4 literal (four 0–255 octets, no leading
  /// zeros), else null.
  static List<int>? _ipv4(String host) {
    final parts = host.split('.');
    if (parts.length != 4) return null;
    final out = <int>[];
    for (final part in parts) {
      if (!_octet.hasMatch(part)) return null;
      final value = int.parse(part);
      if (value > 255) return null;
      out.add(value);
    }
    return out;
  }
}
