/**
 * Cross-origin top-level popup `window.postMessage` transport (`dusk.connect.popup` v1).
 *
 * Exports both the dApp-side provider ({@link createWebPopupProvider}) and the
 * canonical wire protocol codec ({@link encodePopupEnvelope}, {@link parsePopupEnvelope})
 * shared with the standalone Dusk Web Wallet `/connect.html` responder.
 *
 * @module
 */

export * from "./protocol.js";
export * from "./provider.js";
