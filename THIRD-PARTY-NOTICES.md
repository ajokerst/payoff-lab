# Third-party notices

## Shipped in this repository

### TradingView Lightweight Charts 5.2.1

File: `static/lightweight-charts.standalone.production.js`. Licence: Apache License 2.0, full text in `static/LICENSE-lightweight-charts.txt`.

The project's NOTICE file reads:

> TradingView Lightweight Charts(TM)
> Copyright (c) 2025 TradingView, Inc. https://www.tradingview.com/

The charts show the library's TradingView attribution link. Keep it enabled (`attributionLogo: true` in `src/app.html`).

## Downloaded when you build or run (not shipped here)

- `cloudflare/cloudflared` (Apache License 2.0), copied into the Docker image at build time.
- `node` Docker image (Node.js is MIT licensed; the image also contains other software under its own licences).
- Fonts Bricolage Grotesque and IBM Plex (SIL Open Font License 1.1), loaded by the browser from Google Fonts.

## Lesson sources

Lessons are written in original wording. Each lesson lists the pages its facts were checked against, inside the app under **About and sources**. Some are public domain (US government pages), some are used for facts only, and OpenStax *Principles of Finance* is listed as CC BY 4.0 (https://openstax.org/details/books/principles-finance, licence https://creativecommons.org/licenses/by/4.0/).

Data services (Alpha Vantage, Alpaca, FRED, SEC EDGAR) have their own terms of use, which apply to your keys and your use of their data. This project is not affiliated with any of them.
