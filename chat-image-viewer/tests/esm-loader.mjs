import { register } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const target = path.resolve(parentDir, specifier);
    if (!existsSync(target) && existsSync(`${target}.js`)) {
      return nextResolve(pathToFileURL(`${target}.js`).href, context);
    }
  }
  return nextResolve(specifier, context);
}
