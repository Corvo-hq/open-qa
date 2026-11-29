import { createHash } from "node:crypto";
import { z } from "zod";
import type { Lease } from "./ports";

/** An inbox is private to its actor; flow-shared inboxes are deliberately rejected. */
export function emailLease(leases: readonly Lease[], actor: string, marker?: string): string {
  const typed = leases
    .flatMap((lease) => lease.allocations ?? [])
    .filter((item) => item.actor === actor && item.kind === "email-inbox")
    .map((item) => item.value.address ?? item.value.email);
  const values = typed;
  if (values.length !== 1 || !z.email().safeParse(values[0]).success)
    throw new Error("Email requires exactly one actor-owned email-inbox address");
  return emailAddress(values[0] as string, actor, marker);
}

export function emailAddress(address: string, actor: string, marker?: string): string {
  if (!marker) return address;
  const [local, domain] = address.split("@");
  const suffix = createHash("sha256").update(actor).digest("hex").slice(0, 8);
  const result = `${local}+${marker}-${suffix}@${domain}`;
  if (!z.email().safeParse(result).success) throw new Error("Invalid run-specific inbox address");
  return result;
}
