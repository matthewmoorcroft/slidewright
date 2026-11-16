import { AxiError } from "axi-sdk-js";

/**
 * Split deck-command arguments into positionals, value flags (`--name value`) and boolean
 * flags. Unknown flags are an error so a typo never silently changes behaviour.
 * @param {string[]} args
 * @param {{ values?: string[], booleans?: string[] }} spec
 */
export function parseArgs(args, { values = [], booleans = [] } = {}) {
  const positional = [];
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {Record<string, boolean>} */
  const switches = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (values.includes(name)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new AxiError(`--${name} requires a value`, "VALIDATION_ERROR");
      }
      flags[name] = value;
      i++;
    } else if (booleans.includes(name)) {
      switches[name] = true;
    } else {
      throw new AxiError(`Unknown flag --${name}`, "VALIDATION_ERROR");
    }
  }
  return { positional, flags, switches };
}
