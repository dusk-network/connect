# Dusk Typed Data

`@dusk/connect` signs typed-data payloads through `wallet.signTypedData(...)` (`dusk_signTypedData`) and loads no cryptography. For hashing, policy validation, and BLS signature verification, install [`@dusk/typed-data`](https://github.com/dusk-network/typed-data) directly:

- [Protocol specification](https://github.com/dusk-network/typed-data/blob/main/docs/typed-data-v1.md)
- [Hashing and verification examples](https://github.com/dusk-network/typed-data#readme)

Verification requires a trusted `{ chainId, origin }` policy and returns a structured result. Check `result.ok`, not the truthiness of the object. Applications must also check signer identity, authorization and replay/expiry rules. Bare-digest verification is not typed-data verification.

## Capability declarations

`getCapabilities().features.signTypedData` and `signTypedDataVersions` are optional,
untrusted provider declarations. Connect forwards them; it does not validate the
versions array or gate `wallet.signTypedData(...)`. Consumers own
feature detection and must still handle RPC refusals and verify the signature:

```ts
const features = (await wallet.getCapabilities())?.features;
const versions = features?.signTypedDataVersions;
const advertisesV1 = features?.signTypedData === true &&
  Array.isArray(versions) &&
  versions.every(version => Number.isSafeInteger(version) && version > 0) &&
  versions.includes(1);
```

A true result is not proof of implementation, signer identity, or signature validity.

Signer resource checks live in `@dusk/typed-data/policy` (`checkPolicyLimits`). They do not define digest validity; verifiers must support otherwise-valid inputs within the spec's floor and may decline larger requests at their transport boundary.
