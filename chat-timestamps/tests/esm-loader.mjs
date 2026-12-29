import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "react-native") {
    return {
      shortCircuit: true,
      url: "data:text/javascript,export const Platform = { OS: 'web' };",
    };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const target = path.resolve(parentDir, specifier);
    if (!existsSync(target) && existsSync(`${target}.js`)) {
      return nextResolve(pathToFileURL(`${target}.js`).href, context);
    }
  }
  return nextResolve(specifier, context);
}
