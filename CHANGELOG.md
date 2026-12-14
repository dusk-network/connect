# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-14

### Added

- Popup v1 parsing (`parsePopupEnvelope`) now reports a stable typed `reasonCode` (`"invalid_envelope" | "invalid_method_type" | "unsupported_method"`), and `@dusk/connect/popup` exports `isAllowedOpenerOrigin` for wallet-side responder checks.
- WASM data-driver loads (`loadWasmDataDriver`, `fetchWasmDataDriver`, `createDriverCache().get`), `createDuskContract`, and `createDuskApp` (including `preloadDrivers()`) support an optional `sha256` / `driverSha256` pin verified on a private copy before WASM instantiation and isolated by digest in the driver cache.

### Changed

- Signing and sending share unified parameter normalization and context pinning across typed `DuskWallet` calls, `wallet.request()`, and the popup provider. A nested signing `params.expected` is promoted into the RPC context, and conflicting pins fail closed before dispatch.
- Invalid `watchAsset(null)`, `openPaymentLink(null)`, and `signMessage(null)` calls reject with `DuskError("invalid_params")` instead of raw `TypeError`, and validation error messages are unified across transports.

### Fixed

- Fixed `parsePopupEnvelope` throwing a `TypeError` instead of returning `{ ok: false, reasonCode: "invalid_method_type" }` when `REQ.method` is an object.
- Hardened `sendTransaction` error classification against hostile error objects with throwing `data` or `cause` getters so post-dispatch failures always fail closed as `outcome_unknown`.
- Fixed cross-realm `ArrayBuffer` and `Uint8Array` handling in `bytesToHex`, `toBytes`, and SHA-256 WASM driver verification (e.g. under jsdom).

## [0.5.0] - 2026-12-13

### Breaking Changes

- **Discriminated `DuskSession` state model:** Replaced flat boolean-soup `DuskWalletState` fields (`installed`, `authorized`, `accounts`, `profiles`, `selectedProfile`, `selectedAddress`, `chainId`, `node`, `providerId`, `providerInfo`, `availableProviders`, `lastUpdated`) and all six public epoch/init getters (`selectionEpoch`, `sessionEpoch`, `profilesEpoch`, `networkEpoch`, `networkSwitchEpoch`, `initializing`) with a 6-field immutable `DuskWalletState` (`ready`, `providers`, `selectedProvider`, `preferredProviderMissing`, `session`, `capabilities`) where `session` is `"disconnected" | "locked" | "connected"`.
- **Streamlined `DuskWallet` methods & options:**
  - Replaced `switchChain` / unverified `switchNetwork` with verified `ensureChain(target)` (confirming the active chain before returning and throwing `DuskError("network_changed")` otherwise).
  - Removed `ready()`, `getProfiles()` (use `refresh()`), `sendTransfer()`, and `sendContractCall()` (use `sendTransaction({ kind: "transfer" | "contract_call", ... })`).
  - Replaced `rememberLastUsedProvider` and `providerStorageKey` with `storageKey?: string | null` (pass `null` to disable persistence).
  - Removed `ConnectOptions.reason` and `ConnectOptions.label`, and removed unsupported `memo` from `contract_call` transactions and `autoConnect` from `defaultWrite`.
  - Changed `requestShieldedAddress()` to take no parameters and return a structured `ShieldedAddressResult` (`{ address, account, profileId, chainId? }`) instead of a bare string.
  - Changed `onPopupBlocked` to an SDK-owned recovery controller (`{ connectUrl, method, retry(), cancel(), signal }`) that keeps `Window` handles internal.
  - Removed low-level metadata guards/normalizers (`DUSK_PROVIDER_TRANSPORTS`, `isDuskProviderTransport`, `isDuskProviderInfo`, `isDuskProviderDetail`, `normalizeDuskProviderInfo`, `normalizeDuskProviderDetail`) from the root barrel.
