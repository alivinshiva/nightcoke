import { main } from "./cli.js";

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`nightcoke: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
