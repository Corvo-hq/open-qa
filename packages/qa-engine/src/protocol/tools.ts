/** Shared page tool vocabulary for stage registration and conductor-side permissions. */
export const flowToolNames = ["step_done", "step_blocked", "arm"] as const;
/** The conductor's shared blackboard: vars per actor, readable by every actor, and signals. */
export const blackboardToolNames = ["vars_set", "vars_get", "signal_send"] as const;
export const observationMethods = ["snapshot", "screenshot", "text"] as const;
export const observationToolNames = [
  "view_list",
  ...observationMethods.map((method) => `view_${method}` as const),
];
export const webToolNames = [
  "web_goto",
  "web_back",
  "web_reload",
  "web_click",
  "web_fill",
  "web_press",
  "web_select",
  "web_scroll",
  "web_wait_for",
  "web_open_window",
] as const;
export const screenToolNames = [
  "screen_click",
  "screen_double_click",
  "screen_drag",
  "screen_type",
  "screen_key",
  "screen_scroll",
] as const;
export const pageToolNames = [
  ...observationToolNames,
  ...flowToolNames,
  ...blackboardToolNames,
  ...webToolNames,
  ...screenToolNames,
];

export const telegramToolNames = [
  "telegram_send",
  "telegram_read",
  "telegram_wait_for",
  "telegram_open_button",
] as const;

export const discordToolNames = [
  "discord_read",
  "discord_wait_for",
  "discord_open_button",
] as const;

export const emailToolNames = ["email_read", "email_open_link"] as const;
