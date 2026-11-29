import { expect, it, vi } from "vitest";
import {
  createDiscordResultTransport,
  createGitHubResultTransport,
  type ResultHttp,
} from "./result-transports";

const signal = new AbortController().signal;
const repository = "example/product";
const token = "ghs_FAKE_QA_ONLY";
const github = (http: ResultHttp) =>
  createGitHubResultTransport({
    appId: 1045,
    repositories: [repository],
    installationToken: async () => token,
    http,
  });
it("maps status, create and update to the dedicated App HTTP requests", async () => {
  const http = vi.fn<ResultHttp>(async () => new Response(null, { status: 201 }));
  const transport = github(http);
  await transport.status(
    {
      repository,
      sha: "a".repeat(40),
      context: "open-qa/smoke",
      state: "failure",
      description: "1 flows, 1 failed",
      targetUrl: "https://reports.example.org/report.html",
    },
    signal
  );
  await transport.createComment({ repository, pullRequest: 12, body: "result" }, signal);
  await transport.updateComment({ repository, pullRequest: 12, id: 13, body: "latest" }, signal);
  expect(http.mock.calls.map(([url, init]) => [url.pathname, init.method])).toEqual([
    [`/repos/example/product/statuses/${"a".repeat(40)}`, "POST"],
    ["/repos/example/product/issues/12/comments", "POST"],
    ["/repos/example/product/issues/comments/13", "PATCH"],
  ]);
  expect(JSON.parse(http.mock.calls[0]![1].body as string)).toMatchObject({
    target_url: "https://reports.example.org/report.html",
  });
  for (const [url, init] of http.mock.calls) {
    expect(url.origin).toBe("https://api.github.com");
    expect(init).toMatchObject({
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${token}` },
    });
  }
});
it("lists bounded pages using verified App attribution", async () => {
  const http = vi.fn<ResultHttp>(async () =>
    Response.json(
      Array.from({ length: 100 }, (_, i) => ({
        id: i + 1,
        body: "comment",
        performed_via_github_app: i ? null : { id: 1045 },
        user: { login: "not-an-authority" },
      }))
    )
  );
  const result = await github(http).comments({ repository, pullRequest: 12, page: 2 }, signal);
  expect(result.nextPage).toBe(3);
  expect(result.comments[0]).toEqual({ id: 1, body: "comment", appId: 1045 });
  expect(result.comments[1]!.appId).toBeNull();
  expect(http.mock.calls[0]![0].search).toBe("?per_page=100&page=2");
});
it("refuses repositories outside the installation allowlist before obtaining credentials", async () => {
  const installationToken = vi.fn(async () => token);
  const http = vi.fn<ResultHttp>();
  const transport = createGitHubResultTransport({
    appId: 1045,
    repositories: [repository],
    installationToken,
    http,
  });
  await expect(
    transport.comments({ repository: "other/repo", pullRequest: 1, page: 1 }, signal)
  ).rejects.toEqual(new Error("QA result delivery failed"));
  expect(installationToken).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});
it.each([401, 403, 429, 500, 302])(
  "suppresses provider error bodies and rejects HTTP %i",
  async (status) => {
    const http: ResultHttp = async () => new Response(`secret ${token}`, { status });
    await expect(
      github(http).comments({ repository, pullRequest: 1, page: 1 }, signal)
    ).rejects.toEqual(new Error("QA result delivery failed"));
  }
);
it("bounds response bytes and suppresses parse errors", async () => {
  for (const body of ["{secret-invalid-json", " ".repeat(2 * 1024 * 1024 + 1)]) {
    await expect(
      github(async () => new Response(body)).comments(
        { repository, pullRequest: 1, page: 1 },
        signal
      )
    ).rejects.toEqual(new Error("QA result delivery failed"));
  }
});
it("maps the webhook payload with mentions disabled and suppresses fetch errors", async () => {
  const http = vi.fn<ResultHttp>(async () => new Response(null, { status: 204 }));
  const transport = createDiscordResultTransport({
    webhook: "https://discord.com/api/webhooks/12345/FAKE_ONLY",
    http,
  });
  await transport.send({ content: "@everyone result", allowedMentions: { parse: [] } }, signal);
  expect(http.mock.calls[0]![1]).toMatchObject({ redirect: "error", signal });
  expect(JSON.parse(http.mock.calls[0]![1].body as string)).toEqual({
    content: "@everyone result",
    allowed_mentions: { parse: [] },
  });
  http.mockRejectedValueOnce(new Error("webhook-secret"));
  await expect(
    transport.send({ content: "result", allowedMentions: { parse: [] } }, signal)
  ).rejects.toEqual(new Error("QA result delivery failed"));
});
it.each([
  "http://discord.com/api/webhooks/12345/secret",
  "https://evil.example.org/api/webhooks/12345/secret",
  "https://fixture@discord.com/api/webhooks/12345/secret",
  "https://discord.com/api/webhooks/12345/secret?token=secret",
])("rejects unsafe webhook configuration", (webhook) => {
  expect(() => createDiscordResultTransport({ webhook, http: vi.fn() })).toThrow(
    "Invalid QA Discord transport configuration"
  );
});
