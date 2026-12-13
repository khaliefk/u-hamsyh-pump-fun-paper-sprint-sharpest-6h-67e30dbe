// Entrypoint: hand the strategy in strategy.ts to the vendored replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
