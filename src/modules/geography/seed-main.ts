/**
 * The entry point, and nothing else.
 *
 * Same shape as `bootstrap/main.ts`: importing the command in a test must not
 * open a pool, and a file whose only job is to run cannot mistake itself for a
 * library.
 */
import { CliUsageError, main } from "./seed-cli.js";

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(error instanceof CliUsageError ? error.exitCode : 1);
  });
