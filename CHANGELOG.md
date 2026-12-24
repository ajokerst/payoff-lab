# Changelog

## 1.0.1 - 2026-12-24

- Restoring a backup with **Merge** no longer replaces newer progress, journal and settings with the older copy in the file.
- Closing a trade with a limited loss no longer costs more than the money set aside for it, so the paper balance cannot go below zero that way.
- The last price label under the payoff chart is no longer cut off.
- The progress counter no longer counts one lesson twice.

## 1.0.0 - 2026-12-23 - First public version

Fixes:

- A request for a path such as `//` no longer crashes the server.
- Running without Docker now listens on this computer only. Set `LISTEN_HOST=*` to allow other devices.
- An Alpha Vantage notice that quotes your API key is now scrubbed before it is cached or sent to a browser.
- The SEC contact email is no longer written to the startup log.
- The tutor screen no longer offers a browser-side AI server that the page's security policy would block.
- The stub used by the tunnel tests is marked executable, so those tests pass on a fresh Linux or macOS checkout.
