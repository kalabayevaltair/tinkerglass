// tg — tinkerglass CLI. Every command supports --json; exit code 0 = success.
// The commands are declared in the modules cli.ts imports; registry.ts holds the Commander tree.
import { main } from "./cli.ts";

// Exit once stdout and stderr have flushed: writes to a pipe are asynchronous, and exiting at once
// would cut off piped output (`tg dev shell … | wc -c`) at the pipe's buffer size. A reader that
// stopped draining must not hold the exit: the wait is bounded.
const FLUSH_MS = 2000;
const flushed = (s: NodeJS.WriteStream) => Promise.race([
  new Promise<void>((done) => s.write("", () => done())),
  new Promise<void>((done) => setTimeout(done, FLUSH_MS).unref()),
]);
main(process.argv.slice(2)).then(async (code) => {
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
});
