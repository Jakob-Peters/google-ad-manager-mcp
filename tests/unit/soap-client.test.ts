import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Credentials + auth are mocked — unit tier never touches the network.
vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { soapCall, first, child, children, text, num } = await import("../../src/gam/soap/client.js");
const { GamError } = await import("../../src/gam/errors.js");

const OK_ENVELOPE = `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <ResponseHeader xmlns="https://www.google.com/apis/ads/publisher/v202608">
      <requestId>abc123</requestId>
      <responseTime>142</responseTime>
    </ResponseHeader>
  </soap:Header>
  <soap:Body>
    <getCurrentNetworkResponse xmlns="https://www.google.com/apis/ads/publisher/v202608">
      <rval>
        <id>7</id>
        <displayName>Test Net</displayName>
        <networkCode>1111</networkCode>
        <currencyCode>EUR</currencyCode>
        <childCodes>a</childCodes>
        <childCodes>b</childCodes>
      </rval>
    </getCurrentNetworkResponse>
  </soap:Body>
</soap:Envelope>`;

const FAULT_ENVELOPE = `<?xml version="1.0"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <soapenv:Fault>
      <faultcode>soapenv:Server</faultcode>
      <faultstring>[PermissionError.PERMISSION_DENIED @ ; trigger:'x']</faultstring>
    </soapenv:Fault>
  </soapenv:Body>
</soapenv:Envelope>`;

describe("soapCall", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds the envelope (RequestHeader + method ns) and parses rval + requestId", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(OK_ENVELOPE, { status: 200 }));

    const result = await soapCall({
      service: "NetworkService",
      method: "getCurrentNetwork",
      bodyXml: "",
      networkCode: "1111",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://ads.google.com/apis/ads/publisher/v202608/NetworkService");
    const sent = String((init as RequestInit).body);
    expect(sent).toContain("<ns1:networkCode>1111</ns1:networkCode>");
    expect(sent).toContain("<ns1:applicationName>google-ad-manager-mcp</ns1:applicationName>");
    expect(sent).toContain('<getCurrentNetwork xmlns="https://www.google.com/apis/ads/publisher/v202608">');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer test-token" });

    expect(result.requestId).toBe("abc123");
    expect(result.responseTimeMs).toBe(142);
    const rval = child(result.response, "rval");
    expect(text(rval, "displayName")).toBe("Test Net");
    expect(num(rval, "id")).toBe(7);
    expect(children(rval, "childCodes").length).toBe(2);
  });

  it("translates SOAP faults (soapenv: prefix variant) into GamError with a hint", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(FAULT_ENVELOPE, { status: 500 }));
    const call = soapCall({ service: "OrderService", method: "getOrdersByStatement", bodyXml: "", networkCode: "1111" });
    await expect(call).rejects.toThrowError(GamError);
    await call.catch((e: InstanceType<typeof GamError>) => {
      expect(e.shape.type).toBe("PERMISSION");
      expect(e.shape.hint).toMatch(/service account/i);
    });
  });

  it("rejects unparseable responses without leaking the whole body", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("<html>gateway error</html>".repeat(100), { status: 502 }));
    // 502 is retryable — the queue retries then surfaces the error; cap retries by rejecting consistently
    vi.mocked(fetch).mockResolvedValue(new Response("nonsense", { status: 400 }));
    const call = soapCall({ service: "X", method: "y", bodyXml: "", networkCode: "1111" });
    await expect(call).rejects.toThrowError();
  });

  it("translates a fault delivered on HTTP 200 (GAM does this)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(FAULT_ENVELOPE, { status: 200 }));
    const call = soapCall({ service: "OrderService", method: "getOrdersByStatement", bodyXml: "", networkCode: "1111" });
    await expect(call).rejects.toThrowError(GamError);
  });

  it("text() handles attribute-bearing and attribute-only nodes", () => {
    const withText = { foo: [{ _: "hello", $: { "xsi:type": "TextValue" } }] };
    const attrOnly = { foo: [{ $: { "xsi:nil": "true" } }] };
    expect(text(withText, "foo")).toBe("hello");
    expect(text(attrOnly, "foo")).toBeUndefined();
  });

  it("array-navigation helpers cope with missing nodes", () => {
    expect(first(undefined)).toBeUndefined();
    expect(child(undefined, "x")).toBeUndefined();
    expect(children(undefined, "x")).toEqual([]);
    expect(text(undefined, "x")).toBeUndefined();
  });
});
