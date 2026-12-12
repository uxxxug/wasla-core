#!/usr/bin/env node
/**
 * deploy/stack/tls-edge.mjs — the integration stack's TLS edge (stands in for
 * Caddy, deploy/Caddyfile, which terminates TLS in the hosting package).
 *
 * EDGE_ROUTES="18543=127.0.0.1:18190,18544=127.0.0.1:18191" listens with
 * EDGE_CERT/EDGE_KEY on 127.0.0.1:<left> and forwards each request, bytes
 * unchanged, to the loopback upstream on the right. It binds loopback only and
 * refuses a non-loopback upstream. Standard library only.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { request } from "node:http";

const cert = readFileSync(process.env.EDGE_CERT ?? "");
const key = readFileSync(process.env.EDGE_KEY ?? "");
const routes = (process.env.EDGE_ROUTES ?? "").split(",").filter(Boolean);
if (routes.length === 0) throw new Error("EDGE_ROUTES is required");

for (const route of routes) {
  const [listen, upstream] = route.split("=");
  const [host, port] = (upstream ?? "").split(":");
  if (host !== "127.0.0.1") throw new Error(`edge: refusing non-loopback upstream ${upstream}`);
  createServer({ cert, key }, (req, res) => {
    const headers = { ...req.headers, "x-forwarded-proto": "https" };
    const up = request({ host, port: Number(port), method: req.method, path: req.url, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":"upstream_unavailable"}');
    });
    req.pipe(up);
  }).listen(Number(listen), "127.0.0.1", () => {
    process.stdout.write(`${JSON.stringify({ msg: "edge listening", listen: Number(listen), upstream })}\n`);
  });
}
