# HTTPS deployment

Use HTTPS for public access and for browser features that require a secure context, including some WebRTC capabilities. The simplest setup is to terminate TLS at a reverse proxy and keep EmitHub's Node server behind it.

## Caddy example

Point a DNS name at the server, install Caddy, and add this site to its Caddyfile:

```caddyfile
share.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Caddy obtains and renews a certificate automatically. Its reverse proxy supports the WebSocket connection used by Socket.IO.

Start EmitHub on port `3000` and restrict direct access to that port with the host firewall so clients use the HTTPS hostname. If the proxy is on the same host, bind/firewall rules should prevent remote clients from bypassing it.

## Application settings

Set these variables for a public deployment:

```text
EMIT_CORS_ORIGIN=https://share.example.com
EMIT_TRUST_PROXY=1
```

Set `EMIT_TRUST_PROXY` only when the Node server is reachable exclusively through the configured trusted proxy. Use the hop count or address format supported by the deployment when there is more than one trusted proxy. Do not enable proxy trust on a server that accepts direct, untrusted connections.

If peers need TURN relaying on networks that block direct WebRTC connections, configure `TURN_URLS`, `TURN_USERNAME`, and `TURN_CREDENTIAL` in the server environment. Keep the TURN credential out of browser code and Git.

The bundled `server.pfx` development path is not a production certificate setup. Prefer TLS termination at a managed reverse proxy with an automatically renewed certificate.
