import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ToolError } from "./tracker";

function ip4(parts: number[]): boolean {
  return parts.length === 4 && parts.every((n) => n >= 0 && n <= 255);
}

/** True for globally routable addresses. Blocks loopback, private, link-local, and cloud metadata ranges. */
export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (ip === "::1" || ip === "0.0.0.0") return false;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80")) return false;
  if (ip.includes(":")) return !ip.startsWith("::ffff:");
  const p = ip.split(".").map((n) => Number(n));
  if (!ip4(p)) return false;
  const [a, b] = p as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a >= 224) return false;
  return true;
}

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|localdomain)$/i;

async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (BLOCKED_HOST.test(host) || host === "metadata.google.internal") throw new ToolError("blocked_url", "That host is not allowed.");
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new ToolError("blocked_url", "That address is not allowed.");
    return;
  }
  const answers = await lookup(host, { all: true });
  if (!answers.length || answers.some((a) => !isPublicAddress(a.address))) throw new ToolError("blocked_url", "That host does not resolve to a public address.");
}

/** HTTPS GET with a size cap, timeout, and no redirects to a private address. */
export async function fetchPublicHttps(url: string, opts: { maxBytes: number; timeoutMs: number; fetchImpl?: typeof fetch }): Promise<{ body: Buffer; contentType: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let current = url;
  for (let hop = 0; hop < 3; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new ToolError("blocked_url", "That URL is not valid.");
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new ToolError("blocked_url", "Only https URLs are fetched.");
    await assertPublicHost(parsed.hostname);
    const res = await fetchImpl(current, { redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new ToolError("blocked_url", "Redirect had no location.");
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) throw new ToolError("fetch_failed", `Fetch returned ${res.status}.`);
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > opts.maxBytes) throw new ToolError("too_large", "That file is over the size limit.");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > opts.maxBytes) throw new ToolError("too_large", "That file is over the size limit.");
    return { body: buf, contentType: res.headers.get("content-type") ?? "" };
  }
  throw new ToolError("blocked_url", "Too many redirects.");
}
