// Hides secrets in log lines: credentials, nonces, signatures, salts and addresses.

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
  'LocalAddr',
  'Info',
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

export function redact(text: string): string {
  return text
    .replace(relayPath, '$1<redacted>')
    .replace(attr, '$1$2<redacted>$3')
    .replace(xml, (_m, k: string) => `<${k}><redacted></${k}>`)
    .replace(json, '$1<redacted>$2');
}
