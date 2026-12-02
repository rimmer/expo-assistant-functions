import type { FunctionDefinition, FunctionParameter } from "./app-functions.types";

const KOTLIN_TYPE_MAP: Record<FunctionParameter["type"], string> = {
	string: "String",
	number: "Double",
	boolean: "Boolean",
	enum: "String",
	object: "String",
};

function kotlinString(value: string): string {
	return JSON.stringify(value).replace(/\$/g, "\\$");
}

function kdocText(value: string): string {
	return value.replace(/\*\//g, "* /").replace(/\r?\n/g, " ");
}

function generateFunction(fn: FunctionDefinition): string {
	const params = fn.parameters ?? [];
	const returnsStringArray = fn.returns?.type === "string[]";
	const docs = [
		`     * ${kdocText(fn.description ?? fn.name)}`,
		...params.filter((p) => p.description).map((p) =>
			`     * @param ${p.name} ${kdocText(p.description as string)}`),
		...(returnsStringArray
			? [fn.returns?.description ? `     * @return ${kdocText(fn.returns.description)}` : "     * @return The result as a list of strings."]
			: fn.returns?.description ? [`     * @return The result as JSON: ${kdocText(fn.returns.description)}`] : [
				"     * @return The result encoded as JSON.",
			]),
	].join("\n");
	const declarations = params.map((p) => {
		const annotation = p.type === "enum" && p.values?.length
			? `@AppFunctionStringValueConstraint(enumValues = [${p.values.map(kotlinString).join(", ")}]) `
			: "";
		return `        ${annotation}${p.name}: ${KOTLIN_TYPE_MAP[p.type]}${p.required === false ? "? = null" : ""}`;
	}).join(",\n");
	const entries = params.map((p) => `${kotlinString(p.name)} to ${p.name}`).join(", ");
	const access = fn.android?.accessLevel;
	if (access !== "SELF" && access !== "SYSTEM" && access !== "ANDROID_TRUSTED") {
		throw new Error(`Invalid functions[].android.accessLevel for ${fn.name}: ${access}; choose SELF, SYSTEM, or ANDROID_TRUSTED`);
	}
	return `    /**
${docs}
     */
    @AppFunctionDeclaration(isDescribedByKDoc = true)
    @AppFunctionAccessLevel(level = AppFunctionMetadata.ACCESS_LEVEL_${access}, isCompatEnforcementEnabled = true)
    suspend fun ${fn.name}(
${declarations}
    ): ${returnsStringArray ? "List<String>" : "String"} = AppFunctionsModule.${returnsStringArray ? "invokeForStringArrayAppFunction" : "invokeForAppFunction"}(
        applicationContext, ${kotlinString(fn.name)}, ${entries ? `mapOf(${entries})` : "emptyMap()"}
    )`;
}

function generateServiceFile(functions: FunctionDefinition[]): string {
	return `package expo.modules.appfunctions.generated

import androidx.appfunctions.AppFunctionAccessLevel
import androidx.appfunctions.AppFunctionDeclaration
import androidx.appfunctions.AppFunctionService
import androidx.appfunctions.AppFunctionServiceEntryPoint
import androidx.appfunctions.AppFunctionStringValueConstraint
import androidx.appfunctions.ExperimentalAppFunctionsApi
import androidx.appfunctions.metadata.AppFunctionMetadata
import expo.modules.appfunctions.AppFunctionsModule

@OptIn(ExperimentalAppFunctionsApi::class)
@AppFunctionServiceEntryPoint(serviceName = "ExpoAppFunctionService", appFunctionXmlFileName = "expo_app_functions")
abstract class BaseExpoAppFunctionService : AppFunctionService() {
${functions.map(generateFunction).join("\n\n")}
}
`;
}

export { generateServiceFile };
