import { defineFlow } from "@corvo/qa-engine";

export default defineFlow({
  key: "local-web.typescript",
  name: "Synthetic workshop (TypeScript)",
  story: "A visitor confirms a seat at an invented workshop.",
  tier: "T1",
  prod: "never",
  record: ["rrweb"],
  budget: { actions: 3, minutes: 1 },
  actors: { visitor: { views: ["page"] } },
  views: { page: { surface: "web", start: "/" } },
  setup: [{ hook: "fixture.seed" }],
  steps: [
    {
      id: "reserve",
      do: "Reserve a seat for event {{vars.eventId}}.",
      expect: [{ "web.visible": { view: "page", text: "Reservation confirmed" } }],
    },
  ],
});
