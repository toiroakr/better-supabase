import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * Type-checks the declarations of every published better-supabase entry point
 * with `skipLibCheck: false`, on TypeScript 7.0 and 7.1. An error in
 * better-supabase's own `dist` fails the run. An error in a dependency's
 * declarations is printed with its upstream issue and does not fail it: a
 * consumer cannot fix those either, and `skipLibCheck: true` hides them.
 */

const here = import.meta.dirname;
const work = join(here, "tmp");
const require = createRequire(import.meta.url);

const tscFrom = (resolve: (id: string) => string): string =>
  join(dirname(resolve("typescript/package.json")), "bin", "tsc");

const compilers = {
  "7.0": tscFrom(require.resolve),
  "7.1": tscFrom(createRequire(join(here, "../ts-7.1/package.json")).resolve),
};

/** Dependency declarations known to fail, with the issue that tracks each. */
const KNOWN: readonly { readonly path: RegExp; readonly upstream: string }[] = [
  {
    path: /@supabase\/auth-js\/.*webauthn\.dom\.d\.ts$/,
    upstream:
      "https://github.com/supabase/supabase-js/issues/2974 (fix in https://github.com/supabase/supabase-js/pull/2629)",
  },
  {
    path: /@workflow\/core\//,
    upstream: "Request.duplex is not in the DOM lib TypeScript ships",
  },
  {
    path: /\/next\/dist\//,
    upstream:
      "Next.js declarations name internal and optional modules (react-server-dom-*, sharp, webpack)",
  },
];

/** An `exports` target: conditions with `types`, or a plain path or `null`. */
interface ExportTarget {
  readonly types?: string;
}

// SAFETY: the package's own manifest; a string or null target reads `types`
// as undefined, which the filter below drops.
const manifest = JSON.parse(
  readFileSync(require.resolve("better-supabase/package.json"), "utf-8"),
) as { readonly exports: Readonly<Record<string, ExportTarget | null>> };

const subpaths = Object.entries(manifest.exports)
  // The mapper-only bridge is checked with a real schema in tests/types/ts-7.1.
  .filter(
    ([subpath, target]) =>
      subpath !== "./schema-types" && target?.types !== undefined,
  )
  .map(([subpath]) => `better-supabase${subpath.slice(1)}`);

rmSync(work, { recursive: true, force: true });

mkdirSync(work, { recursive: true });

writeFileSync(
  join(work, "entry.ts"),
  `${subpaths.map((subpath, index) => `export type * as e${String(index)} from "${subpath}";`).join("\n")}\n`,
);

writeFileSync(
  join(work, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      strict: true,
      module: "nodenext",
      moduleResolution: "nodenext",
      target: "es2024",
      lib: ["ES2024", "ESNext.Disposable", "DOM", "DOM.Iterable"],
      types: ["node"],
      skipLibCheck: false,
      noEmit: true,
    },
    files: ["entry.ts"],
  }),
);

const ERROR =
  /^(?<file>[^\s(][^(]*)\(\d+,\d+\): error (?<code>TS\d+): (?<text>.*)$/gm;

let failed = false;

for (const [version, tsc] of Object.entries(compilers)) {
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", join(work, "tsconfig.json")],
    { encoding: "utf-8" },
  );

  const output = `${result.stdout}${result.stderr}`;
  const errors = [...output.matchAll(ERROR)].map((match) => match.groups ?? {});

  // An entry point that does not resolve fails in entry.ts itself.
  const own = errors.filter(
    (error) =>
      error["file"]?.includes("packages/better-supabase/") === true ||
      error["file"]?.endsWith("entry.ts") === true,
  );

  const dependency = errors.filter((error) => !own.includes(error));

  console.log(
    `TypeScript ${version}: ${String(subpaths.length)} entry points, ${String(own.length)} errors in better-supabase, ${String(dependency.length)} in dependencies`,
  );

  for (const error of own) {
    console.error(`  ${error["file"]}: ${error["code"]} ${error["text"]}`);
  }

  for (const error of dependency) {
    const file = error["file"] ?? "";
    const known = KNOWN.find((entry) => entry.path.test(file));
    const name = file.replace(/^.*node_modules\//, "");

    console.log(
      `  dependency ${name}: ${error["code"]}${known ? ` (${known.upstream})` : " (not tracked yet)"}`,
    );
  }

  if (result.status !== 0 && errors.length === 0) {
    console.error(output);
    failed = true;
  }

  failed ||= own.length > 0;
}

rmSync(work, { recursive: true, force: true });

if (failed) {
  process.exitCode = 1;
}
