import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use the published standalone browser entry. Its Angular runtime is already
// bundled, so this static site does not need the package's Angular peer tree.
const version = "0.27.61";
const integrity = "sha512-9i568tFZV2iCAQmiPoZIiaGHOwKyr57eSShWvzwu0CgUq3KTVVywV5eg87bkzX1yGy/hiO1GFA7XB2QNS0NBuw==";
const output = new URL("../public/vendor/sneat-sign-in/", import.meta.url);
const temp = await mkdtemp(join(tmpdir(), "openvaultdb-sign-in-"));

try {
  const packed = execFileSync("npm", [
    "pack", `@sneat/auth-ui@${version}`, "--registry=https://registry.npmjs.org",
    "--ignore-scripts", "--prefer-offline", "--silent", "--pack-destination", temp,
  ], { encoding: "utf8" }).trim();
  const tarball = join(temp, packed);
  const bytes = await readFile(tarball);
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== integrity) throw new Error(`Invalid integrity for @sneat/auth-ui@${version}`);

  const extract = (name) => execFileSync("tar", ["-xOf", tarball, `package/browser/${name}`]);
  const module = extract("main.js");
  const licenses = extract("3rdpartylicenses.txt");
  await mkdir(output, { recursive: true });
  await Promise.all([
    writeFile(new URL("main.js", output), module),
    writeFile(new URL("3rdpartylicenses.txt", output), licenses),
  ]);
} finally {
  await rm(temp, { recursive: true, force: true });
}
