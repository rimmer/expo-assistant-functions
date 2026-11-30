import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { AppFunctionsPluginProps } from "./app-functions.types";
import { generateServiceFile } from "./generate-app-functions-kotlin";
import { generateTypesContent } from "./generate-app-functions-types";

function findModuleSrcDir(projectRoot: string): string {
  const nodeRequire = createRequire(join(projectRoot, "package.json"));
  const pkgPath = nodeRequire.resolve("expo-assistant-functions/package.json");
  return join(dirname(pkgPath), "src");
}

function generateAppMetadataXml(
	projectRoot: string,
	props: AppFunctionsPluginProps
): void {
	const appDescription = props.android?.appDescription;

	const resXmlDir = join(
		projectRoot,
		"android",
		"app",
		"src",
		"main",
		"res",
		"xml"
	);
	mkdirSync(resXmlDir, { recursive: true });

	const desc = appDescription ?? "App with AI-accessible functions";
	const escaped = desc.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
		.replace(/</g, "&lt;").replace(/>/g, "&gt;")
		.replace(/\r/g, "&#13;").replace(/\n/g, "&#10;");
	const xml = `<?xml version="1.0" encoding="utf-8"?>\n` +
		`<AppFunctionAppMetadata xmlns:appfn="http://schemas.android.com/apk/androidx.appfunctions" appfn:instructions="${escaped}" />\n`;
	writeFileSync(join(resXmlDir, "app_metadata.xml"), xml);
}

function generateAppFunctionsKotlin(
	projectRoot: string,
	props: AppFunctionsPluginProps
): void {
	const { functions } = props;

	generateAppMetadataXml(projectRoot, props);

	const generatedDir = join(
		projectRoot,
		"android",
		"app",
		"src",
		"main",
		"java",
		"expo",
		"modules",
		"appfunctions",
		"generated"
	);

	const service = functions.length ? generateServiceFile(functions) : null;
	mkdirSync(generatedDir, { recursive: true });
	for (const file of readdirSync(generatedDir)) {
		if (file.endsWith(".kt")) rmSync(join(generatedDir, file));
	}
	if (service) {
		writeFileSync(join(generatedDir, "BaseExpoAppFunctionService.kt"), service);
	}
	generateAppFunctionsTypes(projectRoot, functions);
}

function generateAppFunctionsTypes(
	projectRoot: string,
	functions: AppFunctionsPluginProps["functions"]
): void {
  const tsContent = generateTypesContent(functions);
  if (tsContent) {
    const { readFileSync } = require("node:fs");
    const moduleRoot = findModuleSrcDir(projectRoot);
    const pkgDir = dirname(moduleRoot);
    const buildDir = join(pkgDir, "build");
    mkdirSync(buildDir, { recursive: true });

    // Write separate gitignored file
    const header = `// Gerado automaticamente de app.json — NAO EDITE
// Gerado por expo-assistant-functions config plugin

`;
    const augContent = `${header}${tsContent.interfaces}\nexport interface AppFunctionMap {\n${tsContent.mapEntries}\n}\n`;
    writeFileSync(join(buildDir, "expo-assistant-functions.d.ts"), augContent);

    // Patch build/index.d.ts for actual TypeScript resolution
    const indexDts = join(buildDir, "index.d.ts");
    try {
      let contents = readFileSync(indexDts, "utf-8");

      // Remove previously generated block (idempotent)
      const markerStart = "// === BEGIN expo-assistant-functions generated types ===";
      const markerEnd = "// === END expo-assistant-functions generated types ===";
      const startIdx = contents.indexOf(markerStart);
      const endIdx = contents.indexOf(markerEnd);
      if (startIdx !== -1 && endIdx !== -1) {
        contents = `${contents.slice(0, startIdx)}${contents.slice(endIdx + markerEnd.length)}`;
      }

      // Build new block
      const generatedBlock = [
        markerStart,
        tsContent.interfaces ?? "",
        `export interface AppFunctionMap {\n${tsContent.mapEntries}\n}`,
        markerEnd,
      ]
        .filter(Boolean)
        .join("\n");

      // Insert before the closing of the file, after the last export
      const lastExportIdx = contents.lastIndexOf("export ");
      if (lastExportIdx !== -1) {
        const nextNewline = contents.indexOf("\n", lastExportIdx);
        const insertIdx = contents.indexOf("\n", nextNewline + 1);
        contents = insertIdx !== -1
          ? `${contents.slice(0, insertIdx)}\n${generatedBlock}\n${contents.slice(insertIdx)}`
          : `${contents}\n${generatedBlock}\n`;
      } else {
        contents = `${contents}\n${generatedBlock}\n`;
      }

      writeFileSync(indexDts, contents);
    } catch { /* ok */ }
  }
}

export { generateAppFunctionsKotlin, generateAppFunctionsTypes };
