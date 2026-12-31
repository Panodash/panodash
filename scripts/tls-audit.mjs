/**
 * Report what this Node runtime negotiates with the hosts the auth bridge
 * calls: the TLS key-exchange group, the leaf certificate's key and the
 * algorithm that signed it.
 *
 * It opens real connections to third-party hosts, so it is run by hand and
 * is not part of CI.
 */
import { isIP } from 'node:net';
import tls from 'node:tls';

const USAGE = `Usage: node scripts/tls-audit.mjs [--strict] [--groups <list>] [host[:port] | https://url ...]

Probes the bridge's provider endpoints, plus any hosts given.

  --strict         exit 1 unless every host negotiates an ML-KEM group or an
                   elliptic-curve group of 384 bits or more
  --groups <list>  offer only these groups (colon-separated, as in
                   BRIDGE_TLS_GROUPS) instead of the runtime default`;

/**
 * Default hosts of the token, API and revocation URLs in
 * packages/bridge-core/src/providers.ts. Authorize URLs are left out: the
 * user's browser opens those, not the bridge.
 */
const PROVIDER_ENDPOINTS = [
  { host: 'api.prod.whoop.com', port: 443, usedBy: 'whoop' },
  { host: 'wbsapi.withings.net', port: 443, usedBy: 'withings' },
  { host: 'oauth2.googleapis.com', port: 443, usedBy: 'google' },
];

const TIMEOUT_MS = 8_000;
const MIN_CURVE_BITS = 384;
const CURVE_NAMES = { prime256v1: 'P-256', secp384r1: 'P-384', secp521r1: 'P-521' };

const NOTES = {
  weak: `elliptic-curve group under ${MIN_CURVE_BITS} bits without ML-KEM`,
  unverified: 'the key exchange is not a named ML-KEM or elliptic-curve group',
  error: 'the handshake did not complete',
  unknown: `Node ${process.version} cannot report this value; Node 24.24 can`,
};

function usageError(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function parseTarget(arg) {
  let url;
  try {
    url = new URL(arg.includes('://') ? arg : `https://${arg}`);
  } catch {
    usageError(`Not a host: ${arg}`);
  }
  if (url.protocol !== 'https:') usageError(`Not an https URL: ${arg}`);
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port) || 443,
    usedBy: 'argument',
  };
}

function describeGroup(info, protocol) {
  if (info.type === 'ECDH') {
    return { group: `${info.name} (${info.size} bits)`, verdict: info.size >= MIN_CURVE_BITS ? 'ok' : 'weak' };
  }
  if (info.type === 'DH') {
    return { group: `finite-field DH (${info.size} bits)`, verdict: 'unverified' };
  }
  if (info.name) {
    return { group: info.name, verdict: /MLKEM/i.test(info.name) ? 'ok' : 'unverified' };
  }
  // TLS 1.3 always uses a group, so an empty answer there means the runtime
  // could not name it. Before 1.3 it means a static key exchange.
  return { group: protocol === 'TLSv1.3' ? 'unknown' : 'none', verdict: 'unverified' };
}

function describeKey(key) {
  const details = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') {
    return `RSA ${details.modulusLength}`;
  }
  if (key.asymmetricKeyType === 'ec') {
    return `ECDSA ${CURVE_NAMES[details.namedCurve] ?? details.namedCurve}`;
  }
  return key.asymmetricKeyType ?? 'unknown';
}

function probe(target, groups) {
  return new Promise((resolve) => {
    const failed = (reason) => resolve({ ...target, verdict: 'error', reason });
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      servername: isIP(target.host) ? undefined : target.host,
      ecdhCurve: groups,
    });
    const timer = setTimeout(() => socket.destroy(new Error('timed out')), TIMEOUT_MS);
    socket.once('error', (err) => {
      clearTimeout(timer);
      failed(err.code ?? err.message);
    });
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      try {
        const protocol = socket.getProtocol();
        const cert = socket.getPeerX509Certificate();
        resolve({
          ...target,
          protocol,
          ...describeGroup(socket.getEphemeralKeyInfo(), protocol),
          leafKey: cert ? describeKey(cert.publicKey) : 'unknown',
          leafSignature: cert?.signatureAlgorithm ?? 'unknown',
        });
      } catch (err) {
        failed(err.message);
      }
      socket.destroy();
    });
  });
}

function displayHost({ host, port }) {
  const name = host.includes(':') ? `[${host}]` : host;
  return port === 443 ? name : `${name}:${port}`;
}

function printTable(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd());
  }
}

let strict = false;
let groups;
const targets = [...PROVIDER_ENDPOINTS];

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--strict') {
    strict = true;
  } else if (arg === '--groups') {
    groups = args[++i];
    if (!groups) usageError('--groups needs a list');
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg.startsWith('-')) {
    usageError(`Unknown option: ${arg}`);
  } else {
    const target = parseTarget(arg);
    if (!targets.some((known) => known.host === target.host && known.port === target.port)) {
      targets.push(target);
    }
  }
}

if (groups) {
  try {
    tls.createSecureContext({ ecdhCurve: groups });
  } catch {
    usageError(`This Node does not accept the group list: ${groups}`);
  }
}

console.log(
  `Node ${process.version}, OpenSSL ${process.versions.openssl}, offering ${groups ?? 'the runtime default groups'}\n`,
);

const results = await Promise.all(targets.map((target) => probe(target, groups)));

printTable([
  ['HOST', 'USED BY', 'PROTOCOL', 'GROUP', 'LEAF KEY', 'LEAF SIGNATURE', 'RESULT'],
  ...results.map((result) => [
    displayHost(result),
    result.usedBy,
    result.protocol ?? '-',
    result.group ?? '-',
    result.leafKey ?? '-',
    result.leafSignature ?? '-',
    result.reason ? `error: ${result.reason}` : result.verdict,
  ]),
]);

const seen = new Set(results.flatMap((result) => [result.verdict, result.group, result.leafSignature]));
const notes = Object.entries(NOTES).filter(([term]) => seen.has(term));
if (notes.length > 0) {
  console.log('');
  for (const [term, note] of notes) console.log(`${term}: ${note}`);
}

const failures = results.filter((result) => result.verdict !== 'ok');
if (strict && failures.length > 0) {
  console.error(`\n--strict: ${failures.length} of ${results.length} hosts did not pass.`);
  process.exitCode = 1;
}
