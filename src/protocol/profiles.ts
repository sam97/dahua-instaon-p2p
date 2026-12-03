// Cloud profiles: the P2P clouds that Dahua-firmware devices register with.
//
// Every cloud speaks the same DH-HTTP protocol, but rebranded ones differ in
// small ways: the method prefix (DHGET / NFGET), a few extra headers, how the
// WSSE timestamp is written, and the client identity that signs requests.

export type WsseTimeStyle = 'utc' | 'local-offset';

export interface ClientCredentials {
  username: string;
  userkey: string;
}

export interface CloudProfile {
  name: string;
  /** Main server, "host:port". */
  server: string;
  /** "DH" gives DHGET/DHPOST, "NF" gives NFGET/NFPOST. */
  methodPrefix: string;
  /** Extra request headers, sent in this order before CSeq. */
  headers: Record<string, string>;
  /** "utc": 2026-12-01T10:00:00Z. "local-offset": 2026-12-01T15:30:00+05:30. */
  wsseTime: WsseTimeStyle;
  /** Adds `Content-Type:` and `Content-Length:` headers to requests with a body. */
  contentHeaders: boolean;
  /** Client identity that signs every request (WSSE). */
  client: ClientCredentials;
  /** How long to listen for the device's hole-punch replies in direct mode (ms). */
  handshakeWindowMs: number;
}

export type ProfileName = 'easy4ip' | 'instaon';

/** Thrown when a profile needs client credentials that were not given. */
export class MissingClientCredentials extends Error {
  constructor(profile: string, envUser: string, envKey: string) {
    super(
      `the "${profile}" profile needs your cloud client username and key: please pass ` +
        `client: { username, userkey }, or set ${envUser} and ${envKey}`,
    );
  }
}

/** Easy4ip: Dahua, Intelbras Mibo, Imou. Client identity shared by every Dahua client. */
const EASY4IP: CloudProfile = {
  name: 'easy4ip',
  server: 'www.easy4ipcloud.com:8800',
  methodPrefix: 'DH',
  headers: {},
  wsseTime: 'utc',
  contentHeaders: false,
  client: { username: 'cba1b29e32cb17aa46b8ff9e73c7f40b', userkey: '996103384cdf19179e19243e959bbf8b' },
  handshakeWindowMs: 5000,
};

/**
 * InstaOn: CP Plus. The client username and key are not included: users supply
 * their own, through options or INSTAON_CLIENT_USERNAME / INSTAON_CLIENT_USERKEY.
 */
const INSTAON: Omit<CloudProfile, 'client'> = {
  name: 'instaon',
  server: 'instaonserver.com:8800',
  methodPrefix: 'NF',
  headers: { 'X-Version': '6.7.15', 'X-Sversion': '1.1.0', 'X-ToUType': 'Client/KVMSProLite_Win' },
  wsseTime: 'local-offset',
  contentHeaders: true,
  handshakeWindowMs: 5000,
};

export interface ResolveProfileOptions {
  /** Overrides the profile's client identity (required for instaon). */
  client?: Partial<ClientCredentials>;
  /** Overrides the main server ("host:port"). */
  server?: string;
  env?: NodeJS.ProcessEnv;
}

/** Turns a profile name (or a custom profile) into a complete profile. */
export function resolveProfile(
  profile: ProfileName | CloudProfile = 'easy4ip',
  opts: ResolveProfileOptions = {},
): CloudProfile {
  const env = opts.env ?? process.env;
  let p: CloudProfile;
  if (typeof profile === 'object') {
    p = { ...profile, headers: { ...profile.headers }, client: { ...profile.client } };
  } else if (profile === 'easy4ip') {
    p = { ...EASY4IP, headers: {}, client: { ...EASY4IP.client } };
  } else if (profile === 'instaon') {
    const username = opts.client?.username ?? env.INSTAON_CLIENT_USERNAME;
    const userkey = opts.client?.userkey ?? env.INSTAON_CLIENT_USERKEY;
    if (!username || !userkey) throw new MissingClientCredentials('instaon', 'INSTAON_CLIENT_USERNAME', 'INSTAON_CLIENT_USERKEY');
    return { ...INSTAON, headers: { ...INSTAON.headers }, client: { username, userkey }, server: opts.server ?? INSTAON.server };
  } else {
    throw new Error(`unknown profile "${profile as string}" (please use easy4ip, instaon or a custom profile)`);
  }
  if (opts.client?.username) p.client.username = opts.client.username;
  if (opts.client?.userkey) p.client.userkey = opts.client.userkey;
  if (opts.server) p.server = opts.server;
  return p;
}

/** The WSSE `Created` value in the profile's style. */
export function wsseCreated(style: WsseTimeStyle, now: Date = new Date(), offsetMinutes = -now.getTimezoneOffset()): string {
  if (style === 'utc') return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const local = new Date(now.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local.toISOString().slice(0, 19)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
