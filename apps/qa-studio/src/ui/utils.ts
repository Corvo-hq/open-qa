import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

import { ANIMATIONS, EASES, TEXT_STEPS } from "./tokens";

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: [...TEXT_STEPS],
      animate: [...ANIMATIONS],
      ease: [...EASES],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
