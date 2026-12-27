/**
 * Workers network transport for Client ID Metadata Documents (CIMD).
 *
 * Better Auth's CIMD plugin fetches the HTTPS document a client names as its
 * `client_id`, and that fetch is attacker-directed: anyone can point us at a
 * URL they control. Better Auth's hardened contract asks a transport to
 * resolve the hostname once, reject RFC 6890 special-use addresses, connect to
 * that approved address while keeping TLS verification for the original host,
 * and refuse redirects.
 *
 * Workers cannot open a TLS connection to a pinned IP address, so this file
 * implements the strongest subset the runtime allows:
 *
 *   1. HTTPS-only URLs, without credentials or fragments.
 *   2. A DNS-over-HTTPS pre-screen that resolves A and AAAA records through
 *      Cloudflare's resolver and rejects every RFC 6890 special-use answer.
 *   3. `fetch` with `redirect: "manual"`, so a redirect is refused, never
 *      followed. A `304 Not Modified` is not a redirect: the CIMD plugin
 *      revalidates a cached document with `If-None-Match`, so 304 passes
 *      through while 301, 302, 303, 307 and 308 are refused.
 *   4. GET and HEAD only, forwarding the caller's headers, abort signal and
 *      the original URL (so the Host header and certificate name stay the
 *      same).
 *
 * The `global_fetch_strictly_public` compatibility flag in cloudflare.config.ts
 * adds
 * a second, platform-enforced layer that rejects non-public addresses.
 *
 * Residual risk, also written up in NOTES.md: standard `fetch` resolves the
 * hostname again after our pre-screen, so a hostile DNS server could answer
 * with a public address for the pre-screen and a private one for the real
 * connection (DNS rebinding). Workers exposes neither the connected peer
 * address nor a way to pin one, so this gap cannot be closed here. Never
 * describe this transport as fully meeting Better Auth's contract.
 */

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

/** IPv4 ranges that RFC 6890 reserves, as [network, prefix length]. */
const SPECIAL_USE_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // "this network"
  [0x0a000000, 8], // private
  [0x64400000, 10], // carrier-grade NAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local
  [0xac100000, 12], // private
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // TEST-NET-1
  [0xc0586300, 24], // 6to4 relay anycast
  [0xc0a80000, 16], // private
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // TEST-NET-2
  [0xcb007100, 24], // TEST-NET-3
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved
  [0xffffffff, 32], // broadcast
];

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ? octets
    : null;
}

function ipv4ToNumber(octets: number[]): number {
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function isSpecialIpv4(octets: number[]): boolean {
  const value = ipv4ToNumber(octets);
  return SPECIAL_USE_IPV4.some(([network, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((network & mask) >>> 0);
  });
}

/** Expand an IPv6 address into its eight 16-bit groups, or null if invalid. */
function parseIpv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  if (text.includes("%")) return null; // zone IDs never belong in a public URL

  let embeddedV4: number[] | null = null;
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    if (colon === -1) return null;
    embeddedV4 = parseIpv4(text.slice(colon + 1));
    if (!embeddedV4) return null;
    // Replace the dotted tail with a placeholder group; fill it in below.
    text = `${text.slice(0, colon + 1)}0`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;

  let groups: number[];
  if (right === null) {
    groups = left.map((group) => Number.parseInt(group, 16));
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right].map((group) =>
      Number.parseInt(group, 16),
    );
  }

  if (groups.length !== 8) return null;
  if (groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
    return null;
  }
  if (embeddedV4) {
    groups[6] = (embeddedV4[0] << 8) | embeddedV4[1];
    groups[7] = (embeddedV4[2] << 8) | embeddedV4[3];
  }
  return groups;
}

function isSpecialIpv6(groups: number[]): boolean {
  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) embed an IPv4 address.
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    if (groups[5] === 0xffff || groups[5] === 0) {
      return isSpecialIpv4([
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ]);
    }
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0) {
    return isSpecialIpv4([
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ]);
  }

  if (groups.every((group) => group === 0)) return true; // ::
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (groups[0] === 0x2002) return true; // 2002::/16 6to4 wraps an IPv4 address
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true; // 100::/64 discard-only
  }
  return false;
}

