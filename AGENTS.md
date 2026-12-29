# JetPrint repository guide

JetPrint connects a mobile print workspace to a desktop kiosk. Customers upload and configure print jobs through the cloud relay. The kiosk manages payments, job release, local storage, and the operating system’s print queue.

## Repository layout

- `cloud-relay/` contains the Node.js and TypeScript relay, Express routes, WebSocket protocol, and browser UI in `public/`. The relay integration suite is in `cloud-relay/tests/relay.test.ts`.
- `desktop-kiosk/` contains the React and TypeScript kiosk UI. `desktop-kiosk/src-tauri/` contains the Rust backend, SQLite storage, and platform-specific printing. Rust tests live alongside the code they exercise.
- `.github/workflows/release.yml` builds and publishes kiosk packages on version tags. `.github/scripts/consolidate-latest-json.js` publishes the updater manifest after the platform builds succeed.

## Setup and checks

Use Node.js 20 or later, the checked-in npm lockfiles, and Rust stable with the native prerequisites in the [README](README.md#get-started). Run the commands from the repository root in separate subshells.

```sh
(cd cloud-relay && npm ci && npm run build && npm test)
(cd desktop-kiosk && npm ci && npm run build)
(cd desktop-kiosk/src-tauri && cargo test --locked)
```

For a local checkout walkthrough, copy `cloud-relay/.env.example` to `cloud-relay/.env` on a fresh setup and set `DEV_MODE=true` there for simulated payments. Run `npm run dev` in `cloud-relay/` and `npm run tauri:dev` in `desktop-kiosk/` in separate terminals. Point the kiosk at the local relay and use its QR code with a synthetic document. The Vite-only preview runs the kiosk UI in a browser. Use the native Tauri app to check storage, printer discovery, and printing. See the [relay setup](cloud-relay/README.md) and [owner setup guide](OWNER_SETUP_GUIDE.md).

## Change and verification notes

- For API or WebSocket changes, check the relay handler, shared payload fields, and kiosk consumer together. Preserve compatibility with existing kiosks and stored jobs when changing a message or schema.
- For print changes, check that the browser preview, relay validation, and kiosk agree on paper size, orientation, and simplex or duplex. Treat OS queue acceptance and physical print completion as distinct outcomes. Record the platforms and hardware actually exercised.
- Use synthetic files and simulated payments for local tests. Keep credentials, recovery phrases, uploaded documents, local databases, and logs out of commits and public evidence.
- Update the relevant owner or developer guide when a change affects setup, configuration, or the print workflow. See [developer docs](DEVELOPER_DOCS.md) for architecture, release, and test details.
