# Dusk Connect (`@dusk/connect`)

![Dusk Connect design](./dusk-connect.png)

A lean, zero-dependency, framework-agnostic SDK for **multi-transport Dusk Wallet integration** (browser extensions, standalone Dusk Web Wallet popup, and future mobile/relay transports), Rusk HTTP/RUES node access, Rust WASM data-driver contract calls, and optional Connect UI.

## Entrypoints

- `@dusk/connect` — `DuskWallet`, provider discovery, `DuskError` / `isDuskError`, `createWebPopupProviderDetail`, `createDuskNodeClient`, `createDuskContract`, `createDuskApp`, and canonical value codecs (`values.ts`).
- `@dusk/connect/popup` — Canonical cross-origin popup wire protocol (`dusk.connect.popup` v1) and `createWebPopupProvider`.
- `@dusk/connect/ui` — Side-effect-free `createDuskConnectModal`, `createDuskConnectKit`, and `<dusk-connect-button>` (explicitly registered via `defineDuskConnectButton()`).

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
