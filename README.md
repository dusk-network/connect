# Dusk Connect (`@dusk/connect`)

> [!IMPORTANT]
> **Moved & Archived:** As of `0.7.0`, `@dusk-network/connect` (npm) and `@dusk/connect` (JSR) are developed and published from [`dusk-network/app-core`](https://github.com/dusk-network/app-core/tree/main/packages/connect). This standalone repository is archived for historical reference (through `0.6.0`).

![Dusk Connect design](./dusk-connect.png)

A lean, zero-dependency, framework-agnostic SDK for **multi-transport Dusk Wallet integration** (browser extensions, standalone Dusk Web Wallet popup, and future mobile/relay transports), Rusk HTTP/RUES node access, Rust WASM data-driver contract calls, and optional Connect UI.

## Entrypoints

- `@dusk/connect` — `DuskWallet`, provider discovery, `DuskError` / `isDuskError`, `createWebPopupProviderDetail`, `createDuskNodeClient`, `createDuskContract`, `createDuskApp`, and canonical value codecs (`values.ts`).
- `@dusk/connect/popup` — Canonical cross-origin popup wire protocol (`dusk.connect.popup` v1) and `createWebPopupProvider`.
- `@dusk/connect/ui` — Side-effect-free `createDuskConnectModal`, `createDuskConnectKit`, and `<dusk-connect-button>` (explicitly registered via `defineDuskConnectButton()`).

## Popup requests

Wallet responders can import `parsePopupEnvelope` and `isAllowedOpenerOrigin` from `@dusk/connect/popup`.
Check that the message comes from the live opener, validate its exact origin against the wallet's own origin,
and bind subsequent messages to the same origin and session. The parser accepts v1 JSON strings.
On failure, use `reasonCode` for routing and `reason` for diagnostics.

| Code | Meaning |
| --- | --- |
| `invalid_method_type` | Missing or non-string `REQ.method` |
| `unsupported_method` | String outside the interactive method list |
| `invalid_envelope` | Other format, size, or validation failure |

## Quick Start

```ts
import {
  createDuskWallet,
  createWebPopupProviderDetail,
  isDuskError,
} from "@dusk/connect";

const webWallet = createWebPopupProviderDetail({
  connectUrl: "https://wallet.dusk.network/connect.html",
  onPopupBlocked(ctx) {
    // Show a retry/cancel prompt; call ctx.retry() inside a click handler or ctx.cancel()
  },
});

const wallet = createDuskWallet({
  providers: [webWallet],
  nodeUrl: "https://testnet.nodes.dusk.network",
});

wallet.subscribe((state) => {
  if (state.session.status === "connected") {
    console.log("Connected:", state.session.profile.account, state.session.network?.chainId);
  }
});

// Select and connect in one synchronous user click gesture
await wallet.connect({ providerId: webWallet.info.uuid });

// Connected session context is auto-pinned and can be tightened with explicit `expected`
try {
  const tx = await wallet.sendTransaction({
    kind: "transfer",
    privacy: "public",
    to: "<recipient>",
    amount: "1000000000",
    expected: { chainId: "dusk:2" },
  });
  console.log("Submitted:", tx.hash);
} catch (err) {
  if (isDuskError(err) && err.submission === "unknown") {
    // Equivalent to `isDuskError(err, "outcome_unknown")`:
    // Ask the user to check wallet Activity before retrying
  } else if (isDuskError(err, "user_rejected") || isDuskError(err, "popup_blocked_cancelled")) {
    // Safe to retry (`err.submission === "not_sent"`)
  }
}
```

## Immutable Session State

`wallet.state` is a deeply frozen snapshot with a discriminated `session` union — illegal combinations (such as disconnected with stale profiles) are unrepresentable:

```ts
type DuskSession =
  | { readonly status: "disconnected" }
  | { readonly status: "locked"; readonly network: DuskNetwork | null }
  | {
      readonly status: "connected";
      readonly profile: DuskProfile;
      readonly profiles: readonly [DuskProfile, ...DuskProfile[]];
      readonly network: DuskNetwork | null;
    };
```

## Pinning a data-driver

Pass a trusted SHA-256 digest (64 hexadecimal digits, case insensitive) to verify the WASM bytes before instantiation.
Pinned loads require Web Crypto. The cache isolates each URL and digest pair from unpinned loads and evicts failed loads.

```ts
import { createDriverCache } from "@dusk/connect";

const drivers = createDriverCache();
const driver = await drivers.get(driverUrl, { sha256: trustedDigest });
```

The same `sha256` option works with `fetchWasmDataDriver(url, options)` and `loadWasmDataDriver(bytes, options)`.
Omit the option for unpinned loading.

## Contracts & App Container

```ts
import { createDuskApp } from "@dusk/connect";

const app = createDuskApp({
  nodeUrl: "https://testnet.nodes.dusk.network",
  contracts: {
    registry: {
      contractId: "0x...",
      driverUrl: "https://example.com/registry-driver.wasm",
      chain: { chainId: "dusk:2" },
    },
  },
});

const registry = app.contract("registry");
const value = await registry.read("get_owner", { name: "alice.dusk" });
await app.wallet.connect();
const handle = await registry.write("register", { name: "alice.dusk", years: 1n });
const receipt = await handle.wait(); // "executed" | "failed" | "unrecognized" | "timeout" | "unavailable"
```

## Optional Connect UI

```ts
import { createDuskConnectKit, defineDuskConnectButton } from "@dusk/connect/ui";

defineDuskConnectButton(); // explicit registration (package has sideEffects: false)

const kit = createDuskConnectKit({
  modal: { appName: "My Dusk App" },
});
kit.open();
```

## Documentation

- Discovery protocol: [docs/wallet-discovery.md](./docs/wallet-discovery.md)
- Wallet implementer guidance: [docs/wallet-implementer.md](./docs/wallet-implementer.md)
- Dusk Typed Data v1: [docs/typed-data-v1.md](./docs/typed-data-v1.md)