- **Single semantic `DuskError` with fail-closed send outcomes:** Replaced 12 `DuskWallet*Error` subclasses with one `DuskError` carrying a discriminated `reason: DuskErrorReason` (including `"popup_blocked_cancelled"`), optional `submission: "not_sent" | "unknown"` on `dusk_sendTransaction` failures across all transports (including via `wallet.request` and pre-dispatch `contract.write` guards), optional `code`, `data`, and `cause`, plus strict `isDuskError(err, reason?)` and cause-unwrapping `toDuskError(err)` (up to 4 hops, with outcome uncertainty always taking precedence).
- **Unified multi-transport `providers` & lifecycle ownership:** Removed `DuskWalletOptions.fallbackProvider`. Register non-extension transports (such as Dusk Web Wallet popup or mobile relay) through `DuskWalletOptions.providers`; untrusted window announcements are always tagged `transport: "extension"`. `wallet.destroy()` is terminal across all methods (closing in-flight/prepared popups and blocking stale background continuations) and destroys configured `DuskWebPopupProvider` instances passed via `options.providers`.
- **Lean 3-entrypoint zero-dependency package:** Removed `./typed-data`, `./bls`, `./testing`, `src/standards/*`, `src/ensureChain.ts`, and the mandatory `@dusk/typed-data` dependency. Use `@dusk/typed-data` directly when verifying signatures. Entrypoints are now `@dusk/connect`, `@dusk/connect/popup`, and `@dusk/connect/ui`.
- **Direct `createDuskContract` & immutable `createDuskApp`:** Replaced `Proxy`-based `contract.call.*`/`contract.tx.*`/`contract.write.*` and `JsonText` with direct `read(fn, args, opts)`, `prepare(fn, args, opts)`, and `write(fn, args, opts)` (bare `bigint` JSON serialization), an immutable app-owned `node`, and discriminated `TxReceipt` (`executed | failed | unrecognized | timeout | unavailable`).
- **Side-effect-free UI (`@dusk/connect/ui`):** `<dusk-connect-button>` is no longer registered automatically on import — call `defineDuskConnectButton()` explicitly (making `"sideEffects": false` truthful). Removed hardcoded third-party wallet store/icon URLs in favor of injectable `installTargets`.

### Added

- Atomic provisional `wallet.connect({ providerId, shieldedReceiveAddress, keepOpenForFlow })` selecting and preparing gesture-gated transports in one synchronous click without disturbing an already-connected wallet or persisting preference on cancel/reject, plus `wallet.prepareProviderGesture(providerId?, opts?)` and idempotent `wallet.closePreparedPopup(providerId?)`.
- Optional `DuskWalletOptions.autoDiscover?: boolean` (default `true`) so frameworks such as React StrictMode can defer window discovery listener attachment until effect mount via `discoverProviders()`.
- Built-in `wallet.ensureChain(target)` confirming that the wallet actually switched before returning (including `nodeUrl` hydration via `dusk_getCapabilities` for providers without a synchronous `node` getter), throwing `DuskError("network_changed")` otherwise.
- Unified automatic + explicit `expected?: ExpectedContext` (`{ chainId?, account? }`) on `sendTransaction`, `signMessage`, `signTypedData`, `signAuth`, and `request(...)` — auto-pinned from the connected session, merged with explicit fields, verified locally before dispatch, and forwarded to both extension and Web Wallet providers.
- Built-in Dusk node read fallback (`node.getPublicBalance`, `node.getGasPrice`, lossless u64 JSON parsing rejecting decimals, scientific notation, overflow, and duplicate top-level keys) on `DuskWallet` (`nodeUrl`, `expectedChainId`) when a transport such as Web Wallet omits `dusk_getPublicBalance` or `dusk_estimateGas` (including via `wallet.request(...)`).
- Self-evicting `createDriverCache()` so failed WASM fetches never poison contract reads.

### Fixed

