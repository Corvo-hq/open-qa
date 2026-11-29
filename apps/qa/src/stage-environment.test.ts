import { expect, it } from "vitest";
import { stageEnvironment } from "./stage-environment";

it("keeps runtime and headed display settings without forwarding conductor credentials", () => {
  expect(
    stageEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/test",
      DISPLAY: ":0",
      LANG: "en_US.UTF-8",
      XDG_RUNTIME_DIR: "/run/user/1000",
      WAYLAND_DISPLAY: "wayland-0",
      PLAYWRIGHT_BROWSERS_PATH: "/opt/qa/browsers",
      NODE_EXTRA_CA_CERTS: "/opt/qa/ca.pem",
      GH_TOKEN: "test-secret",
      ANTHROPIC_API_KEY: "test-secret",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/test-credentials",
      NODE_OPTIONS: "--inspect",
      QA_STAGE_CONFIG: "test-secret",
      XDG_CUSTOM_SECRET: "test-secret",
    })
  ).toEqual({
    PATH: "/usr/bin",
    HOME: "/home/test",
    DISPLAY: ":0",
    LANG: "en_US.UTF-8",
    XDG_RUNTIME_DIR: "/run/user/1000",
    WAYLAND_DISPLAY: "wayland-0",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/qa/browsers",
  });
});
