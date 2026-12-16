# Roadmap

Ideas in rough order of use, not promises or dates. Missing something, or want to help? [Open an issue](https://github.com/Jakob-Peters/google-ad-manager-mcp/issues).

## Several GAM networks from one server

*Requested by a user.* Today one instance reads one network, plus one optional test network (`GAM_TEST_NETWORK_CODE`). To reach more, add the server to your MCP client once per network, each with its own `GOOGLE_AD_MANAGER_NETWORK_CODE`.

Planned: a list of networks in one instance, for anyone who runs several GAM accounts (Small Business or 360).
- A tool that lists the configured networks by name; every tool that reads or writes GAM already takes `network_code`. Every answer names its network.
- Credentials per network, or one service account added to all of them.
- No silent default when several networks are configured: the assistant asks or is told which one.
- Writes stay off per network until switched on, with a separate sandbox for each production network.
- Skills load the GAM profile that matches the network.

## AdCP: direct buying by agents

[AdCP](https://docs.adcontextprotocol.org) (Ad Context Protocol) is an open standard for buying media through AI agents, over MCP. Planned: a translation layer that lets a buyer's agent book **direct campaigns** in GAM through this server.

| AdCP task | This server |
|---|---|
| `get_products` | Products the publisher defines (ad units, sizes, price), checked with `gam_forecast_availability` |
| `create_media_buy` | `gam_write_plan` `entity: booking`: an order and its line items |
| `update_media_buy` | `gam_write_plan` on the order or line items |
| `get_media_buy_delivery` | `gam_run_report`, `gam_check_pacing` |

## AAMP: direct buying by agents

[AAMP](https://iabtechlab.com/standards/aamp-agentic-advertising-management-protocols/) (Agentic Advertising Management Protocols) is IAB Tech Lab's framework, built on OpenDirect and AdCOM. Planned: the same kind of translation layer, for **direct campaigns** only. IAB Tech Lab's open-source [Seller Agent](https://iabtechlab.github.io/seller-agent) already works with GAM, so the first step is to see whether this server should sit behind it rather than next to it.

### For both protocols
- Direct buying only: orders and line items. Auctions, programmatic deals and audience activation are out of scope.
- One shared core (products, availability, booking, delivery), with a thin translation per protocol.
- The publisher stays in control: only products they publish can be bought, prices come from them, and a booking is a draft until a person approves it.
- The buyer is identified and sees only its own campaigns. This comes before any buyer gets access.
- Built and tested on a test network first, with AdCP's own conformance tests where they apply.

## Also planned

- **REST only.** Google shuts SOAP down on 1 March 2028; PQL, change history, ads.txt diagnostics, team memberships and device-category forecasts move over when REST offers them.
- A rejected report names the exact fields that clash.
- `gam-setup` learns house rules for bookings (sizes, names, defaults) from recent line items.
- Shorter answers from `gam_private_auctions`.
- Verify the write suites that are built but off by default (deals, users, audiences, video and more).
- Major upgrades of `zod` and `vitest`.
