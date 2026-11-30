"use client";
import { useState } from "react";
import { Button } from "@/ui/components/button";

export function CopyCommand({ args }: { args: string[] }) {
  const [message, setMessage] = useState("");
  const command = args
    .map((arg) => (/^[a-zA-Z0-9_./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"))
    .join(" ");
  return (
    <div className="flex flex-wrap items-center gap-3">
      <code className="text-small select-all wrap-anywhere">{command}</code>
      <Button
        variant="secondary"
        className="min-h-11"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            setMessage("Copied");
          } catch {
            setMessage("Select the command to copy it.");
          }
        }}
      >
        Copy command
      </Button>
      <span role="status">{message}</span>
    </div>
  );
}
