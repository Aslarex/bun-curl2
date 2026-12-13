import TTLCache from '../services/cache';
declare const CURL: {
    BASE: "curl";
    SILENT: "-s";
    SHOW_ERROR: "-S";
    WRITE_OUT: "-w";
    INFO: "-i";
    GLOBOFF: "-g";
    TIMEOUT: "-m";
    CONNECT_TIMEOUT: "--connect-timeout";
    HTTP_VERSION: {
        3: "--http3";
        2: "--http2";
        1.1: "--http1.1";
        '3-only': "--http3-only";
    };
    INTERFACE: "--interface";
    INSECURE: "--insecure";
    TLSv1_0: "--tlsv1.0";
    TLSv1_1: "--tlsv1.1";
    TLSv1_2: "--tlsv1.2";
    TLSv1_3: "--tlsv1.3";
    CIPHERS: "--ciphers";
    TLS_MAX: "--tls-max";
    TLS13_CIPHERS: "--tls13-ciphers";
    COMPRESSED: "--compressed";
    PROXY: "--proxy";
    FOLLOW: "--location";
    MAX_REDIRS: "--max-redirs";
    NO_KEEPALIVE: "--no-keepalive";
    KEEPALIVE_TIME: "--keepalive-time";
    KEEPALIVE_CNT: "--keepalive-cnt";
    DATA_RAW: "--data-raw";
    DATA_BINARY: "--data-binary";
    STDIN: "@-";
    MAX_FILESIZE: "--max-filesize";
    SUPPRESS_CONNECT_HEADERS: "--suppress-connect-headers";
    DNS_SERVERS: "--dns-servers";
    DNS_RESOLVE: "--resolve";
    TCP_FASTOPEN: "--tcp-fastopen";
    TCP_NODELAY: "--tcp-nodelay";
    USER_AGENT: "-A";
    HEADER: "-H";
    METHOD: "-X";
    HEAD: "-I";
    OUTPUT: "-o";
    NEXT: "--next";
    PARALLEL: "--parallel";
    PARALLEL_MAX: "--parallel-max";
    SSL_SESSIONS: "--ssl-sessions";
    IMPERSONATE: "--impersonate";
    DOH_URL: "--doh-url";
    NO_SESSIONID: "--no-sessionid";
};
declare const TLS: {
    /**
     * TLS 1.0
     */
    readonly Version10: 769;
    /**
     * TLS 1.1
     */
    readonly Version11: 770;
    /**
     * TLS 1.2
     */
    readonly Version12: 771;
    /**
     * TLS 1.3
     */
    readonly Version13: 772;
};
declare const HTTP: {
    /** HTTP 1.1 */
    readonly Version11: 1.1;
    /** HTTP 2.0 */
    readonly Version20: 2;
    /** HTTP 3.0 */
    readonly Version30: 3;
};
declare const PROTOCOL_PORTS: Record<string, number>;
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
/** What a cURL binary supports. Read once per path, on its first request. */
declare function curlSupport(exe: string): Promise<CurlSupport>;
declare const DNS_CACHE: TTLCache<string>;
export { CURL, PROTOCOL_PORTS, curlSupport, TLS, HTTP, DNS_CACHE };
