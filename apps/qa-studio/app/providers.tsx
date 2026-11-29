"use client";
import { AppHeight } from "@/ui/kit/use-app-height";
import NextLink from "next/link";
import { UiProvider } from "@/ui/runtime";
import { InputModality } from "@/ui/input-modality";
import { TooltipProvider } from "@/ui/components/tooltip";
import { Toaster } from "@/ui/components/sonner";
const localOnline = { subscribe: () => () => {}, getSnapshot: () => true };
export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <UiProvider Link={NextLink} online={localOnline}>
      <TooltipProvider>
        <InputModality />
        <AppHeight />
        {children}
        <Toaster />
      </TooltipProvider>
    </UiProvider>
  );
}
