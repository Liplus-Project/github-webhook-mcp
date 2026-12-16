// The version the distributed bridge carries, read from the three files that
// name it (#312): mcp-server/package.json (npm), mcp-server/manifest.json (MCPB)
// and mcp-server/server.json (the MCP registry entry, twice). The version is put
// into the repository by a pull request before the release; nothing writes it at
// publish. All four fields must agree.
//
//   node scripts/package-versions.mjs [dir]   prints the version, or fails naming the fields
//
// CI runs it on mcp-server/ before packing; scripts/release-verified.mjs runs the
// same check on the files at the candidate commit and matches the tag against it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export class VersionError extends Error {}

/** Takes the three files' text and returns the one version they all name. */
export function packageVersion({ packageJson, manifestJson, serverJson }) {
  const parse = (name, text) => {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new VersionError(`${name} is not JSON: ${error.message}`);
    }
  };
  const pkg = parse("package.json", packageJson);
  const manifest = parse("manifest.json", manifestJson);
  const server = parse("server.json", serverJson);
  const fields = {
    "package.json version": pkg.version,
    "manifest.json version": manifest.version,
    "server.json version": server.version,
    "server.json packages[npm].version": (server.packages ?? []).find((p) => p.registryType === "npm")?.version,
  };
  const values = new Set(Object.values(fields));
  if (values.size !== 1 || typeof pkg.version !== "string" || !pkg.version) {
    throw new VersionError(
      `the package versions do not agree: ${Object.entries(fields).map(([field, value]) => `${field}=${value ?? "(missing)"}`).join(", ")}`,
    );
  }
  return pkg.version;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? "mcp-server";
  try {
    const read = (name) => readFileSync(join(dir, name), "utf8");
    console.log(packageVersion({ packageJson: read("package.json"), manifestJson: read("manifest.json"), serverJson: read("server.json") }));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
