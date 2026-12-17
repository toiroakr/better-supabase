import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  ResolveInput,
  Generator,
  GeneratorModel,
} from "../../../src/config/index.ts";

import { parseSnapshot } from "../../../src/cli/commands/snapshot.ts";
import { schemaStampPath } from "../../../src/cli/content-mapper.ts";
import { GENERATED_HEADER } from "../../../src/cli/gen/emit.ts";
import { writeManifest } from "../../../src/cli/gen/manifest.ts";
import {
  LEGACY_MAPPER_FILE_CONTENTS,
  renderFiles,
} from "../../../src/cli/gen/render.ts";
import { runGen } from "../../../src/cli/gen/run.ts";
import { resolveConfig } from "../../../src/config/index.ts";
import {
  defineGenerator,
  relativeImport,
} from "../../../src/generators/kit.ts";
import { snapshotFixture as fixture } from "../fixtures/library.ts";

const src = resolve(import.meta.dirname, "../../../src");
const fixtures = resolve(import.meta.dirname, "../../fixtures");
const snapshot = await parseSnapshot(fixture);

const READ_SETS = `import { createSupabase } from ${JSON.stringify(join(src, "core/define.ts"))};
import { defineReadSet } from ${JSON.stringify(join(src, "core/read-set.ts"))};
import { schema } from ${JSON.stringify(join(fixtures, "generated-camel.ts"))};

export const chrome = defineReadSet(createSupabase(schema), "chrome", { params: { organizationId: "uuid" } }, (s, p) => ({
  customers: s.customers.count({ where: { organizationId: p.organizationId } }),
}));
`;

const READ_SET_FILE = "supabase/schemas/900_better_supabase_014_read_sets.sql";

