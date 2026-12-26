// LDCA per-run egress relay (bridges an --internal, DNS-disabled agent network to the host broker).
// 1. Broker forwarder: ONLY forwards `/broker/*` requests to LDCA_HOST_BROKER_URL.
// 2. HTTP CONNECT proxy: strictly enforces exact hostname allowlist on port 443.
// Holds zero provider secrets and zero task tokens at rest.

import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";

function parseAllowlist(raw) {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function logAudit(event) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), source: "relay", ...event }));
}

export function createBrokerForwarderServer(hostBrokerUrl) {
  const target = new URL(hostBrokerUrl);
  return http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    if (!reqUrl.startsWith("/broker/")) {
      logAudit({ kind: "relay_block", path: reqUrl, reason: "non-broker path rejected" });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Relay permits /broker/* paths only" }));
      return;
    }

    const forwardHeaders = { ...req.headers, host: target.host };
    delete forwardHeaders.connection;
    const upstreamUrl = new URL(reqUrl, target);

    const proxyReq = http.request(
      {
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: req.method,
        headers: forwardHeaders,
        timeout: 60_000,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: `Relay broker forward failed: ${err.message}` }));
    });
    proxyReq.on("timeout", () => {
      proxyReq.destroy(new Error("Upstream broker timeout"));
    });

    req.pipe(proxyReq);
  });
}

export function createConnectProxyServer(allowedHostsSet) {
  const server = http.createServer((_req, res) => {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Only HTTP CONNECT tunneling is supported" }));
  });

  server.on("connect", (req, clientSocket, head) => {
    const rawTarget = String(req.url ?? "");
    const lastColon = rawTarget.lastIndexOf(":");
    const host = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget)
      .replace(/^\[|\]$/g, "")
      .toLowerCase();
    const port = lastColon > 0 ? Number(rawTarget.slice(lastColon + 1)) : 443;

    if (port !== 443 || !allowedHostsSet.has(host)) {
      logAudit({ kind: "egress_block", host, port });
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by LDCA relay allowlist\r\n");
      clientSocket.destroy();
      return;
    }

    logAudit({ kind: "egress_allow", host, port });
    const upstream = net.connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on("error", () => {
      try {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      } catch {
        // ignore closed client socket
      }
      clientSocket.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
  });

  return server;
}

export async function startRelay({
  hostBrokerUrl,
  allowlist,
  brokerPort = 4312,
  proxyPort = 8888,
  bindHost = "0.0.0.0",
}) {
  const allowedSet = allowlist instanceof Set ? allowlist : parseAllowlist(allowlist);
  const brokerServer = createBrokerForwarderServer(hostBrokerUrl);
  const proxyServer = createConnectProxyServer(allowedSet);

  await new Promise((resolve) => brokerServer.listen(brokerPort, bindHost, resolve));
  await new Promise((resolve) => proxyServer.listen(proxyPort, bindHost, resolve));

  return {
    brokerPort: brokerServer.address().port,
    proxyPort: proxyServer.address().port,
    close: async () => {
      await Promise.all([
        new Promise((r) => brokerServer.close(() => r())),
        new Promise((r) => proxyServer.close(() => r())),
      ]);
    },
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const hostBrokerUrl = process.env.LDCA_HOST_BROKER_URL;
  if (!hostBrokerUrl) {
    console.error("[relay] Missing LDCA_HOST_BROKER_URL");
    process.exit(2);
  }
  const allowlist = parseAllowlist(process.env.LDCA_EGRESS_ALLOWLIST);
  const brokerPort = Number(process.env.LDCA_RELAY_BROKER_PORT || 4312);
  const proxyPort = Number(process.env.LDCA_RELAY_PROXY_PORT || 8888);
  startRelay({ hostBrokerUrl, allowlist, brokerPort, proxyPort }).then((r) => {
    logAudit({ kind: "info", message: `Relay ready broker=:${r.brokerPort} proxy=:${r.proxyPort} allowlist=[${[...allowlist].join(",")}]` });
  });
}