function assertPublicLiteral(host: string): boolean {
  const bracketsRemoved = host.replace(/^\[|\]$/g, "");
  const ipv4 = parseIpv4(bracketsRemoved);
  if (ipv4) {
    if (isSpecialIpv4(ipv4)) {
      throw new Error(`CIMD transport refused the special-use address ${host}.`);
    }
    return true;
  }
  const ipv6 = parseIpv6Groups(bracketsRemoved);
  if (ipv6) {
    if (isSpecialIpv6(ipv6)) {
      throw new Error(`CIMD transport refused the special-use address ${host}.`);
    }
    return true;
  }
  return false;
}

type DohAnswer = { type?: number; data?: string };

async function assertPublicHostname(hostname: string, signal?: AbortSignal): Promise<void> {
  if (assertPublicLiteral(hostname)) return;

  let resolved = 0;
  // CIMD resolution can run inside OAuth's short-lived authorization and token
  // requests. Query both address families concurrently: doing two sequential
  // DNS-over-HTTPS round trips before fetching the document can make a client
  // cancel the token exchange while the Worker is still waiting on the network.
  const lookups = await Promise.all(([
    { recordType: "A", answerType: 1 },
    { recordType: "AAAA", answerType: 28 },
  ] as const).map(async ({ recordType, answerType }) => {
    const response = await fetch(
      `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${recordType}`,
      {
        headers: { accept: "application/dns-json" },
        redirect: "manual",
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      throw new Error(
        `CIMD transport could not pre-screen ${hostname}: DNS-over-HTTPS returned ${response.status}.`,
      );
    }

    return {
      answerType,
      body: (await response.json()) as { Status?: number; Answer?: DohAnswer[] },
    };
  }));

  for (const { answerType, body } of lookups) {
    if (body.Status !== 0) continue; // no records for this address family

    const answers = (body.Answer ?? []).filter(
      (answer) => answer.type === answerType,
    );
    for (const answer of answers) {
      const address = answer.data ?? "";
      resolved += 1;
      const ipv4 = parseIpv4(address);
      if (ipv4) {
        if (isSpecialIpv4(ipv4)) {
          throw new Error(`CIMD transport refused ${hostname}: it resolves to ${address}.`);
        }
        continue;
      }
      const ipv6 = parseIpv6Groups(address);
      if (!ipv6 || isSpecialIpv6(ipv6)) {
        throw new Error(`CIMD transport refused ${hostname}: it resolves to ${address}.`);
      }
    }
  }

  if (resolved === 0) {
    throw new Error(`CIMD transport refused ${hostname}: it did not resolve to any address.`);
  }
}

/**
 * Fetch a client's metadata document (and discovery-owned resources such as a
 * `jwks_uri`) with the checks described at the top of this file.
 */
export async function fetchClientMetadataResource(
  input: Request | URL | string,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(input.toString());

  if (url.protocol !== "https:") {
    throw new Error(`CIMD transport requires HTTPS, but received ${url.protocol}.`);
  }
  if (url.username || url.password || url.hash) {
    throw new Error("CIMD transport refused a URL with credentials or a fragment.");
  }

  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(`CIMD transport only allows GET and HEAD, not ${method}.`);
  }
  if (init?.body !== undefined && init.body !== null) {
    throw new Error("CIMD transport refused a request body.");
  }

  await assertPublicHostname(url.hostname, init?.signal ?? undefined);

  // CIMD documents are public metadata. Never forward bearer credentials or
  // proxy credentials supplied by an upstream caller to a third-party host.
  const headers = new Headers(init?.headers);
  headers.delete("authorization");
  headers.delete("proxy-authorization");
  const response = await fetch(url, {
    ...init,
    headers,
    method,
    redirect: "manual",
  });

  if (response.status !== 304 && response.status >= 300 && response.status < 400) {
    throw new Error(`CIMD transport refused a redirect from ${url.href}.`);
  }

  return response;
}