describe("gen", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "better-supabase-gen-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const configure = (config: ResolveInput) =>
    resolveConfig(
      {
        ...config,
        gen: {
          casing: "camel",
          file: "src/db/generated.ts",
          // The single-module layout keeps the file lists below short.
          tableModules: false,
          blockModules: false,
          ...config.gen,
        },
      },
      root,
    );

  it("runs configured generators with root-relative import paths", async () => {
    const seen: string[] = [];

    const tables: Generator = defineGenerator({
      name: "tables",
      version: "1.0.0",
      generate: (input) => {
        seen.push(
          relativeImport("src/db/tables.ts", "src/db/generated.ts"),
          input.config.output,
        );

        return [
          {
            path: "src/db/tables.ts",
            contents: `${Object.keys(input.meta.tables).toSorted().join("\n")}\n`,
          },
        ];
      },
    });

    const config = configure({ gen: { generators: [tables] } });
    const files = await renderFiles(config, snapshot);
    expect(files.map((file) => file.path)).toEqual([
      "src/db/database.types.ts",
      "src/db/generated.ts",
      "src/db/generated.meta.js",
      "src/db/generated.meta.d.ts",
      "src/db/tables.ts",
    ]);
    expect(seen).toEqual(["./generated.ts", "src/db/generated.ts"]);
    expect(files[4]!.contents).toContain("customers\n");
  });

  it("refuses generator files outside the root or on another file's path, naming the generator", async () => {
    const writing = (name: string, path: string): Generator =>
      defineGenerator({
        name,
        version: "1.0.0",
        generate: () => [{ path, contents: "" }],
      });

    const failing = async (...generators: Generator[]) =>
      renderFiles(configure({ gen: { generators } }), snapshot).then(
        () => "rendered",
        (error: unknown) => (error instanceof Error ? error.message : ""),
      );

    expect(await failing(writing("escape", "../outside.ts"))).toBe(
      'generator "escape" wrote ../outside.ts, which is outside the project root',
    );
    expect(await failing(writing("absolute", "/tmp/outside.ts"))).toBe(
      'generator "absolute" wrote /tmp/outside.ts, which is outside the project root',
    );
    expect(await failing(writing("core", "src/db/generated.ts"))).toBe(
      'generator "core" wrote src/db/generated.ts, which better-supabase gen writes',
    );
    expect(
      await failing(writing("a", "src/x.ts"), writing("b", "./src/x.ts")),
    ).toBe('generator "b" wrote ./src/x.ts, which generator "a" also writes');
    expect(
      await failing(
        defineGenerator({
          name: "broken",
          version: "1.0.0",
          generate: () => {
            throw new Error("no tables");
          },
        }),
      ),
    ).toBe('generator "broken" failed: no tables');
  });

  it("imports JSON column types per file, in code point order", async () => {
    const config = configure({
      gen: {
        json: {
          "notes.attachments": { import: "src/types/notes.ts#Attachments" },
          "customers.metadata": { import: "src/types/Customer.ts#Metadata" },
        },
      },
    });

    const [, main] = await renderFiles(config, snapshot);

    const imports = main!.contents
      .split("\n")
      .filter(
        (line) =>
          line.startsWith("import type { Attachments }") ||
          line.startsWith("import type { Metadata }"),
      );

    expect(imports).toEqual([
      'import type { Metadata } from "../types/Customer.ts";',
      'import type { Attachments } from "../types/notes.ts";',
    ]);
  });

  it("writes the read-sets module after the generated one and checks it for drift", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/read-sets.ts"), READ_SETS);
    const config = configure({ gen: { readSets: ["src/read-sets.ts"] } });

    const gen = (check: boolean) =>
      runGen({ config, env: {}, check, snapshot });

    const first = await gen(false);
    expect(first.code).toBe(0);
    expect(first.output).toMatch(
      new RegExp(
        `^Created src/db/database.types.ts\\nCreated src/db/generated.ts\\nCreated src/db/generated.meta.js\\nCreated src/db/generated.meta.d.ts\\nCreated ${READ_SET_FILE}\\nGenerated \\d+ tables.(\\nNotice: [^\\n]*)*$`,
      ),
    );
    const sql = await readFile(join(root, READ_SET_FILE), "utf-8");
    expect(sql).toContain(
      "create or replace function public.rs_chrome(p jsonb)",
    );

    expect(await gen(true)).toEqual({
      code: 0,
      data: { stale: [], leftovers: [], upToDate: true, warnings: [] },
      output: expect.stringMatching(
        /^Generated files are up to date \(5\)\.(\nNotice: [^\n]*)*$/u,
      ),
    });
    expect((await gen(false)).output).toMatch(
      /^No changes \(\d+ tables\)\.(\nNotice: [^\n]*)*$/u,
    );

    await writeFile(
      join(root, READ_SET_FILE),
      sql.replace("rs_chrome", "rs_other"),
    );
    const stale = await gen(true);
    expect(stale).toMatchObject({
      code: 1,
      error: `Generated files are out of date:\n  ${READ_SET_FILE}\nRun \`better-supabase gen\`.`,
    });
    expect(stale.output).toContain(
      "-create or replace function public.rs_other(p jsonb)\n+create or replace function public.rs_chrome(p jsonb)",
    );
  });

  it("writes the read-sets module into an sql.dir outside the project", async () => {
    const app = join(root, "app");
    await mkdir(join(app, "src"), { recursive: true });
    await writeFile(join(app, "src/read-sets.ts"), READ_SETS);

    const config = resolveConfig(
      {
        gen: {
          casing: "camel",
          file: "src/db/generated.ts",
          readSets: ["src/read-sets.ts"],
        },
        database: { sql: { dir: "../stack/schemas" } },
      },
      app,
    );

    const result = await runGen({ config, env: {}, check: false, snapshot });
    expect(result.code).toBe(0);
    expect(
      await readFile(
        join(root, "stack/schemas/900_better_supabase_014_read_sets.sql"),
        "utf-8",
      ),
    ).toContain("create or replace function public.rs_chrome(p jsonb)");
    expect(
      (await runGen({ config, env: {}, check: true, snapshot })).code,
    ).toBe(0);
  });

  it("writes the read sets into a migration under the migrations workflow", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/read-sets.ts"), READ_SETS);

    const config = configure({
      gen: { readSets: ["src/read-sets.ts"] },
      database: { sql: { workflow: "migrations" } },
    });

    const gen = (check: boolean) =>
      runGen({ config, env: {}, check, snapshot });

    const first = await gen(false);

    const path =
      /supabase\/migrations\/\d{14}_better_supabase_read_sets_v2-[0-9a-f]{8}\.sql/.exec(
        first.output ?? "",
      )?.[0];

    expect(path).toBeDefined();
    expect(existsSync(join(root, READ_SET_FILE))).toBe(false);
    expect(await readFile(join(root, path!), "utf-8")).toContain(
      "create or replace function public.rs_chrome(p jsonb)",
    );
    expect((await gen(true)).code).toBe(0);
    expect((await gen(false)).output).toMatch(
      /^No changes \(\d+ tables\)\.(\nNotice: [^\n]*)*$/u,
    );
    expect(existsSync(join(root, path!))).toBe(true);

    await writeFile(join(root, path!), "-- emptied\n");
    expect(await gen(true)).toMatchObject({
      code: 1,
      error: `Generated files are out of date:\n  ${path!}\nRun \`better-supabase gen\`.`,
    });
  });

  it("writes the read-sets module next to tenant-scoped app tables", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/read-sets.ts"), READ_SETS);

    const config = configure({
      gen: { readSets: ["src/read-sets.ts"] },
      blocks: { memberships: {} },
      appTables: { projects: { columns: { name: { type: "text" } } } },
    });

    const result = await runGen({ config, env: {}, check: false, snapshot });

    expect(result.code).toBe(0);
    expect(await readFile(join(root, READ_SET_FILE), "utf-8")).toContain(
      "create or replace function public.rs_chrome(p jsonb)",
    );
  });

  it("gives generators a frozen model with the column types gen wrote", async () => {
    let model: GeneratorModel | undefined;

    const config = configure({
      gen: {
        json: { "customers.metadata": { type: "{ tier: string }" } },
        generators: [
          {
            apiVersion: 2,
            version: "1.0.0",
            name: "spy",
            generate: (input) => {
              model = input.model;

              return [];
            },
          },
        ],
      },
    });

    await renderFiles(config, snapshot);
    const customers = model?.tables.find((table) => table.name === "customers");
    expect(customers?.key).toBe("customers");
    expect(
      customers?.columns.find((column) => column.db === "metadata"),
    ).toMatchObject({
      app: "metadata",
      tsType: "{ tier: string }",
      json: true,
    });
    expect(
      customers?.columns.find((column) => column.db === "organization_id")?.app,
    ).toBe("organizationId");
    expect(Object.isFrozen(model)).toBe(true);
    expect(Object.isFrozen(customers?.columns[0])).toBe(true);
  });

  it("refuses a generator that targets an unknown API version", () => {
    const future = {
      apiVersion: 3,
      name: "future",
      version: "1.0.0",
      generate: () => [],
    } as unknown as Generator;

    expect(() => configure({ gen: { generators: [future] } })).toThrow(
      'generator "future" targets generator API 3',
    );
  });

  it("refuses two generators that provide the validators", async () => {
    const validators = (name: string): Generator =>
      defineGenerator({
        name,
        version: "1.0.0",
        provides: ["validators"],
        generate: () => [{ path: `src/db/${name}.ts`, contents: "" }],
      });

    await expect(
      renderFiles(
        configure({ gen: { generators: [validators("a"), validators("b")] } }),
        snapshot,
      ),
    ).rejects.toThrow(
      'generators "a" and "b" both provide "validators"; configure one of them',
    );
  });

  it("warns about tables and json entries that match nothing", async () => {
    const result = await runGen({
      config: configure({
        gen: {
          tables: { ghosts: { exclude: true }, customers: { casing: "snake" } },
          json: {
            "customers.name": { type: "string" },
            "ghosts.data": { type: "string" },
            "customers.metadata": { type: "{ tier: string }" },
          },
        },
      }),
      env: {},
      check: false,
      snapshot,
    });

    expect(result.data).toMatchObject({
      warnings: [
        expect.stringContaining('tables["ghosts"]: no table by that name'),
        expect.stringContaining('json["customers.name"]: no json or jsonb'),
        expect.stringContaining('json["ghosts.data"]'),
      ],
    });
    expect(result.output).toContain('\nWarning: tables["ghosts"]');
  });

  it("removes files an earlier gen wrote and this one doesn't, and reports them with --check", async () => {
    const extra: Generator = defineGenerator({
      name: "extra",
      version: "1.0.0",
      generate: () => [{ path: "src/db/extra.ts", contents: "x\n" }],
    });

    await runGen({
      config: configure({ gen: { generators: [extra] } }),
      env: {},
      check: false,
      snapshot,
    });
    await writeFile(join(root, "src/db/mine.ts"), "hand written\n");

    const check = await runGen({
      config: configure({}),
      env: {},
      check: true,
      snapshot,
    });

    expect(check.code).toBe(1);
    expect(check.error).toBe(
      "Generated files are out of date:\n  src/db/extra.ts (no longer generated)\nRun `better-supabase gen`.",
    );

    const written = await runGen({
      config: configure({}),
      env: {},
      check: false,
      snapshot,
    });

    expect(written.output).toContain("Removed src/db/extra.ts");
    expect(existsSync(join(root, "src/db/extra.ts"))).toBe(false);
    expect(existsSync(join(root, "src/db/mine.ts"))).toBe(true);
    expect(
      (await runGen({ config: configure({}), env: {}, check: true, snapshot }))
        .code,
    ).toBe(0);
  });

  // EX-1115: CI starts without the manifest, so a leftover only the manifest
  // knew about passed there and failed locally.
  it("reports a file with gen's header that this run doesn't write, without a manifest", async () => {
    await runGen({ config: configure({}), env: {}, check: false, snapshot });
    await rm(join(root, "node_modules"), { recursive: true, force: true });
    await writeFile(
      join(root, "src/db/orphan.ts"),
      `${GENERATED_HEADER}\n\nexport const orphan = 1;\n`,
    );
    await writeFile(join(root, "src/db/mine.ts"), "hand written\n");

    const check = await runGen({
      config: configure({}),
      env: {},
      check: true,
      snapshot,
    });

    expect(check.error).toBe(
      "Generated files are out of date:\n  src/db/orphan.ts (no longer generated)\nRun `better-supabase gen`.",
    );

    await runGen({ config: configure({}), env: {}, check: false, snapshot });
    expect(existsSync(join(root, "src/db/orphan.ts"))).toBe(false);
    expect(existsSync(join(root, "src/db/mine.ts"))).toBe(true);
  });

  it("treats files checked out with CRLF line endings as up to date", async () => {
    const config = configure({});
    await runGen({ config, env: {}, check: false, snapshot });
    const files = await renderFiles(config, snapshot);

    for (const file of files) {
      await writeFile(
        join(root, file.path),
        file.contents.replaceAll("\n", "\r\n"),
      );
    }

    const check = await runGen({ config, env: {}, check: true, snapshot });
    expect(check.code).toBe(0);
    const again = await runGen({ config, env: {}, check: false, snapshot });
    expect(again.output).toMatch(/^No changes/);
    expect(await readFile(join(root, files[1]!.path), "utf-8")).toContain(
      "\r\n",
    );
  });

  it("switches to the content mapper, removing database.types.ts and stamping the schema", async () => {
    await runGen({ config: configure({}), env: {}, check: false, snapshot });

    const mapper = configure({ gen: { contentMapper: true } });

    const written = await runGen({
      config: mapper,
      env: {},
      check: false,
      snapshot,
    });

    expect(written.output).toContain("Removed src/db/database.types.ts");
    expect(existsSync(join(root, "src/db/database.types.ts"))).toBe(false);
    expect(existsSync(join(root, "src/db/schema.bsb"))).toBe(false);
    expect(
      await readFile(join(root, "src/db/generated.ts"), "utf-8"),
    ).toContain('export type * from "better-supabase/schema-types";');

    const stamp = schemaStampPath(root, mapper.output);
    const key = await readFile(stamp, "utf-8");

    await rm(stamp);
    await runGen({ config: mapper, env: {}, check: false, snapshot });
    expect(existsSync(stamp)).toBe(false);

    await runGen({
      config: configure({ gen: { contentMapper: true, casing: "snake" } }),
      env: {},
      check: false,
      snapshot,
    });
    expect(await readFile(stamp, "utf-8")).not.toBe(key);
    expect(
      (await runGen({ config: mapper, env: {}, check: true, snapshot })).code,
    ).toBe(1);
  });

  it("reports and removes an old generated marker without a local manifest", async () => {
    const config = configure({ gen: { contentMapper: true } });
    await runGen({ config, env: {}, check: false, snapshot });
    await rm(join(root, "node_modules"), { recursive: true, force: true });

    const marker = join(root, "src/db/schema.bsb");
    await writeFile(marker, LEGACY_MAPPER_FILE_CONTENTS);

    const checked = await runGen({ config, env: {}, check: true, snapshot });
    expect(checked.error).toContain("src/db/schema.bsb (no longer generated)");
    expect(existsSync(marker)).toBe(true);

    await runGen({ config, env: {}, check: false, snapshot });
    expect(existsSync(marker)).toBe(false);

    await writeFile(marker, "// App-owned marker.\n");
    await runGen({ config, env: {}, check: false, snapshot });
    expect(await readFile(marker, "utf-8")).toBe("// App-owned marker.\n");
  });

  it("preserves an app-edited marker listed in the old generation manifest", async () => {
    const config = configure({ gen: { contentMapper: true } });
    await runGen({ config, env: {}, check: false, snapshot });
    const path = "src/db/schema.bsb";
    const marker = join(root, path);
    const edited = "// App-owned marker.\n";
    await writeFile(marker, edited);
    await writeManifest(root, [path]);

    expect(
      (await runGen({ config, env: {}, check: true, snapshot })).code,
    ).toBe(0);
    await runGen({ config, env: {}, check: false, snapshot });
    expect(await readFile(marker, "utf-8")).toBe(edited);

    await writeFile(marker, LEGACY_MAPPER_FILE_CONTENTS);
    await writeManifest(root, [path]);
    await runGen({ config, env: {}, check: false, snapshot });
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the mapper-mode files when the cache and the stamp can't be written", async () => {
    await writeFile(join(root, "node_modules"), "");

    const mapper = configure({ gen: { contentMapper: true } });

    const written = await runGen({
      config: mapper,
      env: {},
      check: false,
      snapshot,
      configFile: join(root, "missing.config.ts"),
    });

    expect(written.code).toBe(0);
    expect(existsSync(join(root, "src/db/schema.bsb"))).toBe(false);
    expect(existsSync(join(root, "src/db/generated.ts"))).toBe(true);
    expect(existsSync(schemaStampPath(root, mapper.output))).toBe(false);
  });

  it("reports missing files with --check", async () => {
    const result = await runGen({
      config: configure({}),
      env: {},
      check: true,
      snapshot,
    });

    expect(result.error).toBe(
      "Generated files are out of date:\n  src/db/database.types.ts\n  src/db/generated.ts\n  src/db/generated.meta.js\n  src/db/generated.meta.d.ts\nRun `better-supabase gen`.",
    );
  });
});
