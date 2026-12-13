import { describe, expect, it } from "vitest";
import { parseRobots, pathAllowed, PoliteFetcher, RobotsDenied } from "../../poller/src/http";

describe("polite HTTP", () => {
  it("parses crawl-delay and disallow, and allows the job-board paths", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /embed/\nCrawl-delay: 1\n");
    expect(rules.crawlDelaySec).toBe(1);
    expect(pathAllowed(rules, "/embed/job_board")).toBe(false);
    expect(pathAllowed(rules, "/v1/boards/acme/jobs")).toBe(true);
  });

  it("backs off on 429", async () => {
    const slept: number[] = [];
    let now = 0;
    let calls = 0;
    const http = new PoliteFetcher(
      async () => {
        calls += 1;
        if (calls === 1) return new Response("no", { status: 429, headers: { "retry-after": "2" } });
        return Response.json({ ok: true });
      },
      async (ms) => {
        slept.push(ms);
        now += ms;
      },
      () => now,
      1000,
    );
    http.seedRobots("boards-api.greenhouse.io", { disallow: [], allow: [], crawlDelaySec: null });
    const res = await http.get("https://boards-api.greenhouse.io/v1/boards/acme/jobs");
    expect(res.status).toBe(200);
    expect(slept).toContain(2000);
  });

  it("refuses a path robots.txt disallows", async () => {
    const http = new PoliteFetcher(async () => Response.json({}), async () => undefined, () => 0, 0);
    http.seedRobots("boards-api.greenhouse.io", { disallow: ["/embed/"], allow: [], crawlDelaySec: null });
    await expect(http.get("https://boards-api.greenhouse.io/embed/job_board")).rejects.toBeInstanceOf(RobotsDenied);
  });
});
