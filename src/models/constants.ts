import TTLCache from '../services/cache';
import { compareVersions } from './utils';

// Define constants for CURL options.
const CURL = {
  BASE: 'curl' as const,
  SILENT: '-s' as const,
  SHOW_ERROR: '-S' as const,
  WRITE_OUT: '-w' as const,
  INFO: '-i' as const,
  GLOBOFF: '-g' as const,
  TIMEOUT: '-m' as const,
  CONNECT_TIMEOUT: '--connect-timeout' as const,
  HTTP_VERSION: {
    3.0: '--http3' as const,
    2.0: '--http2' as const,
    1.1: '--http1.1' as const,
    '3-only': '--http3-only' as const,
  },
  INTERFACE: '--interface' as const,
  INSECURE: '--insecure' as const,
  TLSv1_0: '--tlsv1.0' as const,
  TLSv1_1: '--tlsv1.1' as const,
  TLSv1_2: '--tlsv1.2' as const,
  TLSv1_3: '--tlsv1.3' as const,
  CIPHERS: '--ciphers' as const,
  TLS_MAX: '--tls-max' as const,
  TLS13_CIPHERS: '--tls13-ciphers' as const,
  COMPRESSED: '--compressed' as const,
  PROXY: '--proxy' as const,
  FOLLOW: '--location' as const,
  MAX_REDIRS: '--max-redirs' as const,
  NO_KEEPALIVE: '--no-keepalive' as const,
  KEEPALIVE_TIME: '--keepalive-time' as const,
  KEEPALIVE_CNT: '--keepalive-cnt' as const,
  DATA_RAW: '--data-raw' as const,
  DATA_BINARY: '--data-binary' as const,
  STDIN: '@-' as const,
  MAX_FILESIZE: '--max-filesize' as const,
  SUPPRESS_CONNECT_HEADERS: '--suppress-connect-headers' as const,
  DNS_SERVERS: '--dns-servers' as const,
  DNS_RESOLVE: '--resolve' as const,
  TCP_FASTOPEN: '--tcp-fastopen' as const,
  TCP_NODELAY: '--tcp-nodelay' as const,
  USER_AGENT: '-A' as const,
  HEADER: '-H' as const,
  METHOD: '-X' as const,
  HEAD: '-I' as const,
  OUTPUT: '-o' as const,
  NEXT: '--next' as const,
  PARALLEL: '--parallel' as const,
  PARALLEL_MAX: '--parallel-max' as const,
  SSL_SESSIONS: '--ssl-sessions' as const,
  IMPERSONATE: '--impersonate' as const,
  DOH_URL: '--doh-url' as const,
  NO_SESSIONID: '--no-sessionid' as const,
};

const TLS = {
  /**
   * TLS 1.0
   */
  Version10: 0x0301,
  /**
   * TLS 1.1
   */
  Version11: 0x0302,
  /**
   * TLS 1.2
   */
  Version12: 0x0303,
  /**
   * TLS 1.3
   */
  Version13: 0x0304,
} as const;

const HTTP = {
  /** HTTP 1.1 */
  Version11: 1.1,
  /** HTTP 2.0 */
  Version20: 2.0,
  /** HTTP 3.0 */
  Version30: 3.0,
} as const;

const PROTOCOL_PORTS: Record<string, number> = {
  'http:': 80,
  'https:': 443,
  'ftp:': 21,
  'ftps:': 990,
  'sftp:': 22,
  'scp:': 22,
  'smtp:': 25,
  'smtps:': 465,
  'imap:': 143,
  'imaps:': 993,
  'pop3:': 110,
  'pop3s:': 995,
  'ldap:': 389,
  'ldaps:': 636,
  'mqtt:': 1883,
  'mqtts:': 8883,
  'telnet:': 23,
  'tftp:': 69,
  'rtsp:': 554,
  'smb:': 445,
  'dict:': 2628,
};

export type CurlSupport = {
  HTTP2: boolean;
  HTTP3: boolean;
  DNS_SERVERS: boolean;
  DNS_RESOLVE: boolean;
  TCP_FASTOPEN: boolean;
  TCP_NODELAY: boolean;
  KEEPALIVE_CNT: boolean;
  SUPPRESS_CONNECT_HEADERS: boolean;
  /** `--parallel` and the `%{exitcode}` write-out variable. */
  BATCH: boolean;
  /** `--ssl-sessions`, only in builds with the SSLS-EXPORT feature. */
  SSL_SESSIONS: boolean;
};

const probes = new Map<string, Promise<CurlSupport>>();

async function probe(exe: string): Promise<CurlSupport> {
  let output = '';
  let version = '0.0.0';
  try {
    const proc = Bun.spawn([exe, '--version'], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    output = (await new Response(proc.stdout).text()).toLowerCase();
    const match = output.match(/curl\s+(\d+\.\d+\.\d+)/);
    if (match) version = match[1];
  } catch {}

  if (version === '0.0.0') {
    console.warn(
      `⚠️ [BunCurl2] - Could not read the version of "${exe}", its features are treated as unsupported`,
    );
  }

  const atLeast = (wanted: string) => compareVersions(version, wanted) >= 0;
  return {
    HTTP2: output.includes('http2'),
    HTTP3: output.includes('http3'),
    DNS_SERVERS: output.includes('c-ares'),
    DNS_RESOLVE: atLeast('7.21.3'),
    TCP_FASTOPEN: atLeast('7.49.0'),
    TCP_NODELAY: atLeast('7.11.2'),
    KEEPALIVE_CNT: atLeast('8.9.0'),
    SUPPRESS_CONNECT_HEADERS: atLeast('7.54.0'),
    BATCH: atLeast('7.75.0'),
    SSL_SESSIONS: atLeast('8.12.0') && output.includes('ssls-export'),
  };
}

/** What a cURL binary supports. Read once per path, on its first request. */
function curlSupport(exe: string): Promise<CurlSupport> {
  let support = probes.get(exe);
  if (!support) probes.set(exe, (support = probe(exe)));
  return support;
}

const DNS_CACHE = new TTLCache<string>({ maxItems: 255 });

export { CURL, PROTOCOL_PORTS, curlSupport, TLS, HTTP, DNS_CACHE };
