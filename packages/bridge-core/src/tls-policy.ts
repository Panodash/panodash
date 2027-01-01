/**
 * Outbound TLS key exchange policy.
 *
 * Every provider call goes through the global `fetch`, which takes its key
 * exchange groups from `tls.DEFAULT_ECDH_CURVE`. The default list offers a
 * post-quantum hybrid first and otherwise only elliptic curves of 384 bits or
 * more. The server picks the group, so a preference order would not keep a
 * smaller curve from being chosen: the list has to leave those curves out. A
 * provider that supports nothing on the list therefore fails to connect until
 * the operator widens the list.
 */
import tls from 'node:tls';

export const DEFAULT_TLS_GROUPS = 'X25519MLKEM768:secp384r1:secp521r1';

/** Used on a runtime whose OpenSSL has no ML-KEM (before OpenSSL 3.5). */
const CLASSICAL_TLS_GROUPS = 'secp384r1:secp521r1';

/** The value that keeps the runtime's own default groups. */
const SYSTEM = 'system';

/**
 * OpenSSL group-list syntax beyond plain names (`?name`, `-name`, `*name`,
 * `/`, `DEFAULT`) and Node's `auto` would let groups in without being named,
 * so a list is plain names only.
 */
const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RESERVED_NAMES = new Set(['auto', 'default']);

export interface TlsGroupPolicy {
  /** A colon-separated group list, or `system` for the runtime default. */
  groups: string;
  /** Choices that are allowed but that an operator should know about. */
  warnings: string[];
}

export interface ResolveTlsGroupsOptions {
  /** Whether the runtime accepts a group list. Defaults to asking OpenSSL. */
  isSupported?: (groups: string) => boolean;
}

function runtimeSupports(groups: string): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: groups });
    return true;
  } catch {
    return false;
  }
}

/** An elliptic curve under 384 bits that is not paired with ML-KEM. */
function isSmallCurve(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.includes('mlkem')) return false;
  if (lower === 'x25519') return true;
  const size = /^(?:sec[pt]|prime|brainpoolp|[pbk]-)(\d+)/.exec(lower);
  return size !== null && Number(size[1]) < 384;
}

/**
 * Turn an operator setting into a group list without changing any global
 * state. Unset or empty selects {@link DEFAULT_TLS_GROUPS}; `system` keeps the
 * runtime default; anything else is a colon-separated list of group names.
 * Throws when the list is malformed or names a group the runtime lacks.
 */
export function resolveTlsGroups(
  raw: string | undefined,
  options: ResolveTlsGroupsOptions = {},
): TlsGroupPolicy {
  const isSupported = options.isSupported ?? runtimeSupports;
  const value = (raw ?? '').trim();

  if (value === '') {
    if (isSupported(DEFAULT_TLS_GROUPS)) return { groups: DEFAULT_TLS_GROUPS, warnings: [] };
    return {
      groups: CLASSICAL_TLS_GROUPS,
      warnings: [
        `this runtime does not support X25519MLKEM768, so outbound TLS offers ${CLASSICAL_TLS_GROUPS} with no post-quantum key exchange`,
      ],
    };
  }
  if (value.toLowerCase() === SYSTEM) return { groups: SYSTEM, warnings: [] };

  const names = value.split(':').map((name) => name.trim());
  for (const name of names) {
    if (!GROUP_NAME.test(name) || RESERVED_NAMES.has(name.toLowerCase())) {
      throw new Error(
        `"${name}" is not a TLS group name (expected a colon-separated list such as ${DEFAULT_TLS_GROUPS}, or "${SYSTEM}")`,
      );
    }
    if (!isSupported(name)) throw new Error(`TLS group "${name}" is not supported by this runtime`);
  }

  const small = names.filter(isSmallCurve);
  const warnings =
    small.length > 0
      ? [
          `${small.join(', ')} ${small.length === 1 ? 'is an elliptic curve' : 'are elliptic curves'} under 384 bits without ML-KEM, and a server may select ${small.length === 1 ? 'it' : 'them'}`,
        ]
      : [];
  return { groups: names.join(':'), warnings };
}

/**
 * Make `groups` the process default for outbound TLS. This sets
 * `tls.DEFAULT_ECDH_CURVE`, which applies to every TLS connection and TLS
 * server in the process that does not pass its own `ecdhCurve`, so call it
 * once from the process entry point before the first provider request.
 */
export function applyTlsGroups(groups: string): void {
  if (groups === SYSTEM) return;
  tls.DEFAULT_ECDH_CURVE = groups;
}
