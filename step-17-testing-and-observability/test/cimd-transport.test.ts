/// <reference types="@cloudflare/vitest-plugin/types" />

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-transport";

// A literal public IPv4 address skips the DNS-over-HTTPS pre-screen, so these
// tests exercise the URL and redirect rules without network access.
const CLIENT_URL = "https://8.8.8.8/client.json";

function stubFetch(response: () => Response | Promise<Response>) {
  const mock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
  vi.stubGlobal("fetch", mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CIMD transport", () => {
  it("returns a 304 Not Modified so the plugin can revalidate its cache", async () => {
    stubFetch(() => new Response(null, { status: 304 }));

    const response = await fetchClientMetadataResource(CLIENT_URL);

    expect(response.status).toBe(304);
  });

  it("never forwards caller bearer credentials to a client metadata host", async () => {
    const mock = stubFetch(() => new Response("{}"));
    await fetchClientMetadataResource(CLIENT_URL, {
      headers: { authorization: "Bearer user-token", "proxy-authorization": "Basic user-secret", accept: "application/json" },
    });
    const init = mock.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("proxy-authorization")).toBe(false);
    expect(headers.get("accept")).toBe("application/json");
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      stubFetch(
        () =>
          new Response(null, {
            status,
            headers: { location: "https://example.com/other.json" },
          }),
      );

      await expect(fetchClientMetadataResource(CLIENT_URL)).rejects.toThrow(
        /refused a redirect/,
      );
    });
  }

  it("refuses plain HTTP", async () => {
    const mock = stubFetch(() => new Response("{}"));

    await expect(
      fetchClientMetadataResource("http://8.8.8.8/client.json"),
    ).rejects.toThrow(/requires HTTPS/);
    expect(mock).not.toHaveBeenCalled();
  });

  it("refuses credentials and fragments in the URL", async () => {
    const mock = stubFetch(() => new Response("{}"));

    await expect(
      fetchClientMetadataResource("https://user:pass@8.8.8.8/client.json"),
    ).rejects.toThrow(/credentials or a fragment/);
    await expect(
      fetchClientMetadataResource("https://8.8.8.8/client.json#section"),
    ).rejects.toThrow(/credentials or a fragment/);
    expect(mock).not.toHaveBeenCalled();
  });

  it("only allows GET and HEAD, without a body", async () => {
    const mock = stubFetch(() => new Response("{}"));

    await expect(
      fetchClientMetadataResource(CLIENT_URL, { method: "POST" }),
    ).rejects.toThrow(/only allows GET and HEAD/);
    await expect(
      fetchClientMetadataResource(CLIENT_URL, { method: "GET", body: "{}" }),
    ).rejects.toThrow(/refused a request body/);
    expect(mock).not.toHaveBeenCalled();
  });

  it("refuses special-use literal addresses", async () => {
    for (const url of [
      "https://127.0.0.1/client.json",
      "https://10.0.0.5/client.json",
      "https://169.254.169.254/client.json",
      "https://[::1]/client.json",
      "https://[fd00::1]/client.json",
      "https://[::ffff:127.0.0.1]/client.json",
    ]) {
      await expect(fetchClientMetadataResource(url)).rejects.toThrow(
        /special-use address/,
      );
    }
  });

  it("pre-screens A and AAAA DNS answers concurrently before fetching the document", async () => {
    let inFlightLookups = 0;
    let maximumConcurrentLookups = 0;
    const mock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request
        ? new URL(input.url)
        : new URL(input.toString());
      if (url.hostname === "cloudflare-dns.com") {
        inFlightLookups += 1;
        maximumConcurrentLookups = Math.max(maximumConcurrentLookups, inFlightLookups);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlightLookups -= 1;
        const isIpv4 = url.searchParams.get("type") === "A";
        const answer = isIpv4
          ? { type: 1, data: "8.8.8.8" }
          : { type: 28, data: "2001:4860:4860::8888" };
        return new Response(JSON.stringify({ Status: 0, Answer: [answer] }), {
          headers: { "content-type": "application/dns-json" },
        });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", mock);

    const response = await fetchClientMetadataResource(
      "https://metadata.example/client.json",
    );

    expect(response.status).toBe(200);
    expect(maximumConcurrentLookups).toBe(2);
    expect(mock).toHaveBeenCalledTimes(3);
  });
});