- Attached the Web Wallet popup `window` `"message"` listener only while a popup session is active (detaching on teardown/destroy), eliminating React StrictMode listener leaks.
- Fixed uppercase hex 32-byte contract IDs being rejected by `normalizeContractId`.
- Fixed `wallet.disconnect()` clearing session state when the provider resolves to `false`.
- Fixed stale `wallet.refresh()` replies overwriting newer `profilesChanged`, `chainChanged`, or `duskNodeChanged` events.
- Fixed `dusk_sendTransaction` error classification on browser extensions so lost responses, engine `sent: "unknown"` failures (preserving `data.hash`), and malformed post-dispatch hashes fail closed as `outcome_unknown` (`submission: "unknown"`) instead of `"disconnected"` or `"internal"`.
- Fixed mutable shared state snapshots and subscriber list mutations during `_notify()`.
- Fixed transient 503 WASM fetch failures permanently poisoning cached preset contracts.
- Validated `.dusk` names in Web Wallet popup `RES.state.profiles` via the shared canonical normalizer, and validated `estimateGas()` u64 fields and canonical 64-hex `sendTransaction()` hashes.

## [0.4.1] - 2026-12-09

### Fixed

- Gated `DuskWalletOutcomeUnknownError` on web-wallet popup close, timeout, and `destroy()` behind the wallet's pre-sign liveness `PING`/`PONG` (`signingStarted`), so closing or timing out a popup before approval returns a safe-to-retry `4001` or `4900` error instead of `outcome_unknown`.
- Preserved `DuskWalletOutcomeUnknownError` and its structured `data` (including `hash`) when the web-wallet popup returns a `4900` `outcome_unknown` `RES` error, leaving the popup open so the wallet's own guidance screen stays visible without leaving the provider busy.

## [0.4.0] - 2026-12-09

### Added

