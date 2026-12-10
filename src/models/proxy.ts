const HOST_REGEX =
  /^[\w-]+(\.[\w-]+)*$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9a-fA-F:.]+\]$/;
const PORT_REGEX = /^[0-9]+$/;

// Characters that would end the credentials early inside a URL. `%` is left
// alone, so credentials that are already percent-encoded stay as they are.
const escapeCredential = (value: string) =>
  value.replace(
    /[@/?#[\] ]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );

// Splits "host:port[:user:pass]". The host may be an IPv6 address in brackets.
function splitAddress(input: string): string[] {
  if (input[0] !== '[') return input.split(':');
  const end = input.indexOf(']');
  if (end === -1) throw new Error(`Invalid host: "${input}"`);
  const rest = input.slice(end + 1);
  return [input.slice(0, end + 1), ...(rest ? rest.slice(1).split(':') : [])];
}

export default function formatProxyString(
  input: string,
  protocolOverride?: string,
): string {
  let protocol = protocolOverride ?? 'http';
  const protoSep = input.indexOf('://');
  if (protoSep > 0) {
    protocol = protocolOverride ?? input.slice(0, protoSep);
    input = input.slice(protoSep + 3);
  }

  // The last "@" separates the credentials: a password may contain one, a
  // host cannot.
  let creds: string | null = null;
  const atIdx = input.lastIndexOf('@');
  if (atIdx > -1) {
    creds = input.slice(0, atIdx);
    input = input.slice(atIdx + 1);
  }

  const parts = splitAddress(input);
  let host: string;
  let port: string;
  let user: string | undefined;
  let pass: string | undefined;

  if (creds !== null) {
    // "user:pass", "user:" or just "user".
    const sep = creds.indexOf(':');
    user = sep === -1 ? creds : creds.slice(0, sep);
    pass = sep === -1 ? undefined : creds.slice(sep + 1);
    if (!user) throw new Error(`Invalid credentials: "${creds}"`);
    if (parts.length !== 2)
      throw new Error(`Invalid proxy format: expected host:port after "@"`);
    [host, port] = parts;
  } else if (parts.length === 2) {
    [host, port] = parts;
  } else if (parts.length >= 4) {
    [host, port, user] = parts;
    pass = parts.slice(3).join(':');
    if (!user || !pass) throw new Error(`Invalid credentials in "${input}"`);
  } else {
    throw new Error(
      `Bad proxy format: "${input}". ` +
        `Use "ip:port", "ip:port:user:pass", or "user:pass@ip:port".`,
    );
  }

  if (!HOST_REGEX.test(host)) throw new Error(`Invalid host: "${host}"`);
  const portNum = +port;
  if (!PORT_REGEX.test(port) || portNum < 1 || portNum > 65535)
    throw new Error(`Invalid port: "${port}"`);

  let auth = '';
  if (user) {
    auth = escapeCredential(user);
    if (pass !== undefined) auth += ':' + escapeCredential(pass);
    auth += '@';
  }
  return `${protocol}://${auth}${host}:${port}`;
}
