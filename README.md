# Emit

Emit is a browser-based file-sharing app. Share files through a room, find another device on the same network, or create a download link for later.

![EmitHub preview](./assets/emithub-preview.png)

The server handles room signalling and hosted links. Room transfers use WebRTC and are encrypted in the browser. Hosted-link uploads are also encrypted before they are stored on the server. The server still handles connection and file metadata.

## Run locally

Requirements: Node.js 20.19 or newer.

```sh
git clone https://github.com/yoyonbusiness-cloud/emithub.git
cd emithub
npm install
npm start
```

`npm start` prepares the bundled browser libraries from the installed dependencies before launching the server. You can run `npm run build` explicitly to refresh those offline assets.

The server listens on port `3000` by default and binds to the network interfaces.

- On the computer running Emit, open <http://localhost:3000>.
- On another device on the same Wi-Fi or LAN, open `http://<computer-ip>:3000`. On Windows, find the computer's IPv4 address with `ipconfig`.

`localhost` always refers to the device you're using, so use the host computer's LAN address on a phone or another computer. Allow Node.js through the computer's firewall if the other device cannot connect.

Some browser features require a secure connection. `localhost` is treated as secure by browsers; access through a plain-HTTP LAN address may have limitations. Use HTTPS for the full feature set and for public access.

For an isolated LAN, set `EMIT_OFFLINE_LAN=1` before starting the server. This disables the public STUN/TURN server list.

## Sharing options

- **Rooms:** Create a room and share its code. The server coordinates the connection; file data normally travels between browsers over WebRTC. A configured TURN server may relay traffic when a direct connection is not possible. Active transfers can be paused and resumed, and interrupted transfers continue after the peer reconnects.
- **Nearby:** Find and accept transfers from devices on the same local network.
- **Hosted links:** Upload encrypted file data to the server and share a link. The server keeps it until its expiry and cleanup rules apply. Anyone with the link can access the download. Interrupted chunked downloads resume from saved chunks when the browser supports persistent storage; otherwise, smaller downloads restart from the beginning.
- **Folders:** Send folders through rooms or hosted links.

Partial transfers and staged files may be kept in browser storage. These local copies are not encrypted by Emit. Large room transfers can stream directly to disk in browsers that support the File System Access API.

## Server configuration

The server uses these environment variables:

| Variable | Purpose |
|---|---|
| `PORT` | Listening port; defaults to `3000`. |
| `EMIT_CORS_ORIGIN` | Comma-separated allowed origins. Defaults to `*`; set explicit origins before public deployment. |
| `EMIT_TRUST_PROXY` | Trusted proxy hop count or proxy addresses. Set only when running behind a trusted reverse proxy. |
| `TURN_URLS` | Comma-separated TURN server URLs. |
| `TURN_USERNAME` | TURN username. |
| `TURN_CREDENTIAL` | TURN credential. |
| `EMIT_OFFLINE_LAN` | Set to `1` to omit public STUN/TURN servers. |

Keep TURN credentials out of browser code and Git. For a public deployment, use HTTPS and review where hosted files are stored, how long they are kept, and who can access the service.

## Checks

```sh
npm run check
npm run lint
npm run smoke
npm test
```

`npm test` runs the syntax checks and HTTP/API smoke tests. See [HTTPS deployment](README_HTTPS_SETUP.md) for reverse-proxy setup and [the change log](CODE_CHANGES.md) for the current maintenance notes.

## License

AGPL-3.0-only. See `package.json`.
