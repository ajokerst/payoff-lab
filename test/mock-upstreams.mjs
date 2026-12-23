// Fake Alpha Vantage (port 9101), fake OpenAI-compatible AI (port 9102), fake SEC (9103), a fallback AI (9104) and fake Alpaca (9105) for offline tests.
//   SEC (9103): Form 4 data for NVDA; company_tickers.json, submissions and companyfacts for the fake ticker FUNDCO (CIK 1999999);
//               GET /hits -> {hits, ua} counts every other request (use it to prove caching)
//   Alpha Vantage also answers INCOME_STATEMENT / BALANCE_SHEET / CASH_FLOW / EARNINGS with padded payloads (the server slims them)
//   Alpha Vantage: symbol=RETRYME -> per-minute note on the first call (RETRYME_FAILS, default 1), then data
//                  symbol=DAYLIMIT -> daily-limit note every time;  symbol=PREMIUM -> premium-endpoint note
//                  NEWS_SENTIMENT: tickers=NEWSOK -> small feed;  tickers=NEWSPAID -> premium-endpoint note;  other tickers -> empty feed
//   AI (9102): last user message containing FAIL -> HTTP 500;  containing SLOW -> answers after 2 s
//              model name containing "slow" -> answers after 400 ms;  model name containing "500" -> HTTP 500 (after the same delay if also "slow")
//              GET /stats -> {inflight, maxInflight, total}: how many chat calls ran at once (add ?reset=1 to zero it); proves the admin test is sequential
//              containing CONSENSUS -> canned answers in rotation: A and B are near-identical (A is shorter), C is unrelated
//   AI fallback (9104): always answers "fallback ok"
//   Alpaca (9105): serves both the data host and the trading host. Needs headers APCA-API-KEY-ID=MOCKKEYID0000000000 and
//              APCA-API-SECRET-KEY=MOCKSECRET0000000000000000000000000000 (else 403). GET /hits -> counts per endpoint.
//              GET /v2/account -> 200 {status:'ACTIVE', account_number:'PAMOCK'} for the mock keys, 401 for any others (the admin Test keys button).
//              Endpoints: /v2/stocks/bars (500 bars per page, next_page_token), /v1beta1/screener/stocks/most-actives, /v1beta1/screener/stocks/movers, /v2/assets
//              Fake stocks: BRKO (NASDAQ, about $5.80: volume surge + new high + run-up + quiet-then-breakout = hot), CALM and DRIFT (quiet, cold),
//              FRESH (only 60 bars), and ones the scan must leave out: BIGC ($46), BRKOW (name has "Warrant"), OTCX (OTC), ETFX (name has "ETF"/"Fund"),
//              CHEAP ($0.81), PRICEY (gainer at $33), GHOST (no asset record). symbol=RETRYAL -> HTTP 429 on the first bars call. NOBARS -> no bars.
import http from 'node:http';
let avHits = 0;
const retryCalls = {};
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), f = u.searchParams.get('function');
  avHits++;
  if (req.url === '/hits') return res.end(String(avHits - 1));
  if (u.searchParams.get('apikey') !== 'TESTKEY') return res.end('{"Error Message":"bad key"}');
  if (f === 'NEWS_SENTIMENT') {
    const t = u.searchParams.get('tickers');
    if (t === 'NEWSPAID') return res.end('{"Information":"Thank you for using Alpha Vantage! This is a premium endpoint. You may subscribe to any of the premium plans at https://www.alphavantage.co/premium/ to instantly unlock all premium endpoints"}');
    if (t !== 'NEWSOK') return res.end('{"items":"0","sentiment_score_definition":"x","feed":[]}');
    return res.end(JSON.stringify({ items: '2', sentiment_score_definition: 'x <= -0.35: Bearish; ... x >= 0.35: Bullish', relevance_score_definition: '0 < x <= 1, with a higher score indicating higher relevance.', feed: [
      { title: 'NewsOk Corp beats earnings estimates', url: 'https://example.com/newsok-beats', time_published: '20261001T120000', authors: ['A. Writer'], summary: 'Quarterly results topped forecasts.', source: 'Example Wire', category_within_source: 'n/a', source_domain: 'example.com', topics: [{ topic: 'Earnings', relevance_score: '0.9' }],
        overall_sentiment_score: '0.352', overall_sentiment_label: 'Bullish', ticker_sentiment: [{ ticker: 'NEWSOK', relevance_score: '0.812', ticker_sentiment_score: '0.401', ticker_sentiment_label: 'Bullish' }] },
      { title: 'Analysts split on NewsOk outlook', url: 'https://example.com/newsok-split', time_published: '20260930T083000', authors: [], summary: 'Mixed views.', source: 'Example Daily', category_within_source: 'n/a', source_domain: 'example.com', topics: [],
        overall_sentiment_score: '0.021', overall_sentiment_label: 'Neutral', ticker_sentiment: [{ ticker: 'NEWSOK', relevance_score: '0.55', ticker_sentiment_score: '0.010', ticker_sentiment_label: 'Neutral' }] }] }));
  }
  if (f === 'TREASURY_YIELD') return res.end(JSON.stringify({ name: '3-Month', data: [{ date: '2026-10-16', value: '3.91' }] }));
  if (f === 'TIME_SERIES_WEEKLY') {
    let csv = 'timestamp,open,high,low,close,volume\n', p = 400;
    for (let i = 0; i < 300; i++) { const d = new Date(Date.UTC(2026, 9, 16) - i * 7 * 864e5).toISOString().slice(0, 10); csv += `${d},${p},${p + 3},${p - 3},${p.toFixed(2)},1000\n`; p *= 0.998; }
    res.setHeader('Content-Type', 'application/x-download'); return res.end(csv);
  }
  if (f === 'TIME_SERIES_DAILY') {
    const sy = u.searchParams.get('symbol');
    if (sy === 'RETRYME' && (retryCalls[sy] = (retryCalls[sy] || 0) + 1) <= Number(process.env.RETRYME_FAILS || 1))
      return res.end('{"Information":"Thank you for using Alpha Vantage! Our standard API call frequency is 5 calls per minute. Please slow down."}');
    if (sy === 'DAYLIMIT') return res.end('{"Information":"Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day. Please subscribe to any of the premium plans to instantly remove all daily rate limits."}');
    if (sy === 'PREMIUM') return res.end('{"Information":"This is a premium endpoint. You may subscribe to any of the premium plans to unlock it."}');
    if (u.searchParams.get('symbol') === 'ZZZZ') return res.end('{"Error Message":"Invalid API call."}');
    const ts = {}; let p = 100;
    for (let i = 0; i < 100; i++) { const d = new Date(Date.UTC(2026, 9, 16) - i * 864e5).toISOString().slice(0, 10); ts[d] = { '1. open': '' + p, '4. close': p.toFixed(2) }; p *= 1.001; }
    return res.end(JSON.stringify({ 'Meta Data': {}, 'Time Series (Daily)': ts }));
  }
  if (f === 'INCOME_STATEMENT' || f === 'BALANCE_SHEET' || f === 'CASH_FLOW' || f === 'EARNINGS') {
    const pad = { grossProfit: '1', costOfRevenue: '2', researchAndDevelopment: '3', accountsPayable: '4', depreciation: '5', dividendPayout: '6' };
    const mk = (d, o) => Object.assign({ fiscalDateEnding: d, reportedCurrency: 'USD' }, pad, o);
    const per = f === 'INCOME_STATEMENT' ? { totalRevenue: '1000', netIncome: '100', operatingIncome: '150', interestExpense: 'None' }
      : f === 'BALANCE_SHEET' ? { totalAssets: '5000', totalCurrentAssets: '2000', totalCurrentLiabilities: '1500', cashAndShortTermInvestments: '700', shortLongTermDebtTotal: '900', totalShareholderEquity: '2500', commonStockSharesOutstanding: '300' }
      : { operatingCashflow: '200', capitalExpenditures: '50' };
    if (f === 'EARNINGS') return res.end(JSON.stringify({ symbol: u.searchParams.get('symbol'), annualEarnings: [{ fiscalDateEnding: '2025-12-31', reportedEPS: '4.1', junk: 'x' }],
      quarterlyEarnings: [{ fiscalDateEnding: '2026-06-30', reportedDate: '2026-07-30', reportedEPS: '1.2', estimatedEPS: '1.1', surprise: '0.1', surprisePercentage: '9.09', reportTime: 'post-market', junk: 'x' }] }));
    return res.end(JSON.stringify({ symbol: u.searchParams.get('symbol'), annualReports: [mk('2025-12-31', per)], quarterlyReports: [mk('2026-06-30', per), mk('2026-03-31', per)] }));
  }
  if (f === 'INSIDER_TRANSACTIONS') return res.end(JSON.stringify({ data: [
    { transaction_date: '2026-09-17', ticker: 'NVDA', executive: 'KRESS, COLETTE', executive_title: 'EVP & Chief Financial Officer', security_type: 'Common', acquisition_or_disposal: 'S', shares: '20369.0', share_price: '219.0172' },
    { transaction_date: '2026-09-16', ticker: 'NVDA', executive: 'HUANG, JEN HSUN', executive_title: 'Director, President and CEO', security_type: 'Common Stock', acquisition_or_disposal: 'F', shares: '45728.0', share_price: '212.17' }] }));
  if (f === 'CONGRESS_TRADES') {
    const big = { chamber: 'HOUSE', politician: 'Hon. Rohit Khanna', politician_canonical: 'Ro Khanna', bioguide_id: 'K000389', party: 'D', state: 'CA', symbol: 'NVDA', transaction_type: 'BUY', transaction_date: '2026-09-23', notification_date: '2026-10-01', filed_date: '2026-10-07', amount_min: '1001.00', amount_max: '15000.00', owner_code: 'DEPENDENT_CHILD', asset_name: 'NVIDIA CORPORATION CMN', extraction_method: 'vision_ocr', extraction_flags: ['complete_page_coverage', 'dual_model_agreement', 'type_box_partial_transaction'], extraction_artifact_sha256: 'x'.repeat(64) };
    const old = Object.assign({}, big, { transaction_date: '2019-01-02', filed_date: '2019-02-01' });
    return res.end(JSON.stringify({ symbol: 'NVDA', trades: [big, old], trades_total_count: 2, trades_truncated: false }));
  }
  res.end('{"Information":"unknown"}');
}).listen(9101);
// Fake SEC EDGAR (port 9103): ticker map, submissions index and one Form 4 XML document.
const FORM4 = `<?xml version="1.0"?><ownershipDocument><schemaVersion>X0508</schemaVersion><documentType>4</documentType><periodOfReport>2026-09-02</periodOfReport>
<aff10b5One>1</aff10b5One><issuer><issuerCik>0001045810</issuerCik><issuerName>NVIDIA CORP</issuerName><issuerTradingSymbol>NVDA</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerCik>0001234567</rptOwnerCik><rptOwnerName>STEVENS MARK A</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isDirector>1</isDirector><isOfficer>0</isOfficer><isTenPercentOwner>0</isTenPercentOwner><isOther>0</isOther></reportingOwnerRelationship></reportingOwner>
<nonDerivativeTable><nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>2026-09-02</value></transactionDate>
<transactionCoding><transactionFormType>4</transactionFormType><transactionCode>S</transactionCode><equitySwapInvolved>0</equitySwapInvolved><footnoteId id="F1"/></transactionCoding>
<transactionAmounts><transactionShares><value>300000</value></transactionShares><transactionPricePerShare><value>226.2704</value><footnoteId id="F2"/></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
<postTransactionAmounts><sharesOwnedFollowingTransaction><value>4523977</value></sharesOwnedFollowingTransaction></postTransactionAmounts><ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature></nonDerivativeTransaction>
<nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>2026-09-03</value></transactionDate><transactionCoding><transactionFormType>4</transactionFormType><transactionCode>S</transactionCode><equitySwapInvolved>0</equitySwapInvolved></transactionCoding>
<transactionAmounts><transactionShares><value>200000</value></transactionShares><transactionPricePerShare><value>229.8705</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
<postTransactionAmounts><sharesOwnedFollowingTransaction><value>4323977</value></sharesOwnedFollowingTransaction></postTransactionAmounts></nonDerivativeTransaction></nonDerivativeTable>
<footnotes><footnote id="F1">The sales reported were effected pursuant to a Rule 10b5-1 trading plan adopted on March 12, 2026.</footnote><footnote id="F2">Weighted average price; prices ranged from $225.80 to $226.79.</footnote></footnotes>
<ownerSignature><signatureName>/s/ Attorney-in-fact</signatureName><signatureDate>2026-09-04</signatureDate></ownerSignature></ownershipDocument>`;
// FUNDCO: two fiscal years (Dec year end). Revenue switches XBRL tag between the years (Revenues, then RevenueFromContract...),
// operating cash flow exists only as year-to-date in the 10-Qs, debt is reported in different pieces in different periods.
const fact = (start, end, val, form, filed) => ({ start, end, val, accn: '0001999999-00-000000', fy: +end.slice(0, 4), fp: form === '10-K' ? 'FY' : 'Q', form, filed });
const inst = (end, val, form = '10-Q', filed = end) => ({ end, val, accn: '0001999999-00-000000', fy: +end.slice(0, 4), fp: 'Q', form, filed });
const M = 1e6;
const QF = { 2024: { q1: ['2024-01-01', '2024-03-31', '2024-05-03'], q2: ['2024-04-01', '2024-06-30', '2024-08-02'], q3: ['2024-07-01', '2024-09-30', '2024-11-01'], fy: ['2024-01-01', '2024-12-31', '2025-02-18'] },
  2025: { q1: ['2025-01-01', '2025-03-31', '2025-05-02'], q2: ['2025-04-01', '2025-06-30', '2025-08-01'], q3: ['2025-07-01', '2025-09-30', '2025-10-31'], fy: ['2025-01-01', '2025-12-31', '2026-02-20'] } };
