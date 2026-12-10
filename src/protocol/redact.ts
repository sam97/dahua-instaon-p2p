// Hides secrets in log lines: credentials, nonces, signatures, salts, the device's addresses
// (every *Addr field) and most of its serial.

const SENSITIVE = [
  'PasswordDigest',
  'Nonce',
  'Created',
  'CreateDate',
  'DevAuth',
  'Username',
  'UserName',
  'Token',
  'RandSalt',
  'Info',
  // LocalAddr, PubAddr, PortMapAddr, agentAddr…: where the device (or we) can be reached
  '[A-Za-z]*Addr',
];

const keys = SENSITIVE.join('|');
// Username="x"  (WSSE header)
const attr = new RegExp(`\\b(${keys})(\\s*=\\s*")[^"]*(")`, 'gi');
// <LocalAddr>x</LocalAddr>  (XML bodies)
const xml = new RegExp(`<(${keys})>[\\s\\S]*?</\\1>`, 'gi');
// "body/LocalAddr":"x"  (flattened responses as JSON)
const json = new RegExp(`("(?:[^"\\\\]*/)?(?:${keys})"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*(")`, 'gi');

// /relay/start/{token}  (the token is in the path)
const relayPath = /(\/relay\/start\/)[^\s<"]+/g;

// /device/{SN}/…, /online/p2psrv/{SN}, /info/device/{SN}, /probe/device/{SN}
const serialPath = /(\/(?:device|p2psrv)\/)(\w{8,})/g;

// 203.0.113.7: a bare IPv4 address (loopback excepted), e.g. the device's in a timeout message
const ipv4 = /\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g;

/** First and last four characters of a serial: enough to tell devices apart in a posted log. */
export const maskSerial = (s: string) => (s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : '…');

export function redact(text: string): string {
  return text
    .replace(relayPath, '$1<redacted>')
    .replace(serialPath, (_m, prefix: string, sn: string) => prefix + maskSerial(sn))
    .replace(attr, '$1$2<redacted>$3')
    .replace(xml, (_m, k: string) => `<${k}><redacted></${k}>`)
    .replace(json, '$1<redacted>$2');
}

/**
 * For error messages and other text that reaches normal (not debug) logs: redact(), and bare
 * IPv4 addresses too, since an error doesn't say whose address it holds.
 */
export function redactError(text: string): string {
  return redact(text).replace(ipv4, '<address>');
}
