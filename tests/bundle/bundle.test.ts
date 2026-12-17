import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { rolldown } from "rolldown";
import { beforeAll, describe, expect, it } from "vitest";

import { keptMeasurement } from "./keep-baseline.ts";

const PACKAGE = resolve(import.meta.dirname, "../../packages/better-supabase");
const CLI_BIN = resolve(PACKAGE, "dist/cli/bin.js");
const SHIM = resolve(PACKAGE, "bin/better-supabase.js");
const MAPPER_BIN = resolve(PACKAGE, "dist/mapper/bin.js");

/** The region comments Rolldown leaves around each source module in a chunk. */
const COMMAND_REGION = /^\/\/#region (src\/cli\/commands\/\S+)/gm;
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\(\s*)"([^"]+)"/g;

/**
 * The CLI's startup cost: what `better-supabase --version` loads before any
 * command.
 */
const CLI_STARTUP = "better-supabase CLI (startup)";

/** What tsc loads when it starts the content mapper for a project. */
const MAPPER_STARTUP = "content mapper (startup)";

/** Node-only closures that no subpath exports. */
const NODE_CLOSURES = new Set([CLI_STARTUP, MAPPER_STARTUP]);
const BASELINE = resolve(import.meta.dirname, "baseline.json");
const SHIPPED_BASELINE = resolve(import.meta.dirname, "baseline-shipped.json");
const WORK = resolve(import.meta.dirname, "tmp");

/**
 * App-shaped imports, bundled and minified the way an app's bundler would. The
 * closure sizes above gzip each unminified file on its own and count every
 * export of an entry, so they run several times larger than what these ship.
 * Each one imports the fixture schema's metadata, as an app imports its own.
 */
const CONSUMERS = {
  "next + client": `
import { defineSchema, createSupabase } from "better-supabase";
import { createClient } from "better-supabase/client";
import { createNext } from "better-supabase/next";
import meta from "./generated.meta.js";
const betterSupabase = createSupabase(defineSchema(meta));
export const next = createNext(betterSupabase);
export const customers = () =>
  createClient(betterSupabase).db.customers.list({ where: { name: "Acme" } });
`,
  // One member of createNext per consumer. createNext returns one object, so
  // each member costs the whole entry today; these entries are the numbers a
  // split of createNext has to beat (the closure of the entry, per member).
  "createNext member: tenant": `
import { defineSchema, createSupabase } from "better-supabase";
import { createNext } from "better-supabase/next";
import meta from "./generated.meta.js";
const bsb = createNext(createSupabase(defineSchema(meta)), { tenants: { resolve: {} } });
export const page = (org) => bsb.tenant(org, undefined, { tables: ["customers"] });
`,
  "createNext member: action": `
import { defineSchema, createSupabase } from "better-supabase";
import { createNext } from "better-supabase/next";
import meta from "./generated.meta.js";
const bsb = createNext(createSupabase(defineSchema(meta)));
export const act = bsb.action({}, async () => null);
`,
  "next proxy": `
import { defineSchema, createSupabase } from "better-supabase";
import { createProxy } from "better-supabase/next/proxy";
import meta from "./generated.meta.js";
export const proxy = createProxy(createSupabase(defineSchema(meta)));
`,
  hono: `
import { defineSchema, createSupabase } from "better-supabase";
import { createHono } from "better-supabase/hono";
import meta from "./generated.meta.js";
export const hono = createHono(createSupabase(defineSchema(meta)));
`,
  "react + query": `
import { defineSchema, createSupabase } from "better-supabase";
import { createClient } from "better-supabase/client";
import { createQueries, invalidateOnMutation } from "better-supabase/query";
import { BetterSupabaseProvider, createHooks } from "better-supabase/react";
import meta from "./generated.meta.js";
const betterSupabase = createSupabase(defineSchema(meta));
const client = createClient(betterSupabase);
export const hooks = createHooks();
export const queries = createQueries(betterSupabase, client.db);
export { BetterSupabaseProvider, invalidateOnMutation };
`,
  // An app that wires blocks into the browser client, as the generated
  // `client.ts` does: every manifest it names ships (ADR 0232).
  "saas client with blocks": `
import { defineSchema, createSupabase } from "better-supabase";
import { defineBlocks } from "better-supabase/blocks";
import { commentsBlock } from "better-supabase/blocks/comments";
import { metricsBlock } from "better-supabase/blocks/metrics";
import { notificationsBlock } from "better-supabase/blocks/notifications";
import { permissionsBlock } from "better-supabase/blocks/permissions";
import { settingsBlock } from "better-supabase/blocks/settings";
import { trashBlock } from "better-supabase/blocks/trash";
import { createClient } from "better-supabase/client";
import meta from "./generated.meta.js";
const betterSupabase = createSupabase(defineSchema(meta));
const blocks = defineBlocks({}, {
  comments: commentsBlock,
  metrics: metricsBlock,
  notifications: notificationsBlock,
  permissions: permissionsBlock,
  settings: settingsBlock,
  trash: trashBlock,
});
export const bsb = createClient(betterSupabase);
export { blocks };
`,
  // A client component that builds one block's controller and nothing else.
  "one block controller": `
import { createCommentsController } from "better-supabase/blocks/comments";
export { createCommentsController };
`,
  // The Expo app: the native client, the native React helpers and PowerSync.
  "client/native + react/native + powersync": `
import { defineSchema, createSupabase } from "better-supabase";
import { createNativeClient, syncQueryWithApp } from "better-supabase/client/native";
import { powersyncEngine } from "better-supabase/powersync";
import { OfflineBoundary, nativePermissions } from "better-supabase/react/native";
import meta from "./generated.meta.js";
const betterSupabase = createSupabase(defineSchema(meta));
export const open = (supabase) =>
  createNativeClient(betterSupabase, supabase, {
    engine: powersyncEngine(supabase),
  });
export { syncQueryWithApp, OfflineBoundary, nativePermissions };
`,
} satisfies Readonly<Record<string, string>>;

