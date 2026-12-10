import { randomBytes } from "node:crypto";
import {
  existsSync,
  writeFileSync,
  rmSync,
  renameSync,
  mkdtempSync,
} from "node:fs";

const root = ".secrets";
if (existsSync(root)) {
  console.log("Existing .secrets retained.");
} else {
  const stage = mkdtempSync(".setup-");
  const secret = () => randomBytes(32).toString("hex");
  const db = secret(),
    reader = secret(),
    writer = secret(),
    key = secret(),
    token = secret();
  const port = process.env.DEMO_DB_PORT ?? "55439";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) < 1)
    throw Error("Invalid DEMO_DB_PORT");
  const save = (name, contents) =>
    writeFileSync(stage + "/" + name, contents, { mode: 0o600 });
  try {
    save(
      "compose.env",
      `POSTGRES_DB=semality\nPOSTGRES_PASSWORD=${db}\nAPI_PASSWORD=${reader}\nWRITER_PASSWORD=${writer}\nDB_PORT=${port}\n`,
    );
    for (const [role, password, file] of [
      ["gateway_api", reader, "api"],
      ["gateway_writer", writer, "writer"],
    ]) {
      save(
        file + ".env",
        `DATABASE_URL=postgres://${role}:${password}@127.0.0.1:${port}/semality\nCONTENT_KEY=${key}\n` +
          (file === "writer" ? `DEMO_TOKEN=${token}\n` : ""),
      );
    }
    save("client.env", `DEMO_TOKEN=${token}\n`);
    renameSync(stage, root);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
