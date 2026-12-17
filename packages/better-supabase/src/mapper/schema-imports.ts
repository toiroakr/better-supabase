import { dirname, resolve } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

import { importPath } from "../cli/core/io.ts";

/**
 * The cached module is rendered as if it lived next to generated.ts. Its
 * project-local imports must still resolve there when served from the package.
 */
export function rebaseSchemaImports(
  text: string,
  from: string,
  to: string,
): string {
  if (!text.includes("./")) {
    return text;
  }

  const parsed = parseSync("schema.ts", text, { sourceType: "module" });

  const imports = parsed.module.staticImports.map(
    ({ moduleRequest }) => moduleRequest,
  );

  if (text.includes("import(")) {
    new Visitor({
      TSImportType({ source }) {
        imports.push(source);
      },
    }).visit(parsed.program);
  }

  let rebased = text;

  for (const { start, end, value } of imports.toSorted(
    (a, b) => b.start - a.start,
  )) {
    if (value.startsWith("./") || value.startsWith("../")) {
      const specifier = importPath(to, resolve(dirname(from), value));
      rebased =
        rebased.slice(0, start) +
        JSON.stringify(specifier) +
        rebased.slice(end);
    }
  }

  return rebased;
}
