// Free Solana Hourly Bars Sprint entrypoint: the vendored bars shim
// handles the replay protocol; createMirrorPrune decides the trades.
import { runBars } from './vendor/makefun-bars.ts';
import { createMirrorPrune } from './strategy.ts';

await runBars(createMirrorPrune());
