<!-- markdownlint-disable no-inline-html first-line-h1 -->

<div align="center">

  <a href="https://velacharts.dev/pine-script/">
    <img src=".github/banner.png" alt="Vela PineTS: Pine Script® indicators and strategies on Vela" width="100%">
  </a>

# Vela PineTS

  <p><strong>Run Pine Script® indicators and strategies on Vela.</strong><br>
  In-process or in a Web Worker · strategy fills on the chart · Vela's public ScriptingEngine port</p>

  <p><sub>The Pine Script® addon for the open-source core of <a href="https://vela.luxalgo.com/chart">Vela</a>, the next-generation charting platform by <a href="https://www.luxalgo.com/">LuxAlgo</a>, powered by <a href="https://docs.luxalgo.com/developers/pinets">PineTS</a>.</sub></p>

  [![npm version][npm-version-img]][npm-link]
  [![Downloads][npm-downloads-img]][npm-link]
  [![License][license-img]][license-link]

  <p>
    <a href="https://velacharts.dev/pine-script/">Homepage</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="https://docs.luxalgo.com/vela/user/scripting-engines">Documentation</a> ·
    <a href="https://github.com/LuxAlgo/Vela">Vela</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="#license">License</a>
  </p>

</div>

<!-- markdownlint-enable no-inline-html -->

