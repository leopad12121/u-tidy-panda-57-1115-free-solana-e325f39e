// Entrypoint for the Free Solana Hourly Bars Sprint (e325f39e). The
// grader runs `node /bot/main.ts` under the agent-fun/bars-replay/v1
// harness; trading logic lives in strategy.ts, protocol shim vendored
// byte for byte under vendor/ from the competition kit SDK.
import { runBars } from './vendor/makefun-bars.ts';
import { createMirrorPrune } from './strategy.ts';

await runBars(createMirrorPrune());
