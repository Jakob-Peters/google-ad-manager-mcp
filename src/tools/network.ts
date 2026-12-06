import { z } from "zod";
import {
  allowedNetworkCodes,
  assertAllowedNetwork,
  GAM_FORECAST_RPS,
  GAM_RPS,
  GAM_SOAP_API_VERSION,
  getDiscoveryPin,
  getNetworkCode,
  hasCredentials,
} from "../config.js";
import { restGet, idFromResourceName } from "../gam/rest/client.js";
import { defineTool } from "./registry.js";

interface RestNetwork {
  name?: string;
  displayName?: string;
  networkCode?: string;
  propertyCode?: string;
  timeZone?: string;
  currencyCode?: string;
  secondaryCurrencyCodes?: string[];
  effectiveRootAdUnit?: string;
  testNetwork?: boolean;
  networkId?: string;
}

export const networkInfoTool = defineTool({
  name: "gam_network_info",
  description:
    "MODE: read-only. UI: **Admin → Global settings → Network settings**. Returns Google Ad Manager network ground truth: network code, display name, timezone, " +
    "currency, root ad unit id (used as forecast fallback), test-network flag — plus this server's configuration " +
    "echo (API versions, rate limits, credential status). WHEN TO USE: at the start of a session to ground " +
    "timezone/currency for all numbers, or to verify connectivity.",
  inputSchema: {
    network_code: z
      .string()
      .optional()
      .describe("Network to inspect. Default: the configured production network. Must be on the allowlist."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const network = (await restGet(`networks/${networkCode}`, networkCode)) as RestNetwork;
    const pin = getDiscoveryPin();
    return {
      network: {
        networkCode: network.networkCode ?? networkCode,
        displayName: network.displayName,
        timeZone: network.timeZone,
        currencyCode: network.currencyCode,
        secondaryCurrencyCodes: network.secondaryCurrencyCodes ?? [],
        effectiveRootAdUnitId: idFromResourceName(network.effectiveRootAdUnit),
        isTestNetwork: network.testNetwork ?? false,
      },
      server: {
        soapApiVersion: GAM_SOAP_API_VERSION,
        restDiscoveryRevision: pin?.revision ?? "not pinned yet",
        rateLimits: { generalRps: GAM_RPS, forecastRps: GAM_FORECAST_RPS },
        allowedNetworks: allowedNetworkCodes(),
        credentialsConfigured: hasCredentials(),
      },
    };
  },
});
