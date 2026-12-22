import net from "node:net";
import os from "node:os";

/**
 * Adresses sources autorisées : loopback, LAN privé (RFC 1918), Tailscale (CGNAT 100.64/10),
 * IPv6 loopback / ULA (dont Tailscale fd7a:115c:a1e0::/48) / link-local.
 */
export function isAllowedAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  let a = addr;
  if (a.startsWith("::ffff:")) a = a.slice(7);
  if (net.isIPv4(a)) {
    const [p0, p1] = a.split(".").map(Number);
    if (p0 === 127) return true;
    if (p0 === 10) return true;
    if (p0 === 172 && p1 >= 16 && p1 <= 31) return true;
    if (p0 === 192 && p1 === 168) return true;
    if (p0 === 100 && p1 >= 64 && p1 <= 127) return true;
    if (p0 === 169 && p1 === 254) return true;
    return false;
  }
  if (net.isIPv6(a)) {
    const l = a.toLowerCase();
    if (l === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(l)) return true; // fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(l)) return true; // fe80::/10
    return false;
  }
  return false;
}

/** IPs locales utiles à afficher (LAN + Tailscale). */
export function localAddresses(): { iface: string; address: string; tailscale: boolean }[] {
  const out: { iface: string; address: string; tailscale: boolean }[] = [];
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      const [p0, p1] = i.address.split(".").map(Number);
      out.push({ iface, address: i.address, tailscale: p0 === 100 && p1 >= 64 && p1 <= 127 });
    }
  }
  return out;
}

/** IP préférée pour construire des URLs : Tailscale d'abord, sinon LAN. */
export function preferredAddress(): string {
  const addrs = localAddresses();
  return (addrs.find((a) => a.tailscale) ?? addrs[0])?.address ?? "127.0.0.1";
}
