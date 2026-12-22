// Every command of `tg`, registered into registry.ts's tree by importing its module.
import "./commands.ts";
import "./compat.ts";
import "./dev.ts";
import "./devtest.ts";
import "./mod-attest.ts";
import "./mod-fetch.ts";
import "./mod-proxy.ts";
import "./mod-proxy-admin.ts";
import "./mod-review.ts";
import "./ui.ts";
import "./web.ts";
import { run, type Out } from "./registry.ts";

/** Run one command line; resolves to the exit code. `capture` receives the output that would go to stdout. */
export const main = (argv: string[], capture?: Out): Promise<number> => run(argv, capture);
