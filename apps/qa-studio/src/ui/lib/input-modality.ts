export type InputModality = "keyboard" | "pointer";

type ModalityTarget = {
  documentElement: { dataset: DOMStringMap };
  addEventListener: (type: string, listener: () => void, capture: boolean) => void;
  removeEventListener: (type: string, listener: () => void, capture: boolean) => void;
};

/**
 * Keeps `data-input` on <html> at the way the user last acted, so a menu,
 * dialog or sheet a key opened appears in place while one a click opened
 * moves in, and only keyboard focus draws a ring (`app/globals.css`).
 * Returns the cleanup.
 */
export function trackInputModality(doc: ModalityTarget = document): () => void {
  const record = (modality: InputModality) => () => {
    doc.documentElement.dataset.input = modality;
  };
  const keyboard = record("keyboard");
  const pointer = record("pointer");
  // Capture, so the attribute is set before the handler that opens anything.
  doc.addEventListener("keydown", keyboard, true);
  doc.addEventListener("pointerdown", pointer, true);
  return () => {
    doc.removeEventListener("keydown", keyboard, true);
    doc.removeEventListener("pointerdown", pointer, true);
  };
}