/**
 * Growth allowed before the size check fails: 5% or 256 bytes, whichever is
 * larger.
 */
const TOLERANCE = { ratio: 0.05, bytes: 256 };

/** Slack around a committed gzip size: 5% or 256 bytes, whichever is larger. */
function byteRoom(before: number): number {
  return Math.max(TOLERANCE.bytes, before * TOLERANCE.ratio);
}

/**
 * The file `update` writes. A size inside the slack keeps its committed number,
 * so a pull request does not rewrite the baseline for noise.
 */
function recordedBaseline(
  sizes: Readonly<Record<string, number>>,
  previous: Readonly<Record<string, number>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(sizes)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, size]) => [
        name,
        keptMeasurement(previous[name], size, byteRoom),
      ]),
  );
}

/**
 * Dependencies that only the CLI and the Node entries import (ADR 1171). A
 * runtime entry that reaches one would ship a native binding or WASM.
 */
const CLI_DEPENDENCIES = new Set([
  "@supabase/pg-delta",
  "@supabase/pg-parser",
  "@supabase/pg-topo",
  "oxc-parser",
]);

/**
 * Entries that may use Node built-ins. Everything else must run on any WinterTC
 * runtime.
 */
const NODE_ENTRIES = new Set([
  "./cli",
  "./nestjs",
  "./node",
  "./postgres",
  "./testing",
  "./workflow-sdk/world",
  "./eve",
]);

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

/**
 * Rolldown emits static imports at the start of a line and double-quoted
 * specifiers.
 */
const SPECIFIER =
  /^(?:import|export)\b[^;]*?["']([^"']+)["'];|\bimport\("([^"]+)"\)/gm;

interface Closure {
  readonly files: readonly string[];
  readonly externals: readonly string[];
  readonly gzip: number;
}

// The entries share most chunks, so each file is read and gzipped once.
const sources = new Map<string, Promise<string>>();
const gzipSizes = new Map<string, Promise<number>>();

const sourceOf = (file: string): Promise<string> => {
  const known = sources.get(file) ?? readFile(file, "utf-8");
  sources.set(file, known);

  return known;
};

const gzipOf = (file: string): Promise<number> => {
  const known =
    gzipSizes.get(file) ??
    sourceOf(file).then((text) => gzipSync(text, { level: 9 }).length);

  gzipSizes.set(file, known);

  return known;
};

async function closure(entry: string, dynamic = true): Promise<Closure> {
  const files = new Set<string>();
  const externals = new Set<string>();

  const visit = async (file: string): Promise<void> => {
    if (files.has(file)) {
      return;
    }

    files.add(file);
    const source = await sourceOf(file);

    for (const [, fromClause, lazy] of source.matchAll(SPECIFIER)) {
      if (lazy !== undefined && !dynamic) {
        continue;
      }

      const specifier = (fromClause ?? lazy)!;

      if (!specifier.startsWith(".")) {
        externals.add(specifier);
      } else if (
        specifier.endsWith(".js") &&
        existsSync(resolve(dirname(file), specifier))
      ) {
        await visit(resolve(dirname(file), specifier));
      }
    }
  };

  await visit(entry);
  let gzip = 0;

  for (const file of files) {
    gzip += await gzipOf(file);
  }

  return { files: [...files], externals: [...externals].toSorted(), gzip };
}

