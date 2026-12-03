import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createClassificationRegistry } from "./classification-registry";

const neutralRegistry = createClassificationRegistry();

/** Read the deployment-owned JSON configuration selected by OPEN_QA_CLASSIFICATION_REGISTRY. */
export function loadClassificationRegistry(path = process.env.OPEN_QA_CLASSIFICATION_REGISTRY) {
  if (!path) return neutralRegistry;
  if (!isAbsolute(path))
    throw new Error("OPEN_QA_CLASSIFICATION_REGISTRY must be an absolute path");
  return createClassificationRegistry(JSON.parse(readFileSync(path, "utf8")));
}
