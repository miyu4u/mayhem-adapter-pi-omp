import { operationArguments } from "../../config";
import type { OperationsInput } from "../../gateway";
import { isNonBlankString, isRecord } from "../../validation";

function isOperation(value: unknown): value is keyof typeof operationArguments {
	return typeof value === "string" && Object.hasOwn(operationArguments, value);
}

export function isOperationsInput(input: unknown): input is OperationsInput {
	if (!isRecord(input) || Object.keys(input).length !== 2 || !isOperation(input.action)) {
		return false;
	}
	const { args } = input;
	if (!isRecord(args) || Object.keys(args).length !== 1) {
		return false;
	}
	return isNonBlankString(args[operationArguments[input.action]]);
}
