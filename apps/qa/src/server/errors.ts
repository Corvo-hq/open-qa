export type ErrorCategory =
  | "identity-rejected"
  | "identity-verifier"
  | "identity-keys"
  | "invalid-request"
  | "conflict"
  | "repository"
  | "secret-manager"
  | "object-store";

// Only server-owned categories cross the logging boundary, never provider errors.
export class ServerFailure extends Error {
  constructor(readonly category: ErrorCategory) {
    super(category.startsWith("identity-") ? "Unauthorized" : "QA service unavailable");
  }
}
export class InvalidRequest extends Error {}
export async function backend<T>(category: ErrorCategory, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ServerFailure) throw error;
    throw new ServerFailure(category);
  }
}
export function logFailure(category: ErrorCategory, route: string, projectId?: string) {
  console.error("QA server request failed", { category, route, projectId });
}
