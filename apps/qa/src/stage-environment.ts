const stageEnvironmentKeys = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  // Playwright resolves the preinstalled browser path in the Node process.
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

export function stageEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    stageEnvironmentKeys.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]]))
  );
}