// three single-quarter facts + one 10-K year
const flow3 = (y, q, fyv, k = 1) => [...['q1', 'q2', 'q3'].map((n, i) => fact(QF[y][n][0], QF[y][n][1], q[i] * k, '10-Q', QF[y][n][2])), fact(QF[y].fy[0], QF[y].fy[1], fyv * k, '10-K', QF[y].fy[2])];
// year-to-date facts: Q1 is 3 months, then 6 and 9 months from the start of the year
const ytd = (y, v, fyv) => [fact(QF[y].q1[0], QF[y].q1[1], v[0], '10-Q', QF[y].q1[2]), fact(QF[y].q1[0], QF[y].q2[1], v[1], '10-Q', QF[y].q2[2]), fact(QF[y].q1[0], QF[y].q3[1], v[2], '10-Q', QF[y].q3[2]), fact(QF[y].fy[0], QF[y].fy[1], fyv, '10-K', QF[y].fy[2])];
const U = (units, arr) => ({ units: { [units]: arr } });
const FUNDCO_FACTS = { cik: 1999999, entityName: 'FundCo Industries Inc', facts: {
  dei: { EntityCommonStockSharesOutstanding: U('shares', [inst('2025-02-12', 48 * M, '10-K'), inst('2025-10-25', 49.5 * M), inst('2026-02-10', 50 * M, '10-K')]) },
  'us-gaap': {
    Revenues: U('USD', flow3(2024, [100 * M, 110 * M, 120 * M], 460 * M)),
    RevenueFromContractWithCustomerExcludingAssessedTax: U('USD', flow3(2025, [120 * M, 130 * M, 140 * M], 540 * M)),
    NetIncomeLoss: U('USD', [fact('2025-01-01', '2025-03-31', 9 * M, '10-Q', '2025-04-20'), ...flow3(2024, [10 * M, 11 * M, 12 * M], 46 * M), ...flow3(2025, [12 * M, 13 * M, 14 * M], 55 * M)]),   // first fact is a stale earlier filing of Q1 2025
    OperatingIncomeLoss: U('USD', [fact(...QF[2024].fy.slice(0, 2), 60 * M, '10-K', QF[2024].fy[2]), fact(...QF[2025].fy.slice(0, 2), 80 * M, '10-K', QF[2025].fy[2])]),
    NetCashProvidedByUsedInOperatingActivities: U('USD', [...ytd(2024, [25 * M, 55 * M, 90 * M], 135 * M), ...ytd(2025, [30 * M, 70 * M, 120 * M], 180 * M)]),
    PaymentsToAcquirePropertyPlantAndEquipment: U('USD', [fact(...QF[2024].fy.slice(0, 2), 18 * M, '10-K', QF[2024].fy[2]), fact(...QF[2025].fy.slice(0, 2), 20 * M, '10-K', QF[2025].fy[2])]),
    InterestExpense: U('USD', flow3(2025, [1.2 * M, 1.3 * M, 1.2 * M], 5 * M)),
    EarningsPerShareDiluted: U('USD/shares', [...flow3(2024, [0.10, 0.11, 0.12], 0.46), ...flow3(2025, [0.12, 0.13, 0.14], 0.55)]),
    Assets: U('USD', [inst('2024-03-31', 940 * M), inst('2024-06-30', 960 * M), inst('2024-09-30', 980 * M), inst('2024-12-31', 1000 * M, '10-K'), inst('2025-03-31', 1010 * M), inst('2025-06-30', 1020 * M), inst('2025-09-30', 1030 * M), inst('2025-12-31', 1050 * M, '10-K')]),
    AssetsCurrent: U('USD', [inst('2025-12-31', 300 * M, '10-K')]),
    LiabilitiesCurrent: U('USD', [inst('2025-12-31', 200 * M, '10-K')]),
    StockholdersEquity: U('USD', [inst('2025-12-31', 400 * M, '10-K')]),
    CashAndCashEquivalentsAtCarryingValue: U('USD', [inst('2024-12-31', 60 * M, '10-K'), inst('2025-12-31', 80 * M, '10-K')]),
    ShortTermInvestments: U('USD', [inst('2025-12-31', 20 * M, '10-K')]),
    LongTermDebtNoncurrent: U('USD', [inst('2025-03-31', 0), inst('2025-12-31', 300 * M, '10-K')]),
    LongTermDebtCurrent: U('USD', [inst('2025-12-31', 50 * M, '10-K')]),
    LongTermDebt: U('USD', [inst('2025-09-30', 340 * M)]),
    ShortTermBorrowings: U('USD', [inst('2025-09-30', 20 * M), inst('2025-12-31', 25 * M, '10-K')]),
    CommercialPaper: U('USD', [inst('2025-12-31', 10 * M, '10-K')]),
    CommonStockSharesOutstanding: U('shares', [inst('2025-06-30', 49 * M)]),
    WeightedAverageNumberOfDilutedSharesOutstanding: U('shares', [fact('2025-01-01', '2025-03-31', 48.7 * M, '10-Q', '2025-05-02')]),
  } } };
