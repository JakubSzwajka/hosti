import { BlockList, isIP } from "node:net";
import type { Caller } from "@hosti/identity";

const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

const cloudflare = new BlockList();
for (const range of CLOUDFLARE_RANGES) {
  const [network = "", bits] = range.split("/");
  cloudflare.addSubnet(network, Number(bits), family(network));
}

function family(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 6 ? "ipv6" : "ipv4";
}

function ipv6Groups(address: string): string[] {
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head = "", tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  return [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
}

function addressOf(value: string | null | undefined): string | null {
  const address = value?.trim().split("%")[0] ?? "";
  if (isIP(address) === 0) return null;
  if (isIP(address) === 4) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 6).join(":") !== "0:0:0:0:0:ffff") return groups.join(":");
  return groups
    .slice(6)
    .flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 255])
    .join(".");
}

function network(address: string, ipv6Bits: 48 | 64): string {
  if (isIP(address) !== 6) return address;
  return `${address
    .split(":")
    .slice(0, ipv6Bits / 16)
    .join(":")}::/${ipv6Bits}`;
}

export function callerOf(headers: Headers): Caller {
  // The proxy appends the address it saw, so only the last entry is not the client's own claim.
  const peer = addressOf(headers.get("x-forwarded-for")?.split(",").at(-1));
  if (!peer) return { visitor: "unknown", peer: "unknown" };
  const visitor = cloudflare.check(peer, family(peer))
    ? (addressOf(headers.get("cf-connecting-ip")) ?? peer)
    : peer;
  return { visitor: network(visitor, 64), peer: network(peer, 48) };
}
