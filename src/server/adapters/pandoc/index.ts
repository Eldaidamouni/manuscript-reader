import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const workspacePandoc = fileURLToPath(new URL("../../../../.tools/pandoc", import.meta.url));

export function pandocCommand(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.PANDOC_PATH?.trim() || (existsSync(workspacePandoc) ? workspacePandoc : "pandoc");
}
