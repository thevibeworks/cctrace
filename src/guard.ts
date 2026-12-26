import { existsSync, readdirSync } from "fs";
import net from "net";

// Who may talk to the UI server. It hands out every prompt, file and tool
// result of a run, and it can stop runs and rewrite traces, so "it is only
// localhost" is not enough: any web page the reader has open can send
// requests to localhost, and its scripts can open a WebSocket there, which
// no CORS rule stops. Two questions, asked before every route:
//
//   1. Is the Host one that an outsider cannot point at this machine? A
//      hostile name that resolves to 127.0.0.1 (DNS rebinding) makes the
//      browser treat this server as that site's own.
//   2. Does a request that acts, or that opens the live socket, come from
//      this server's own page?
//
// ccx follows the same policy (internal/web/guard.go).

/** Suffixes no public DNS record can sit under. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"];

/** "Example.com.:8722" -> "example.com"; "[::1]:80" -> "::1". */
export function hostName(header: string): string {
  const h = header.trim().toLowerCase();
  const v6 = /^\[([^\]]*)\](?::\d+)?$/.exec(h);
  if (v6) return v6[1]!;
  return h.replace(/:\d+$/, "").replace(/\.$/, "");
}

export function hostAllowed(header: string | null, allowed: readonly string[] = []): boolean {
  if (!header) return false;
  const name = hostName(header);
  if (!name) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || (name.includes(":") && /^[0-9a-f:.%]+$/.test(name))) return true;
  if (!name.includes(".")) return /^[a-z0-9_-]+$/.test(name);
  return LOCAL_SUFFIXES.some((s) => name.endsWith(s)) || allowed.some((a) => hostName(a) === name);
}

/** The refusal for a request, or null when it may pass. */
export function refuse(req: Request, allowed: readonly string[] = []): Response | null {
  const host = req.headers.get("host");
  if (!hostAllowed(host, allowed)) {
    const name = hostName(host ?? "").replace(/[^a-z0-9.:_-]/g, "").slice(0, 200);
    return new Response(
      `cctrace does not answer to the name "${name}".\n\n` +
        `This page holds private sessions, and a hostile site can point a name of its own at your machine.\n` +
        `If the name is yours (a tunnel, a reverse proxy), allow it:\n\n` +
        `  cctrace --allow-host ${name || "NAME"}\n  CCTRACE_ALLOW_HOSTS=${name || "NAME"}\n\n` +
        `Otherwise open it as http://localhost.\n`,
      { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" } },
    );
  }
  const acts = req.method !== "GET" && req.method !== "HEAD";
  if (!acts && req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
  // A browser names the page a request came from; curl, the traced client
  // and other cctrace processes do not, and need not.
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  let from: string | null = null;
  try { from = origin && new URL(origin).host; } catch { from = ""; }
  if ((origin !== null && from !== host?.toLowerCase()) || (site && site !== "same-origin" && site !== "none")) {
    return Response.json({ error: "refused: the request comes from another site" }, { status: 403 });
  }
  return null;
}

/** What every answer carries: no sniffing, no framing, no embedding. */
export function harden(res: Response): Response {
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "no-referrer");
  res.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  res.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return res;
}

/**
 * Where the UI listens when nobody says: loopback, so the network cannot read
 * a run. The exception is a container with a network of its own, where a
 * published port arrives from outside its loopback. A container on the
 * host's network sees the bridge itself, and there loopback is the host's.
 */
export function defaultBind(
  inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
  interfaces = networkInterfaces(),
): string {
  return inContainer && !interfaces.some((n) => /^(docker|podman|br-)/.test(n)) ? "0.0.0.0" : "127.0.0.1";
}

function networkInterfaces(): string[] {
  try { return readdirSync("/sys/class/net"); } catch { return []; }
}

/** Does this address take connections from beyond the machine? */
export const isOpenBind = (host: string) => !/^(localhost$|127\.|\[?::1\]?$)/.test(host);

export interface BindOptions { host: string; allowHosts: string[] }

/** Where to listen and which names to answer to: flags first, then the environment. */
export function bindOptions(values: { host?: string; "allow-host"?: string[] }, env = process.env): BindOptions {
  const host = values.host || env.CCTRACE_HOST || defaultBind();
  const allowHosts = [...(values["allow-host"] ?? []), ...(env.CCTRACE_ALLOW_HOSTS ?? "").split(",")].map((s) => s.trim()).filter(Boolean);
  return { host, allowHosts };
}

/**
 * What createServer binds with. Linux refuses a port another process holds;
 * macOS lets 127.0.0.1:P bind beside someone's *:P and then sends localhost
 * here, which would hide an older cctrace, or a container's, behind this
 * one. So on macOS the walk first steps past the ports that answer.
 */
export async function bindTo(opts: { port: number; bind: BindOptions }, walk = 100, probe = process.platform === "darwin"): Promise<BindOptions & { port: number }> {
  let port = opts.port;
  for (let i = 0; probe && i < walk; i++) {
    if (!(await answers(opts.port + i))) { port = opts.port + i; break; }
  }
  return { ...opts.bind, port };
}

const answers = (port: number) => new Promise<boolean>((done) => {
  const s = net.connect({ host: "127.0.0.1", port });
  const end = (v: boolean) => { s.destroy(); done(v); };
  s.setTimeout(200, () => end(false));
  s.once("connect", () => end(true)).once("error", () => end(false));
});
