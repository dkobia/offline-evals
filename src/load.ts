// Finds suite files and loads them. Suites are TypeScript that imports the
// project's own sources the way its build does (extensionless paths, tsconfig
// paths, workspace packages pointing at src/), which Node cannot load on its
// own, so each suite is bundled with esbuild first: project sources are
// bundled, installed packages stay external and load from node_modules, and
// import.meta.url keeps pointing at the original file so fixture paths work.

import { createHash } from "node:crypto";
import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Loader, type Plugin } from "esbuild";
import { isSuite, type Suite } from "./suite.js";

const SUITE_FILE = /\.eval\.(?:ts|mts|js|mjs)$/;

/** Every suite file under the given paths (files are taken as given, directories searched). */
export async function findSuiteFiles(paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const path of paths) {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new Error(`${path}: no such file or directory`);
    }
    if (info.isDirectory()) {
      out.push(...(await walk(path)));
    } else {
      out.push(resolve(path));
    }
  }
  return [...new Set(out)].sort();
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(path)));
    } else if (SUITE_FILE.test(entry.name)) {
      out.push(resolve(path));
    }
  }
  return out;
}

/** The nearest directory at or above `from` holding a package.json. */
export async function projectRoot(from: string): Promise<string> {
  let dir = resolve(from);
  for (;;) {
    try {
      await stat(join(dir, "package.json"));
      return dir;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) {
        throw new Error(`no package.json at or above ${from}`);
      }
      dir = parent;
    }
  }
}

const LOADERS: Readonly<Record<string, Loader>> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };

function isInstalled(path: string): boolean {
  return path.split(sep).includes("node_modules");
}

/** Keeps installed packages external and gives every bundled source file its own import.meta. */
function sourcePlugin(): Plugin {
  return {
    name: "offline-evals-source",
    setup(context) {
      context.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData === "offline-evals-resolving" || args.path.startsWith("node:")) {
          return undefined;
        }
        const resolved = await context.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          importer: args.importer,
          pluginData: "offline-evals-resolving",
        });
        if (resolved.errors.length > 0 || resolved.external || !resolved.path) {
          return undefined;
        }
        // Workspace packages are symlinks out of node_modules into the
        // project's sources: bundle those, load everything truly installed.
        // An installed package is imported by the file it resolved to: the
        // bundle runs from a cache folder, where a bare name would resolve
        // against the project root and miss a dependency that only a
        // workspace package declares.
        // require() takes a path and import takes a URL.
        const real = await realpath(resolved.path).catch(() => resolved.path);
        if (!isInstalled(real)) {
          return { path: resolved.path };
        }
        const required = args.kind === "require-call" || args.kind === "require-resolve";
        return { path: required ? real : pathToFileURL(real).href, external: true };
      });
      context.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        if (isInstalled(args.path)) {
          return undefined;
        }
        const loader = LOADERS[extname(args.path)];
        if (!loader) {
          return undefined;
        }
        const source = await readFile(args.path, "utf8");
        const url = JSON.stringify(pathToFileURL(args.path).href);
        const contents = source
          .replace(/\bimport\.meta\.url\b/g, url)
          .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(args.path))
          .replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(dirname(args.path)));
        return { contents, loader, resolveDir: dirname(args.path) };
      });
    },
  };
}

/** Bundles a suite file into the project's node_modules cache and imports it. */
export async function loadSuites(file: string, root: string): Promise<Suite[]> {
  const cacheDir = join(root, "node_modules", ".cache", "offline-evals");
  const name = relative(root, file).replace(/[^A-Za-z0-9.-]+/g, "_");
  const outfile = join(cacheDir, `${name}-${createHash("sha256").update(`${file}:${Date.now()}`).digest("hex").slice(0, 8)}.mjs`);
  await build({
    entryPoints: [file],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: "inline",
    logLevel: "silent",
    absWorkingDir: root,
    plugins: [sourcePlugin()],
    // Bundled CommonJS that calls require() needs one in an ES module.
    banner: { js: 'import { createRequire as __offlineEvalsRequire } from "node:module"; const require = __offlineEvalsRequire(import.meta.url);' },
  });
  let module: { default?: unknown };
  try {
    module = (await import(pathToFileURL(outfile).href)) as { default?: unknown };
  } finally {
    await rm(outfile, { force: true });
  }
  const exported = module.default;
  const list = Array.isArray(exported) ? exported : [exported];
  if (list.length === 0 || !list.every(isSuite)) {
    throw new Error(`${relative(root, file)}: the default export must be a suite (defineSuite) or an array of suites`);
  }
  return list;
}