- Added cross-origin web-wallet popup `window.postMessage` transport (`dusk.connect.popup` v1): `createWebPopupProvider`, `createWebPopupProviderDetail`, `isWebPopupProvider`, and the `@dusk/connect/popup` wire-protocol codec subpath [#68].
- Added `DuskWalletOutcomeUnknownError` (subclass of `DuskWalletDisconnectedError`, `code: 4900`, `data: { reason: "outcome_unknown", requestId, method }`) so dApps can distinguish uncertain post-dispatch sends from safe-to-retry disconnects and correlate uncertain requests [#68].
- Added `DuskWalletOptions.fallbackProvider` so dApps can opt into web-wallet popup fallback only when no browser extension is installed and no unmatched preference is set, upgrading automatically when an extension arrives while the fallback is automatically selected, idle, and unauthorized (or once an unauthorized fallback flow finishes) and never persisting fallback RDNS into `rememberLastUsedProvider` [#68].
- Added `PopupBlockedContext.signal` (`AbortSignal`) and distinct user-cancel handling (`4001`, `popup_blocked_cancelled`) for `onPopupBlocked` recovery flows [#68].
- Added `ERROR_CODES.REQUEST_PENDING` (`-32002`) [#68].

### Changed

- Made numeric byte-array conversion (`bytesToHex`, `toBytes`, contract call `contractId`/`fnArgs`, and `watchAsset`) require integers from 0 through 255 and throw `RangeError` instead of silently truncating out-of-range or fractional values [#68].
- Made the connect modal's Copy button say Copied for 1.5 s, in place of the hint below it [#67].

### Fixed

- Preserved structured provider error `data` (such as `{ reason: "outcome_unknown" }` on `4900`) when `DuskWallet` translates provider errors into typed SDK error subclasses [#68].

## [0.3.0] - 2026-11-02

### Added

- Added optional `DuskProfile.name`, a canonical `.dusk` name that the connect button and modal show in place of the shortened account [#56].
- Added `expectedName` to `runWalletConformance` [#56].
- Added read-only `wallet.initializing` to distinguish pending initialization from a settled success or failure [#44].
- Added opt-in `pinnedNodeUrl` for app reads without changing the existing `nodeUrl` fallback semantics or the wallet's transaction network [#44].
- Added `TxHandle.origin` and `DuskWalletProviderChangedError` [#24].
- Added configurable `providerReadTimeoutMs` (default 10 seconds) and `DuskWalletRequestTimeoutError` for non-interactive provider reads, including initial readiness [#44].
- Added read-only `wallet.networkSwitchEpoch`, a count of switches from one known chain or node to another [#53].
- Added validated conversion between Base58 Moonlight accounts and `0x` public-key hex [wallet#92].
- Added `drcPrincipal()` to build a DRC principal from a Moonlight account or a contract id [#51].
- Added opt-in `./typed-data` hashing exports backed by `@dusk/typed-data` [wallet#22].
- Added opt-in `./bls` verification with a required chain/origin policy and structured result [wallet#22].
- Added read-only `wallet.sessionEpoch` and `wallet.profilesEpoch` [#53].

### Changed

- **Breaking:** Made the DRC20 helper follow the DRC20 standard in dusk-network/contracts: `DrcPrincipal` accounts, `amount` instead of `value`, the standard's struct arguments and `DRC20_METHOD_SIGS` [#51].
- Made discovery first-wins per UUID, ignoring later objects and metadata without disabling the retained entry [#45].
- Deprecated `DuskProviderInfo.conflicted`, which discovery no longer emits [#45].
- Pinned the shared typed-data RC through JSR's npm compatibility registry for reproducible installs [wallet#22].
- **Breaking:** Required explicit choice for unmatched saved preferences or `preferredProviderId` [#42].
- **Breaking:** Made `TxWaitReceipt.ok` nullable for unrecognized execution payloads [#26].
- **Breaking:** Made `tx.wait()` reject with `DuskTxTrackingUnavailableError` when the transaction's submission node is unknown or isn't the read node [#24].
- Separated per-page discovery UUIDs from saved product preferences, with legacy-ID compatibility [#42].

### Fixed

- Stopped contract writes and `sendTransaction` from sending after the network, session or profiles change while the call is prepared [#53].
- Stopped the wallet picker from fetching announcement-controlled icon URLs by rendering only image data URIs or fallback initials [#49].
- Filled `providerId` when a metadata-less explicit provider later announces its own metadata [#48].
- Kept active provider selections unchanged when later discovery introduces additional product matches [#45].
- Cleared the previous provider's chain snapshot before hydrating a replacement provider [#44].
- Filled `wallet.state.node` from the wallet's capabilities on refresh [#18].
- Stopped replaying settled startup errors into contract writes and chain checks after recovery [#44].
- **Breaking:** Validated node URLs at every wallet state ingress and before node I/O: HTTPS or HTTP on loopback, without credentials, queries or fragments. Invalid provider URLs clear the node snapshot; invalid app URLs throw [#44].
- Guarded chain ID types across provider properties, RPCs and events; made `connect` reread provider state instead of trusting its payload as permission [#44].
- Documented that typed-data capability flags are unvalidated declarations, not enforced signing gates [#44].
- Stopped assigning SDK-owned wallet branding from self-reported discovery metadata; kept curated installation choices separate [#46].
- Discard delayed profile and shielded-address responses after disconnect without disabling provider events [#37].
- Preserve valid overlapping connections and reads in an unchanged wallet session [#37].
- Keep refresh results current across authorization and profile changes [#37].
- Prevent stale refresh results from overwriting newer chain/node events [#38].
- Coalesce overlapping refreshes within the same wallet context [#38].
- Declared optional typed-data signing support and protocol versions in provider capabilities [wallet#22].
- Preserved explicit constructor selections when saved product hints become ambiguous [#42].
- Preserved brace-prefixed legacy provider preferences [#42].
- Made live transaction waits race-safe, exact, and retryable [#27].
- Bound asynchronous wallet operations and contract writes to the selected provider [#24].
- Prevented contract proxy facets from being treated as promises [#28].
- Reported unsupported transaction execution payloads as unknown instead of successful [#26].

## [0.2.0] - 2026-07-04

### Added

- Added curated Connect UI install options for missing-wallet flows, with browser-specific Dusk Wallet and Piewallet choices.
- Added known wallet branding for Dusk Wallet and Piewallet rows in the Connect UI.

### Changed

- Clarified that Dusk Connect is published as `@dusk/connect` on JSR and that npm publishing is intentionally separate.
- Changed the missing-wallet `<dusk-connect-button />` flow to open the Connect modal instead of directly redirecting.

### Removed

- Removed app-provided `installUrl` / `install-url` support from the optional Connect UI so install destinations stay SDK-owned.

## [0.1.0] - 2026-05-28

### Added

- Added the public `@dusk/connect` package metadata and JSR publishing configuration.
- Added the profile-first Dusk Wallet provider client for dApps.
- Added wallet discovery support for Dusk-compatible injected providers.
- Added multi-provider handling so dApps can select a wallet when more than one compatible provider is present.
- Added profile connection helpers for `dusk_requestProfiles`, `dusk_profiles`, `profilesChanged`, and `dusk_disconnect`.
- Added explicit shielded receive-address request support for flows that need shielded payment details.
- Added wallet state helpers for connection status, selected wallet metadata, profiles, watched assets, chain id, and node URL.
- Added `createDuskApp()` as a higher-level integration helper that combines wallet, node, contract, and chain utilities.
- Added Dusk node helpers for GraphQL queries, contract reads, transaction lookup, and transaction execution polling.
- Added contract-call helpers for read, prepare, send, and write flows.
- Added DRC20 and DRC721 helpers for metadata, balances, transfers, approvals, ownership, token URI reads, and watched assets.
- Added amount helpers for Lux/DUSK parsing and formatting.
- Added chain helpers and presets for ensuring a wallet is connected to the expected Dusk network.
- Added optional Connect UI helpers, including the connect modal and `<dusk-connect-button />`.
- Added theming hooks for the optional Connect UI via CSS variables.
- Added testing utilities, mock providers, reference wallet fixtures, and conformance helpers for dApp and wallet implementers.
- Added wallet discovery and wallet implementer documentation for Dusk-compatible injected providers.
- Added v0.1 release hygiene documentation.

### Changed

- Renamed the package to `@dusk/connect`.
- Aligned public examples with the current profile API rather than account-style APIs.
- Refreshed Dusk-themed examples for transfer, contract, discovery, DRC20, and DRC721 integrations.
- Clarified JSR install snippets and package publishing expectations.

### Fixed

- Fixed unsafe provider metadata rendering in example UI.
- Fixed disconnect/revocation state handling in the wallet integration helpers.
- Fixed provider event normalization for profile and chain changes.
- Fixed package contents so published artifacts include the built entrypoints and documentation needed by consumers.

[#68]: https://github.com/dusk-network/connect/issues/68
[#67]: https://github.com/dusk-network/connect/pull/67
[#56]: https://github.com/dusk-network/connect/issues/56
[#49]: https://github.com/dusk-network/connect/issues/49
[#53]: https://github.com/dusk-network/connect/issues/53
[#48]: https://github.com/dusk-network/connect/pull/48
[#51]: https://github.com/dusk-network/connect/issues/51
[#45]: https://github.com/dusk-network/connect/issues/45
[#44]: https://github.com/dusk-network/connect/issues/44
[#46]: https://github.com/dusk-network/connect/issues/46
[#38]: https://github.com/dusk-network/connect/issues/38
[#37]: https://github.com/dusk-network/connect/issues/37
[wallet#22]: https://github.com/dusk-network/wallet/issues/22
[#42]: https://github.com/dusk-network/connect/issues/42
[#28]: https://github.com/dusk-network/connect/issues/28
[#27]: https://github.com/dusk-network/connect/issues/27
[#26]: https://github.com/dusk-network/connect/issues/26
[#24]: https://github.com/dusk-network/connect/issues/24
[#18]: https://github.com/dusk-network/connect/issues/18
[wallet#92]: https://github.com/dusk-network/wallet/issues/92

[Unreleased]: https://github.com/dusk-network/connect/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/dusk-network/connect/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/dusk-network/connect/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/dusk-network/connect/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/dusk-network/connect/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/dusk-network/connect/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dusk-network/connect/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/dusk-network/connect/releases/tag/v0.1.0