/** Min+gzip of a consumer's entry chunk and the chunks it imports statically. */
async function shipped(name: string, source: string): Promise<number> {
  const file = join(WORK, `${name.replaceAll(/\W+/g, "-")}.js`);
  await writeFile(file, source);

  const bundle = await rolldown({
    input: file,
    platform: "neutral",
    logLevel: "silent",
    external: (id) =>
      !id.startsWith(".") &&
      !id.startsWith("/") &&
      !id.startsWith("better-supabase"),
  });

  const { output } = await bundle.generate({ format: "esm", minify: true });
  await bundle.close();

  const chunks = new Map(
    output.flatMap((item) =>
      item.type === "chunk" ? [[item.fileName, item] as const] : [],
    ),
  );

  const entry = [...chunks.values()].find((chunk) => chunk.isEntry)!;
  const seen = new Set<string>();

  const visit = (name: string): number => {
    if (seen.has(name)) {
      return 0;
    }

    seen.add(name);
    const chunk = chunks.get(name);

    if (!chunk) {
      return 0;
    }

    return chunk.imports.reduce(
      (total, imported) => total + visit(imported),
      gzipSync(chunk.code, { level: 9 }).length,
    );
  };

  return visit(entry.fileName);
}

function overBaseline(
  sizes: Readonly<Record<string, number>>,
  baseline: Readonly<Record<string, number>>,
): string[] {
  return Object.entries(sizes).flatMap(([name, size]) => {
    const limit =
      baseline[name]! +
      Math.max(TOLERANCE.bytes, baseline[name]! * TOLERANCE.ratio);

    return size > limit
      ? [`${name}: ${size} B gzip, baseline ${baseline[name]} B`]
      : [];
  });
}

/**
 * Adapter entries that must import in plain Node ESM. `./expo` is left out:
 * expo-server 58's ESM build uses extensionless relative imports that only
 * Metro resolves.
 */
const NODE_LOADED = [
  "./next",
  "./next/client",
  "./next/offline",
  "./next/instrumentation",
  "./next/image",
  "./next/resources",
  "./next/sign-in",
  "./next/proxy",
  "./next/auth-gate",
  "./server",
  "./client",
  "./query",
  "./react",
  "./vue",
  "./solid",
  "./svelte",
  "./hono",
  "./edge",
  "./orpc",
  "./mcp",
  "./node",
  "./nestjs",
  "./astro",
  "./h3",
  "./h3/v1",
  "./nuxt",
  "./solid-start",
  "./sveltekit",
  "./react-router",
  "./tanstack-start",
  "./elysia",
  "./powersync",
  "./sqlite",
  "./tanstack-db",
  "./blocks/push",
  "./stripe",
];

type ExportTarget =
  | string
  | null
  | readonly ExportTarget[]
  | { readonly [condition: string]: ExportTarget };

interface Manifest {
  readonly exports?: Exclude<ExportTarget, null>;
}

function exportsSubpath(
  exports: Exclude<ExportTarget, null>,
  subpath: string,
): boolean {
  const keys = Object.keys(exports);

  if (!keys.some((key) => key.startsWith("."))) {
    return subpath === ".";
  }

  return keys.some((key) => {
    const star = key.indexOf("*");

    if (star === -1) {
      return key === subpath;
    }

    return (
      subpath.startsWith(key.slice(0, star)) &&
      subpath.endsWith(key.slice(star + 1))
    );
  });
}

async function nodeResolvable(specifier: string): Promise<boolean> {
  const parts = specifier.split("/");
  const size = specifier.startsWith("@") ? 2 : 1;

  if (parts.length <= size) {
    return true;
  }

  const name = parts.slice(0, size).join("/");

  const root =
    name === "better-supabase" ? PACKAGE : join(PACKAGE, "node_modules", name);

  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf-8"),
  ) as Manifest;

  const rest = parts.slice(size).join("/");

  return manifest.exports === undefined
    ? existsSync(join(root, rest))
    : exportsSubpath(manifest.exports, `./${rest}`);
}

