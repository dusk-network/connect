# Dusk Wallet Implementer Guide

This guide is for wallet teams that want to expose a Dusk provider compatible
with `@dusk/connect` and the v0.1 Dusk Wallet provider API.

Canonical source ownership:

- Discovery protocol: [wallet-discovery.md](./wallet-discovery.md)
- Provider API: [dusk-network/wallet docs/provider-api.md](https://github.com/dusk-network/wallet/blob/main/docs/provider-api.md)
- Security/threat model: [dusk-network/wallet docs/SECURITY.md](https://github.com/dusk-network/wallet/blob/main/docs/SECURITY.md)
- Runnable SDK fixture: `examples/reference-wallet/`
- SDK conformance coverage: `src/wallet.test.ts` and `src/wallet-inpage.integration.test.ts`

Discovery is event-based:

- wallets listen for `dusk:requestProvider`
- wallets answer with `dusk:announceProvider`
- the announced provider exposes an EIP-1193-like object with Dusk RPC methods

The canonical discovery event spec lives in
[wallet-discovery.md](./wallet-discovery.md).

## Required Discovery Events

- `dusk:requestProvider`
- `dusk:announceProvider`

## Wallet Metadata

`detail.info` must include:

- `uuid`
- `name`
- `icon`
- `rdns`

Generate a random UUIDv4 once per provider instance/page, and reuse it with the
same provider object for all announcements. Keep `rdns` stable across versions
as a self-attested product hint, for example `com.example.wallet`. Neither field
authenticates a wallet. Keep discovery UUIDs separate from internal bridge routing
IDs. See the [collision and preference rules](./wallet-discovery.md#selection-rules).
The snippets below use `crypto.randomUUID()` in a secure context or on localhost.

## Provider Surface

The announced provider should expose:

- `request({ method, params, expected? })`
- `on(eventName, handler)`
- `once(eventName, handler)`
- `off(eventName, handler)`
- `removeListener(eventName, handler)`
- `removeAllListeners(eventName?)`
- `isConnected()`
- `chainId`
- `profiles`
- `isAuthorized`
- `isDusk === true`

Profiles are the provider identity model. A profile contains the public account
and may include the explicitly approved shareable shielded receive address and
the account's `.dusk` name:

```ts
type DuskProfile = {
  profileId: string;
  account: string;
  shieldedAddress?: string;
  name?: string;
};
```

`account` is the Base58 encoding of the profile's 96-byte compressed Moonlight
BLS public key. Connect exposes `accountToHex(account)` and
`hexToAccount(publicKey)` for validated conversion without a second profile
disclosure.

Send `name` only after checking that the name's forward record
(`moonlight_address`) points to the profile's `account`, and send its canonical
lowercase spelling. Never send a name that points only to the profile's shielded
address. Emit `profilesChanged` when a later check changes or removes the name.
Connect drops a `name` that is not a canonical `.dusk` name and shows a kept one
in place of the shortened account; dApps treat it as display only.

## RPC Method Summary

The wallet repo's provider API is the canonical source for method parameters,
permissions, errors, and limits. Wallets should expose these v0.1 methods:

- `dusk_getCapabilities`
- `dusk_requestProfiles`
- `dusk_profiles`
- `dusk_requestShieldedAddress`
- `dusk_chainId`
- `dusk_switchNetwork`
- `dusk_getPublicBalance`
- `dusk_estimateGas`
- `dusk_sendTransaction`
- `dusk_watchAsset`
- `dusk_signMessage`
- `dusk_signTypedData`
- `dusk_signAuth`
- `dusk_disconnect`

### Context Pinning & Send Error Metadata

For signing and transaction methods (`dusk_sendTransaction`, `dusk_signMessage`, `dusk_signTypedData`, `dusk_signAuth`), `@dusk/connect` passes an optional `expected?: { chainId?: string; account?: string }` envelope field on `request(...)`. Wallets should reject mismatches before signing with code `4900` and `data: { reason: "context_changed", sent: false }`.

For `dusk_sendTransaction` failures, `@dusk/connect` fails closed to `outcome_unknown` unless the error proves nothing was broadcast:
- Attach `data: { sent: false, ... }` when a failure is guaranteed pre-broadcast (e.g., validation, context mismatch, lock/disconnect before dispatch).
- Attach `data: { reason: "outcome_unknown", sent: "unknown", hash? }` (code `4900`) whenever broadcast may have succeeded after signing.

## Event Semantics

If your wallet supports connection state changes, emit:

- `connect`
- `disconnect`
- `profilesChanged`
- `chainChanged`
- `duskNodeChanged`

Recommended behavior:

- emit `connect` after a successful `dusk_requestProfiles`
- emit `profilesChanged` when visible profile fields change
- emit `profilesChanged([])` when the wallet is locked or no profile fields are visible
- emit `chainChanged` when the active CAIP-2 chain id changes
- emit `duskNodeChanged` when the selected node or network details change
- emit `disconnect` when the origin loses authorization or the wallet disconnects

`profilesChanged([])` is not necessarily a permission revoke. It may also mean
the wallet is locked. Use `disconnect` for explicit disconnection or permission
loss.

## Minimal Reference Injection

```js
const DUSK_REQUEST_PROVIDER_EVENT = "dusk:requestProvider";
const DUSK_ANNOUNCE_PROVIDER_EVENT = "dusk:announceProvider";

const info = {
  uuid: crypto.randomUUID(),
  name: "Example Wallet",
  icon: "data:image/svg+xml,...",
  rdns: "com.example.wallet",
};

function createEmitter() {
  const listeners = new Map();

  return {
    on(eventName, handler) {
      const set = listeners.get(eventName) ?? new Set();
      set.add(handler);
      listeners.set(eventName, set);
    },
    off(eventName, handler) {
      listeners.get(eventName)?.delete(handler);
    },
    emit(eventName, payload) {
      for (const handler of listeners.get(eventName) ?? []) handler(payload);
    },
    removeAllListeners(eventName) {
      if (eventName) listeners.delete(eventName);
      else listeners.clear();
    },
  };
}

const events = createEmitter();
let authorized = false;
let chainId = "dusk:2";
const profile = {
  profileId: "profile:0",
  account: "dusk1example...",
};
const shieldedAddress = "dusk1shielded...";

function visibleProfiles(includeShielded = false) {
  if (!authorized) return [];
  return [
    {
      ...profile,
      ...(includeShielded ? { shieldedAddress } : {}),
    },
  ];
}

const provider = {
  isDusk: true,
  get chainId() {
    return chainId;
  },
  get profiles() {
    return visibleProfiles();
  },
  get isAuthorized() {
    return authorized;
  },
  isConnected() {
    return true;
  },
  on: events.on,
  off: events.off,
  removeListener: events.off,
  removeAllListeners: events.removeAllListeners,
  once(eventName, handler) {
    const wrapped = (payload) => {
      events.off(eventName, wrapped);
      handler(payload);
    };
    events.on(eventName, wrapped);
  },
  async request({ method, params, expected }) {
    switch (method) {
      case "dusk_getCapabilities":
        return {
          provider: info.rdns,
          walletVersion: "0.0.0",
          chainId,
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          methods: [
            "dusk_getCapabilities",
            "dusk_requestProfiles",
            "dusk_profiles",
            "dusk_requestShieldedAddress",
            "dusk_chainId",
            "dusk_switchNetwork",
            "dusk_getPublicBalance",
            "dusk_estimateGas",
            "dusk_sendTransaction",
            "dusk_watchAsset",
            "dusk_signMessage",
            "dusk_signAuth",
            "dusk_disconnect",
          ],
          txKinds: ["transfer", "contract_call"],
          limits: {
            maxFnArgsBytes: 65536,
            maxFnNameChars: 64,
            maxMemoBytes: 512,
          },
          features: {
            shieldedRead: false,
            shieldedRecipients: true,
            shieldedReceiveAddress: true,
            signMessage: true,
            signAuth: true,
            contractCallPrivacy: true,
            watchAsset: true,
          },
        };

      case "dusk_requestProfiles": {
        authorized = true;
        const includeShielded = Boolean(params?.shieldedReceiveAddress);
        const profiles = visibleProfiles(includeShielded);
        events.emit("connect", { chainId });
        events.emit("profilesChanged", profiles);
        return profiles;
      }

      case "dusk_profiles":
        return visibleProfiles();

      case "dusk_requestShieldedAddress":
        authorized = true;
        return {
          address: shieldedAddress,
          account: profile.account,
          profileId: profile.profileId,
          chainId,
        };

      case "dusk_chainId":
        return chainId;

      case "dusk_disconnect":
        authorized = false;
        events.emit("disconnect", { code: 4900, message: "Disconnected" });
        events.emit("profilesChanged", []);
        return true;

      default:
        throw Object.assign(new Error(`Unsupported method: ${method}`), { code: 4200 });
    }
  },
};

function announce() {
  window.dispatchEvent(
    new CustomEvent(DUSK_ANNOUNCE_PROVIDER_EVENT, {
      detail: { info, provider },
    })
  );
}

window.addEventListener(DUSK_REQUEST_PROVIDER_EVENT, announce);
announce();
```

## Integration Verification

Verify your provider directly against `createDuskWallet()` in a browser-like test environment (`jsdom` or `happy-dom`) by announcing via `dusk:announceProvider` and exercising discovery, `connect()`, `refresh()`, `getCapabilities()`, `ensureChain()`, `expected` context pinning, `disconnect()`, and provider events (`connect`, `disconnect`, `profilesChanged`, `chainChanged`, `duskNodeChanged`).

See `src/wallet-inpage.integration.test.ts` and `examples/reference-wallet/` for reference harnesses.