const FUNDCO_SUB = { cik: '1999999', name: 'FundCo Industries Inc', sicDescription: 'Services-Prepackaged Software', fiscalYearEnd: '1231', filings: { recent: {
  accessionNumber: ['0001999999-26-000015', '0001999999-26-000010', '0001999999-25-000050', '0001999999-25-000005'], filingDate: ['2026-03-01', '2026-02-20', '2025-10-31', '2025-02-18'],
  form: ['8-K', '10-K', '10-Q', '10-K'], primaryDocument: ['fundco-8k.htm', 'fundco-20251231.htm', 'fundco-20250930.htm', 'fundco-20241231.htm'] } } };
let secHits = 0, lastUA = '';
http.createServer((req, res) => {
  if (req.url === '/hits') return res.end(JSON.stringify({ hits: secHits, ua: lastUA }));
  secHits++; lastUA = req.headers['user-agent'] || '';
  if (req.url === '/files/company_tickers.json') return res.end(JSON.stringify({ 0: { cik_str: 1045810, ticker: 'NVDA', title: 'NVIDIA CORP' }, 1: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' }, 2: { cik_str: 1999999, ticker: 'FUNDCO', title: 'FundCo Industries Inc' } }));
  if (req.url === '/submissions/CIK0001999999.json') return res.end(JSON.stringify(FUNDCO_SUB));
  if (req.url === '/api/xbrl/companyfacts/CIK0001999999.json') return res.end(JSON.stringify(FUNDCO_FACTS));
  if (req.url === '/submissions/CIK0001045810.json') return res.end(JSON.stringify({ cik: '1045810', filings: { recent: {
    accessionNumber: ['0001045810-26-000123', '0001045810-26-000100', '0001045810-25-000001'], filingDate: ['2026-09-04', '2026-08-29', '2025-01-10'],
    form: ['4', '8-K', '4'], primaryDocument: ['xslF345X05/form4.xml', 'nvda-8k.htm', 'xslF345X05/old.xml'] } } }));
  if (req.url === '/submissions/CIK0000320193.json') return res.end(JSON.stringify({ filings: { recent: { accessionNumber: [], filingDate: [], form: [], primaryDocument: [] } } }));
  if (req.url === '/Archives/edgar/data/1045810/000104581026000123/form4.xml') { res.setHeader('Content-Type', 'application/xml'); return res.end(FORM4); }
  res.statusCode = 404; res.end('not found');
}).listen(9103);
const CONSENSUS_ANSWERS = [
  'Theta is the amount an option loses each day as time passes, all else equal.',
  'Theta is the amount an option loses every day as time passes, all else equal.',
  'Bananas are yellow fruit that grow in bunches on large tropical plants.',
];
let consensusN = 0;
const lastText = j => { const c = (j.messages || []).at(-1)?.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text || '[image]').join(' ') : ''; };
const aiStats = { inflight: 0, maxInflight: 0, total: 0 };
http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/stats')) {
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(aiStats));
    if (req.url.includes('reset=1')) { aiStats.inflight = 0; aiStats.maxInflight = 0; aiStats.total = 0; }
    return;
  }
  let b = ''; req.on('data', c => b += c); req.on('end', async () => {
    const j = JSON.parse(b || '{}'), last = lastText(j), model = String(j.model || '');
    res.setHeader('Content-Type', 'application/json');
    aiStats.total++; aiStats.maxInflight = Math.max(aiStats.maxInflight, ++aiStats.inflight);
    res.on('close', () => { aiStats.inflight--; });
    if (last.includes('SLOW')) await new Promise(r => setTimeout(r, 2000));
    if (model.includes('slow')) await new Promise(r => setTimeout(r, 400));
    if (last.includes('FAIL') || model.includes('500')) { res.statusCode = 500; return res.end('{"error":"boom"}'); }
    if (last.includes('CONSENSUS')) return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: CONSENSUS_ANSWERS[consensusN++ % 3] } }] }));
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `mock(${j.model}, max=${j.max_tokens}, n=${j.messages.length}): ${last.slice(0, 40)}` } }] }));
  });
}).listen(9102);
http.createServer((req, res) => {
  req.resume(); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'fallback ok' } }] }));
  });
}).listen(9104);
// ---- Fake Alpaca (port 9105) ----
const AL_KEY = 'MOCKKEYID0000000000', AL_SECRET = 'MOCKSECRET0000000000000000000000000000', AL_PAGE = 500;
const alHits = { total: 0, badAuth: 0, bars: 0, barPages: 0, actives: 0, movers: 0, assets: 0, account: 0 };
let alRetryDone = false, alLastSymbols = '';
const rng = seed => { let a = 0; for (const ch of seed) a = (a * 31 + ch.charCodeAt(0)) >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; };
const weekdays = n => { const out = []; let d = Date.UTC(2026, 9, 30); while (out.length < n) { const w = new Date(d).getUTCDay(); if (w !== 0 && w !== 6) out.unshift(new Date(d).toISOString().slice(0, 10)); d -= 864e5; } return out; };
// Daily bars from a list of closes: high/low a little around the close, volume per bar from vols.
const mkBars = (dates, closes, vols, rand) => dates.map((t, i) => { const c = closes[i], o = i ? closes[i - 1] : c; return { t: t + 'T04:00:00Z', o: +o.toFixed(4), h: +(Math.max(o, c) * (1 + 0.004 * rand())).toFixed(4), l: +(Math.min(o, c) * (1 - 0.004 * rand())).toFixed(4), c: +c.toFixed(4), v: Math.round(vols[i]), n: 100, vw: +c.toFixed(4) }; });
// kinds: 'breakout' = 200 ordinary days, 84 very quiet days, five rising days and a last day with a volume surge to a new high;
//        'quiet' = gentle wave with steady volume;  'short' = only 60 days of history
function fakeBars(sym, kind, p0) {
  const rand = rng(sym), N = kind === 'short' ? 60 : 300, dates = weekdays(N), closes = [], vols = [];
  for (let i = 0; i < N; i++) {
    if (kind === 'breakout') {
      const rel = i < 200 ? 1 + 0.05 * Math.sin(i / 7) + 0.01 * (rand() - 0.5) : i < N - 6 ? 1 + 0.002 * (rand() - 0.5) : [1.03, 1.06, 1.09, 1.12, 1.16][i - (N - 5)] || 1;
      closes.push(p0 * (i === N - 6 ? 1 : rel)); vols.push(i === N - 1 ? 650000 : 100000 * (0.85 + 0.3 * rand()) * (i >= N - 5 ? 1.4 : 1));
    } else { closes.push(p0 * (1 + 0.03 * Math.sin(i / 9) + 0.004 * (rand() - 0.5))); vols.push(80000 * (0.85 + 0.3 * rand())); }
  }
  return mkBars(dates, closes, vols, rand);
}
const AL_STOCKS = {
  BRKO: { name: 'Breakout Robotics Inc. Common Stock', ex: 'NASDAQ', kind: 'breakout', p0: 5 },
  CALM: { name: 'Calm Water Corp', ex: 'NYSE', kind: 'quiet', p0: 8 },
  DRIFT: { name: 'Drifter Holdings Inc', ex: 'AMEX', kind: 'quiet', p0: 3 },
  FRESH: { name: 'Fresh Listing Inc', ex: 'NASDAQ', kind: 'short', p0: 4 },
  BIGC: { name: 'Big Cap Corp', ex: 'NASDAQ', kind: 'breakout', p0: 40 },
  BRKOW: { name: 'Breakout Robotics Inc. Warrant', ex: 'NASDAQ', kind: 'breakout', p0: 1.2 },
  OTCX: { name: 'Otc Penny Co', ex: 'OTC', kind: 'breakout', p0: 1.8 },
  ETFX: { name: 'Small Cap Income Fund ETF', ex: 'ARCA', kind: 'breakout', p0: 10 },
  CHEAP: { name: 'Sub Dollar Inc', ex: 'NASDAQ', kind: 'breakout', p0: 0.7 },
  PRICEY: { name: 'Pricey Corp', ex: 'NYSE', kind: 'quiet', p0: 33 },
  RETRYAL: { name: 'Retry Alpaca Inc', ex: 'NYSE', kind: 'quiet', p0: 6 },
  NOBARS: { name: 'No Bars Inc', ex: 'NYSE', kind: 'quiet', p0: 6 },
};
const alBars = {}; for (const [k, v] of Object.entries(AL_STOCKS)) if (k !== 'NOBARS') alBars[k] = fakeBars(k, v.kind, v.p0);
const alLast = k => alBars[k][alBars[k].length - 1].c;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('Content-Type', 'application/json');
  if (u.pathname === '/hits') return res.end(JSON.stringify({ ...alHits, lastSymbols: alLastSymbols }));
  alHits.total++;
  if (u.pathname === '/v2/account') {   // used by the admin "Test keys" button: 200 for the mock keys, 401 for anything else (not counted as badAuth)
    alHits.account++;
    const ok = req.headers['apca-api-key-id'] === AL_KEY && req.headers['apca-api-secret-key'] === AL_SECRET;
    res.statusCode = ok ? 200 : 401;
    return res.end(ok ? JSON.stringify({ id: 'acct-1', account_number: 'PAMOCK', status: 'ACTIVE', currency: 'USD', buying_power: '100000' }) : '{"message":"unauthorized."}');
  }
  if (req.headers['apca-api-key-id'] !== AL_KEY || req.headers['apca-api-secret-key'] !== AL_SECRET) { alHits.badAuth++; res.statusCode = 403; return res.end('{"message":"forbidden."}'); }
  if (u.pathname === '/v2/stocks/bars') {
    alHits.bars++;
    const q = u.searchParams, syms = (q.get('symbols') || '').split(',').filter(Boolean);
    if (q.get('timeframe') !== '1Day' || q.get('feed') !== 'iex' || q.get('adjustment') !== 'split' || !q.get('start')) { res.statusCode = 422; return res.end('{"message":"bad params"}'); }
    if (syms.length > 50) { res.statusCode = 422; return res.end('{"message":"too many symbols"}'); }
    if (syms.includes('RETRYAL') && !alRetryDone) { alRetryDone = true; res.statusCode = 429; return res.end('{"message":"too many requests"}'); }
    alHits.barPages++; alLastSymbols = syms.join(',');
    const flat = []; for (const s of syms) for (const b of alBars[s] || []) flat.push([s, b]);
    const off = q.get('page_token') ? Number(String(q.get('page_token')).replace(/^pg/, '')) : 0, page = flat.slice(off, off + Math.min(AL_PAGE, Number(q.get('limit')) || AL_PAGE)), bars = {};
    for (const [s, b] of page) (bars[s] || (bars[s] = [])).push(b);
    return res.end(JSON.stringify({ bars, next_page_token: off + page.length < flat.length ? 'pg' + (off + page.length) : null }));
  }
  if (u.pathname === '/v1beta1/screener/stocks/most-actives') {
    alHits.actives++;
    return res.end(JSON.stringify({ most_actives: ['BRKO', 'CALM', 'DRIFT', 'BIGC', 'OTCX', 'BRKOW', 'ETFX', 'CHEAP', 'FRESH', 'GHOST'].map((symbol, i) => ({ symbol, volume: 9000000 - i * 500000, trade_count: 40000 - i * 1000 })), last_updated: '2026-10-30T20:00:00Z' }));
  }
  if (u.pathname === '/v1beta1/screener/stocks/movers') {
    alHits.movers++;
    return res.end(JSON.stringify({ gainers: [{ symbol: 'BRKO', percent_change: 6.42, change: 0.35, price: alLast('BRKO') }, { symbol: 'PRICEY', percent_change: 9.1, change: 2.75, price: 33 }, { symbol: 'DRIFT', percent_change: 1.2, change: 0.04, price: alLast('DRIFT') }],
      losers: [{ symbol: 'CALM', percent_change: -3.3, change: -0.27, price: 7.9 }], market_type: 'stocks', last_updated: '2026-10-30T20:00:00Z' }));
  }
  if (u.pathname === '/v2/assets') {
    alHits.assets++;
    return res.end(JSON.stringify(Object.entries(AL_STOCKS).map(([symbol, v], i) => ({ id: 'id-' + i, class: 'us_equity', exchange: v.ex, symbol, name: v.name, status: 'active', tradable: true, marginable: true, shortable: false, easy_to_borrow: false, fractionable: true, attributes: [] }))
      .concat([{ id: 'x1', class: 'us_equity', exchange: 'NASDAQ', symbol: 'DEADCO', name: 'Dead Co', status: 'active', tradable: false }])));
  }
  res.statusCode = 404; res.end('{"message":"not found"}');
}).listen(9105);
console.log('mocks up');