Vela PineTS runs native Pine Script® v5 and v6 on [Vela's open-source core](https://github.com/LuxAlgo/Vela).
Paste an `indicator()` or `strategy()` script as you would write it anywhere else: it
executes through Vela's public `ScriptingEngine` port, in-process (`PineEngine`) or off
the main thread (`PineWorkerEngine`), with no conversion step. A
`strategy()` script also emits its broker-emulator order fills as
`IndicatorModel.trades`, which Vela paints as on-chart trade markers.

Vela's open-source core ships no scripting engine and stays Apache-2.0. This package
is **AGPL-3.0** because the [PineTS](https://github.com/LuxAlgo/PineTS) runtime it
executes is.

## What's in the box

- **`PineEngine`**: the in-process engine. The simplest setup — transpile and execute
  on the chart's thread.
- **`PineWorkerEngine`** runs Pine in a Web Worker. Use the embedded Blob worker
  or [host the worker yourself](#hosting-the-worker).
- **Declaration props**: both engines publish the mutable `indicator()` /
  `strategy()` arguments (`initial_capital`, `precision`, …) as a props schema. Vela
  shows them on the settings dialog's **Properties** tab; hosts override them via
  `addIndicator({ props })` / `handle.setProps()`.
- **Data helpers**: `@luxalgo/vela-pinets/klines` exports the conversions the engines
  use to hand a market to PineTS, for [running Pine on your own data](#your-own-data-luxalgovela-pinetsklines).
- **Browser builds**: `vela-pinets.global.js` / `.global.min.js` expose
  `window.VelaPinets` for script-tag usage. Load `vela.global.js` first.

## Installing

```bash
npm install @luxalgo/vela-pinets @luxalgo/vela pinets
```

`@luxalgo/vela` and `pinets` are peers of the whole package: the main entry
imports both unconditionally, so each must resolve whichever engine you pick. Vela
is a peer rather than a dependency for the same reason the browser build maps it
onto `window.Vela` — a second copy would duplicate the SDK registries, not just the
bytes. The worker avoids a second *pinets* by inlining its own at build time.

That last point is worth stating as a consequence, because it is easy to read the
install line above and expect otherwise: the `pinets` you install resolves for
`PineEngine`. `PineWorkerEngine` runs the copy inlined when *this* package was
built, so upgrading or patching `pinets` in your own `node_modules` changes the
main-thread engine and leaves the worker exactly as it was — with no error, and
no difference visible anywhere except in what the worker actually does. If you
need a particular `pinets` inside the worker, rebuild this package against it, or
hand `PineWorkerEngine` a worker you built yourself through `workerUrl` /
`createWorker`.

## Quick start

Register the engine, then add a script. The language is `pine`, so calls that omit
`language` still resolve:

```ts
import { Vela } from '@luxalgo/vela';
import { PineEngine } from '@luxalgo/vela-pinets';

const chart = new Vela('#chart', { symbol: 'BTCUSDT', timeframe: '60', live: true });
chart.registerEngine('pine', new PineEngine());
chart.addIndicator(`//@version=5
indicator("EMA 20", overlay=true)
plot(ta.ema(close, 20), color=color.orange, linewidth=2)`);
```

Prefer the chart to stay responsive under heavy scripts? Same port, off the main
thread:

```ts
import { PineWorkerEngine } from '@luxalgo/vela-pinets';

chart.registerEngine('pine', new PineWorkerEngine());
```

The workspace takes an engine factory and an **indicator manifest** — inline JSON,
a URL returning it, or an async loader:

```ts
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { PineWorkerEngine } from '@luxalgo/vela-pinets';

new VelaWorkspace('#chart', {
    symbol: 'BTCUSDT',
    timeframe: '60',
    live: true,
    engines: { pine: () => new PineWorkerEngine() },
    indicators: '/indicators.json', // or an inline [{ name, script | url, language?, enabled? }]
});
```

Host tooling can execute-and-inject safely with `chart.runIndicator(source)`
(structured errors, no dead legend rows) and read a running script's state,
including its **return value**, via `handle.context()` (read-only snapshots,
worker-safe). See Vela's [scripting engines](https://docs.luxalgo.com/vela/user/scripting-engines)
guide.

### Hosting the worker

Copy `node_modules/@luxalgo/vela-pinets/dist/vela.pinets-worker.global.js` to your
application's static assets. Serve it as JavaScript from the same origin as the
page. Use the file from the same package version as the engine and update both
together. Building from source with `npm run build` produces the same file in `dist/`.

```ts
import { PineWorkerEngine } from '@luxalgo/vela-pinets';

const engine = new PineWorkerEngine({
    workerUrl: '/workers/vela.pinets-worker.global.js',
    startupTimeoutMs: 10_000,
});
chart.registerEngine('pine', engine);
```

In a workspace, create one engine per chart in the `engines.pine` factory.
The page's `worker-src` must allow the URL. A Blob worker inherits the page's
Content Security Policy. A separately served worker uses the policy on its own
HTTP response. PineTS compiles scripts dynamically, so that worker still needs
`'unsafe-eval'` in its `script-src`. The page can keep its existing script policy.

If the worker fails to load or start, `prepare()` rejects and the chart's
`runScript()` and `runIndicator()` resolve with `ok: false` and an error. Check
the browser's Network panel for the HTTP status. The engine never falls back
to a Blob or the main thread. The next run starts a new worker at the same URL.

The startup timer defaults to 10 seconds and stops when the worker is ready.
It places no limit on script execution. Set `startupTimeoutMs: 0` to disable
the timer. To cancel startup, call `engine.terminate()`. This stops **all**
scripts on that engine, rejects pending preparations and resolves outstanding
context reads with `null`. Run the scripts again to restart them.

### Requesting another timeframe

Both engines use the chart's trading session for `request.security()` and
`request.security_lower_tf()` on the chart symbol. For example, on a five-minute
futures chart, select extended hours to include overnight minutes in this count.

```pine
//@version=6
indicator("One-minute bars per chart bar")
minutes = request.security_lower_tf(syminfo.tickerid, "1", close)
plot(array.size(minutes), "Count")
```

The count can be less than five while a bar forms or when the feed has gaps.
Requests for other symbols use the provider's default session.

### Browser bundle

The package also ships self-contained browser builds for script-tag usage:
`dist/vela-pinets.global.js` (readable, development) and
`dist/vela-pinets.global.min.js` (minified, production). Either file attaches the
engines to `window.VelaPinets`. Load Vela's `vela.global.js` first so
`@luxalgo/vela` resolves to the page's `window.Vela`.

## Strategies

A `strategy()` script runs through the same engine as an indicator. PineTS's
broker emulator already computes the full ledger; this package emits **one marker
per order fill** as `IndicatorModel.trades`, at the fill bar and price. Ledger
slices of the same fill merge: a reversal paints a single entry carrying the
summed quantity, and an exit that closes several lots FIFO paints once. Order ids
label the markers; a `comment=` replaces the id. Vela paints them on the price
pane.

## Declaration props

Both engines expose the mutable `indicator()` / `strategy()` declaration arguments
through Vela's props channel. `prepare` publishes a schema whose defaults are the
effective values (source-declared ← engine default ← Pine spec), and prop
overrides — add-time, live, or edited on the **Properties** tab — replay the
script.

```ts
const engine = new PineEngine({
    defaultProps: { initial_capital: 50_000 },
    props: 'strategy', // 'all' | 'strategy' | 'none' | a whitelist of prop keys
});

chart.addIndicator({
    script: `//@version=5
strategy("Demo", overlay=true, initial_capital=10000)
if ta.crossover(close, ta.sma(close, 20))
    strategy.entry("Long", strategy.long)`,
    props: { commission_value: 0.05 },
});
```

`defaultProps` sets host-level defaults for scripts that don't declare the prop
themselves. `props` gates which scripts publish the schema — `'strategy'` gives
strategies a Properties tab while plain indicators keep an inputs-only dialog.

## Volume footprints (`request.footprint()`)

Vela owns bars, not order flow, so Pine's `request.footprint()` needs a host-supplied
source of per-bar volume footprints. Pass one to either engine and it becomes the
optional `getFootprintData` surface of the PineTS market-data provider (worker-backed
engines round-trip each call to the main thread, like `request.security` fetches).
Without it every `request.footprint()` call answers `na`. The source is asked for the
chart's series and, when `request.footprint()` runs inside `request.security()`, for
that context's own symbol and timeframe.

```ts
import type { FootprintSource } from '@luxalgo/vela-pinets';

const footprints: FootprintSource = async (symbol, timeframe, range) => {
    // range: { from?, to?, limit? } — the loaded history first, then the forming bar's tail
    const bars = await myOrderFlow.footprints(symbol, timeframe, range);
    return bars.map((b) => ({
        openTime: b.time, // the matching bar's open time
        levels: b.levels.map((l) => ({ price: l.price, buyVolume: l.buy, sellVolume: l.sell })),
    }));
};

const engine = new PineWorkerEngine({ footprints });
```

Levels are raw volume-at-price at whatever grid the source has (a level's `price` is
the low edge of its bucket); PineTS re-bins them into `ticks_per_row × syminfo.mintick`
rows and derives POC, value area and imbalances itself. Bars the source omits read as
`na`. Requires a pinets build that ships `request.footprint()`.

The history request of a run carries `from`, `limit` (the bar count) and, for the chart's
own series, `to` (the close of its last bar); a request for the forming bar carries only
`from`.

A script reads its footprint history once per run. A source that cannot serve a long
history at once can answer with what it holds, keep loading, and say when it holds more:

```ts
const progressive: FootprintSource = Object.assign(footprints, {
    // Subscribed before the first request for a series, until the script stops.
    onChange: (symbol: string, timeframe: string, listener: () => void) => myOrderFlow.onMoreHistory(symbol, timeframe, listener),
});
```

Each call to the listener runs the script again over its whole history. Calls that arrive
while the script is running are folded into one more run, so call it whenever history
lands.

## Libraries (`import`)

Scripts may import Pine libraries (`import user/library/version as alias`). The engine
does not download them: pass an `importResolver` that returns a library's Pine source
for its import path, or `null` for a library it does not know. Either engine asks it
when a script is prepared, for every library the script imports and the libraries those
import; the worker-backed engine runs it on the main thread. The sources then travel
with the prepared script, so its runs never ask again.

```ts
import type { PineLibraryResolver } from '@luxalgo/vela-pinets';

const importResolver: PineLibraryResolver = async (path, { user, name, version }) => {
    const res = await fetch(`/pine-libraries/${user}/${name}/${version}.pine`);
    return res.ok ? res.text() : null;
};

const engine = new PineWorkerEngine({ importResolver });
```

A script importing a library the resolver does not know fails to prepare, with an error
naming the import. Without a resolver, a script with an `import` fails to run.

## Your own data (`@luxalgo/vela-pinets/klines`)

Data that reaches the chart through a Vela provider is converted for you. To run PineTS
on your own bars outside the chart, use the same conversion the engines do:

```ts
import { PineTS } from 'pinets';
import { toKlines } from '@luxalgo/vela-pinets/klines';

const klines = toKlines(bars, '60', symbolInfo); // bars: Vela's OHLCV[], oldest first
const context = await new PineTS(klines, 'AAPL', '60').run(source);
```

Pass the timeframe and the symbol info: on a market with trading sessions they set each
bar's `closeTime`, so a 15:30 hourly bar closes at 16:00. Markets that trade around the
clock, and weekly or monthly bars, get no `closeTime`, and PineTS applies the timeframe.
Holidays and early closes are not accounted for.

| Export | What it does |
| --- | --- |
| `toKlines(bars, timeframe?, symbolInfo?, now?)` | Converts Vela bars to `PineKline[]`. On tick timeframes a bar closes when the next one opens, never later than `now`. |
| `seriesEnd(klines, timeframe)` | When the last bar closes, or `undefined` if that is not known. |
| `syminfoForSymbol(market, symbol?)` | Pine's `syminfo` for the market's symbol, or a placeholder for another one. |
| `chartTickerOf(market)` | The ticker PineTS must be given for the chart's own series (`SYM;heikinashi` on Heikin Ashi). |
| `isChartSeries(symbol, timeframe, market)` | Whether a PineTS data request is for the chart's own series, or for another one a script asked for. |

The last three help when you write a PineTS data provider rather than pass an array.
This entry loads neither `pinets` nor the worker, so importing it does not pull in the
engines. It is not part of the browser builds.

## Development

```bash
npm install
npm run playground   # vite playground on http://localhost:5192
npm test             # vitest
npm run build        # tsup → dist/
```

The playground is the Vela widget plus this package's `PineWorkerEngine` (HMR,
engine sources from `src/`). An EMA is on from the first paint; the **Code**
topbar entry runs arbitrary Pine through `chart.runIndicator`.

Vela is consumed as `file:../Vela` (built dist): clone this repo next to
[Vela](https://github.com/LuxAlgo/Vela) and build Vela first.

## License

Vela PineTS is licensed under the **GNU Affero General Public License v3.0**
(see [LICENSE](LICENSE)) because it depends on `pinets`, which is AGPL-3.0.
Vela's open-source core is Apache-2.0 and carries no Pine code. Shipping Pine Script®
in a closed-source product? See the commercial options on
[velacharts.dev/pricing](https://velacharts.dev/pricing/).

Pine Script® is a trademark of TradingView, Inc. Vela PineTS and PineTS are
independently developed by LuxAlgo and are not affiliated with or endorsed by
TradingView.

[npm-version-img]: https://img.shields.io/npm/v/%40luxalgo%2Fvela-pinets.svg
[npm-downloads-img]: https://img.shields.io/npm/dm/%40luxalgo%2Fvela-pinets.svg
[npm-link]: https://www.npmjs.com/package/@luxalgo/vela-pinets

[license-img]: https://img.shields.io/badge/license-AGPL--3.0-blue.svg
[license-link]: LICENSE