const subpaths = async (): Promise<Map<string, string>> => {
  const manifest = JSON.parse(
    await readFile(join(PACKAGE, "package.json"), "utf-8"),
  ) as {
    exports: Record<
      string,
      string | { default?: string; "react-server"?: string }
    >;
  };

  const entries = new Map<string, string>();

  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (!(target instanceof Object)) {
      continue;
    }

    if (target.default !== undefined) {
      entries.set(subpath, join(PACKAGE, target.default));
    }

    if (target["react-server"] !== undefined) {
      entries.set(
        `${subpath} (react-server)`,
        join(PACKAGE, target["react-server"]),
      );
    }
  }

  return entries;
};

describe("bundle", () => {
  const closures = new Map<string, Closure>();

  beforeAll(async () => {
    const entries = await subpaths();

    for (const [subpath, file] of entries) {
      if (!existsSync(file)) {
        throw new Error(`${file} is missing. Run \`pnpm build\` first.`);
      }

      closures.set(subpath, await closure(file));
    }

    for (const bin of [CLI_BIN, MAPPER_BIN]) {
      if (!existsSync(bin)) {
        throw new Error(`${bin} is missing. Run \`pnpm build\` first.`);
      }
    }

    closures.set(CLI_STARTUP, await closure(CLI_BIN, false));
    closures.set(MAPPER_STARTUP, await closure(MAPPER_BIN, false));
    // Bundles every entry in turn; under `pnpm verify` it shares the CPU with the other tasks.
  }, 60_000);

  it("keeps a composite entry down to its own code and shares its parts' chunks", () => {
    // A composite's gzip size is the union of its parts' manifests (crm is
    // about 195 KB because it composes 17 blocks). The entry chunk itself
    // holds only the glue helpers; a larger one means a part got inlined.
    const composites = [
      "care",
      "cms",
      "collaboration",
      "commerce",
      "crm",
      "events",
      "filespace",
      "finance",
      "governance",
      "learning",
      "people",
      "procurement",
      "projects",
      "recruiting",
      "saas",
      "sales",
      "scheduling",
      "service",
      "support",
    ];

    const oversized = composites.filter(
      (name) =>
        statSync(join(PACKAGE, `dist/blocks/${name}/index.js`)).size > 12_000,
    );

    expect(oversized).toEqual([]);
  });

  it("keeps runtime entries free of Node built-ins (WinterTC)", () => {
    const offenders = [...closures]
      .filter(
        ([subpath]) =>
          !NODE_ENTRIES.has(subpath) && !NODE_CLOSURES.has(subpath),
      )
      .flatMap(([subpath, { externals }]) =>
        externals
          .filter(
            (name) =>
              BUILTINS.has(name) || name === "pg" || CLI_DEPENDENCIES.has(name),
          )
          .map((name) => `${subpath} imports ${name}`),
      );

    expect(offenders).toEqual([]);
    expect(
      closures.get("./testing")?.externals.some((name) => BUILTINS.has(name)),
    ).toBe(true);
  });

  it("imports package subpaths that Node ESM resolves", async () => {
    const offenders: string[] = [];

    for (const [subpath, { externals }] of closures) {
      for (const specifier of externals) {
        if (BUILTINS.has(specifier)) {
          continue;
        }

        if (!(await nodeResolvable(specifier))) {
          offenders.push(`${subpath} imports ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it.each(NODE_LOADED)(
    "loads %s in plain Node",
    { timeout: 30_000 },
    async (subpath) => {
      const file = (await subpaths()).get(subpath)!;

      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "--eval",
        `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); console.log(Object.keys(m).length);`,
      ]);

      expect(Number(stdout.trim())).toBeGreaterThan(0);
    },
  );

  it("keeps command modules out of the CLI startup chunks", async () => {
    const startup = closures.get(CLI_STARTUP)!;
    const eager: string[] = [];

    for (const file of startup.files) {
      const source = await readFile(file, "utf-8");

      for (const [, module] of source.matchAll(COMMAND_REGION)) {
        eager.push(`${file.slice(PACKAGE.length + 1)} bundles ${module}`);
      }
    }

    expect(eager).toEqual([]);
    expect(
      startup.externals.filter(
        (name) => !BUILTINS.has(name) && name !== "citty",
      ),
    ).toEqual([]);
  });

  it("loads no CLI chunk through better-supabase/testing or chat", async () => {
    const dir = join(PACKAGE, "dist/cli");
    const offenders: string[] = [];

    for (const file of await readdir(dir)) {
      if (!file.endsWith(".js")) {
        continue;
      }

      const source = await readFile(join(dir, file), "utf-8");

      for (const [, specifier] of source.matchAll(IMPORT_SPECIFIER)) {
        if (specifier === "chat" || specifier === "better-supabase/testing") {
          offenders.push(`cli/${file} imports ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("starts the content mapper without the CLI framework", () => {
    expect(closures.get(MAPPER_STARTUP)!.externals).not.toContain("citty");
  });

  it(
    "loads only the startup chunks for root --help",
    { timeout: 30_000 },
    async () => {
      const trace = [
        'import { registerHooks } from "node:module";',
        "const loaded = new Set();",
        "registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });",
        "process.on('exit', () => process.stderr.write('\\n@@' + JSON.stringify([...loaded])));",
      ].join("\n");

      const { stderr } = await promisify(execFile)(process.execPath, [
        "--import",
        `data:text/javascript,${encodeURIComponent(trace)}`,
        SHIM,
        "--help",
      ]);

      const loaded = (JSON.parse(stderr.split("\n@@")[1]!) as string[])
        .filter((url) => url.startsWith("file:"))
        .map((url) => fileURLToPath(url));

      const allowed = new Set([...closures.get(CLI_STARTUP)!.files, SHIM]);

      const extra = loaded
        .filter((file) => !allowed.has(file) && !file.endsWith("package.json"))
        .map((file) => file.slice(PACKAGE.length + 1));

      expect(extra).toEqual([]);
    },
  );

  it('keeps "use client" on the react and next/client entries', async () => {
    for (const file of [
      "dist/react/index.js",
      "dist/next/client/index.js",
      "dist/next/offline/index.js",
      "dist/next/auth-gate/user.js",
    ]) {
      const source = await readFile(join(PACKAGE, file), "utf-8");
      expect(source.startsWith('"use client";')).toBe(true);
    }
  });

  it('ships a react-server build without "use client"', async () => {
    const source = await readFile(
      join(PACKAGE, "dist/react/server.js"),
      "utf-8",
    );

    expect(source).not.toContain('"use client"');
  });

  it("renders SessionProvider from the react-server build as a client reference", async () => {
    const server = await readFile(
      join(PACKAGE, "dist/react/server.js"),
      "utf-8",
    );

    expect(server).toContain('from "./session.js"');

    const session = await readFile(
      join(PACKAGE, "dist/react/session.js"),
      "utf-8",
    );

    expect(session.startsWith('"use client";')).toBe(true);
  });

  it("builds the proxy from the session runtime only", async () => {
    const seen = new Set<string>();
    let source = "";

    const walk = async (file: string): Promise<void> => {
      if (seen.has(file)) {
        return;
      }

      seen.add(file);

      const text = await readFile(file, "utf-8");
      source += text;

      for (const match of text.matchAll(IMPORT_SPECIFIER)) {
        const specifier = match[1] ?? "";

        if (specifier.startsWith(".")) {
          await walk(resolve(dirname(file), specifier));
        }
      }
    };

    await walk(join(PACKAGE, "dist/next/proxy/index.js"));

    // The server's actor header, delete-account RPC and PostgREST builder
    // belong to createServer, which the proxy must not pull in.
    for (const marker of [
      "x-bsb-actor",
      "delete_my_account",
      "PostgrestFilterBuilder",
    ]) {
      expect(source).not.toContain(marker);
    }
  });

  it("loads supabase-js in the proxy only for a session check", async () => {
    // The proxy reaches supabase-js through `@supabase/ssr` alone; the Auth
    // session check (`src/auth/session-checks.ts`) loads on its first use.
    const eager = await closure(
      join(PACKAGE, "dist/next/proxy/index.js"),
      false,
    );

    expect(eager.externals).not.toContain("@supabase/supabase-js");
    expect(eager.files.some((file) => file.includes("session-checks"))).toBe(
      false,
    );

    const lazy = closures.get("./next/proxy")!;
    expect(lazy.externals).toContain("@supabase/supabase-js");
  });

  it("keeps the executor, query builder and account code out of a bundled proxy", async () => {
    await mkdir(WORK, { recursive: true });
    await copyFile(
      join(PACKAGE, "tests/fixtures/generated.meta.js"),
      join(WORK, "generated.meta.js"),
    );

    const file = join(WORK, "proxy-closure.js");
    await writeFile(file, CONSUMERS["next proxy"]);

    const bundle = await rolldown({
      input: file,
      platform: "neutral",
      logLevel: "silent",
      external: (id) =>
        !id.startsWith(".") &&
        !id.startsWith("/") &&
        !id.startsWith("better-supabase"),
    });

    const { output } = await bundle.generate({ format: "esm" });
    await bundle.close();

    const source = output
      .flatMap((item) => (item.type === "chunk" ? [item.code] : []))
      .join("\n");

    // The connection runtime, the PostgREST executor, the query builder and
    // account deletion load only where a db is built (ADR 0635).
    for (const marker of [
      "does not support rpc()",
      "PostgrestFilterBuilder",
      "delete_my_account",
      "x-bsb-actor",
      "class Connector",
      "installConnectionRuntime(",
    ]) {
      expect(source).not.toContain(marker);
    }
  });

  it("keeps /query framework-neutral", () => {
    const externals = closures.get("./query")?.externals ?? [];
    expect(
      externals.filter(
        (name) =>
          name === "react" ||
          name.startsWith("react-") ||
          name.includes("react-query"),
      ),
    ).toEqual([]);
  });

  it("keeps /client/native and /powersync free of @supabase/ssr", () => {
    for (const subpath of ["./client/native", "./powersync"]) {
      expect(closures.get(subpath)?.externals ?? []).not.toContain(
        "@supabase/ssr",
      );
    }
  });

  it("imports stripe statically from /stripe and keeps the optional peer loader native", async () => {
    const { externals, files } = closures.get("./stripe")!;
    expect(externals).toContain("stripe");

    const sources = await Promise.all(
      files.map((file) => readFile(file, "utf-8")),
    );

    const loader = sources.find((source) =>
      source.includes("function importOptionalPeer("),
    );

    expect(loader).toMatch(
      /import\(\s*\/\* webpackIgnore: true \*\/\s*\/\* @vite-ignore \*\/\s*specifier\s*\)/,
    );
  });

  it("never imports postgrest-typegen at runtime outside the CLI", () => {
    const offenders = [...closures]
      .filter(
        ([subpath, { externals }]) =>
          subpath !== "./cli" &&
          !NODE_CLOSURES.has(subpath) &&
          externals.some((name) =>
            name.startsWith("@supabase/postgrest-typegen"),
          ),
      )
      .map(([subpath]) => subpath);

    expect(offenders).toEqual([]);
  });

  it("stays within the size baseline", async () => {
    const sizes = Object.fromEntries(
      [...closures].map(([subpath, { gzip }]) => [subpath, gzip]),
    );

    if (process.env["BUNDLE_UPDATE"]) {
      const previous = existsSync(BASELINE)
        ? (JSON.parse(await readFile(BASELINE, "utf-8")) as Record<
            string,
            number
          >)
        : {};

      await writeFile(
        BASELINE,
        `${JSON.stringify(recordedBaseline(sizes, previous), null, 2)}\n`,
      );

      return;
    }

    const baseline = JSON.parse(await readFile(BASELINE, "utf-8")) as Record<
      string,
      number
    >;

    expect(
      Object.keys(sizes).toSorted(),
      "subpaths changed; run `pnpm --filter @better-supabase/bundle run update`",
    ).toEqual(Object.keys(baseline).toSorted());
    expect(
      overBaseline(sizes, baseline),
      "grew past the baseline; if intended, run `pnpm --filter @better-supabase/bundle run update`",
    ).toEqual([]);
  });

  it("keeps what app bundles ship within the min+gzip baseline", async () => {
    const sizes: Record<string, number> = {};
    await mkdir(WORK, { recursive: true });
    await copyFile(
      join(PACKAGE, "tests/fixtures/generated.meta.js"),
      join(WORK, "generated.meta.js"),
    );

    for (const [name, source] of Object.entries(CONSUMERS)) {
      sizes[name] = await shipped(name, source);
    }

    if (process.env["BUNDLE_UPDATE"]) {
      const previous = existsSync(SHIPPED_BASELINE)
        ? (JSON.parse(await readFile(SHIPPED_BASELINE, "utf-8")) as Record<
            string,
            number
          >)
        : {};

      await writeFile(
        SHIPPED_BASELINE,
        `${JSON.stringify(recordedBaseline(sizes, previous), null, 2)}\n`,
      );

      return;
    }

    const baseline = JSON.parse(
      await readFile(SHIPPED_BASELINE, "utf-8"),
    ) as Record<string, number>;

    expect(Object.keys(sizes).toSorted()).toEqual(
      Object.keys(baseline).toSorted(),
    );
    expect(
      overBaseline(sizes, baseline),
      "grew past the baseline; if intended, run `pnpm --filter @better-supabase/bundle run update`",
    ).toEqual([]);
  });
});
