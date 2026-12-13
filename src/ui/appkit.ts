import type { DuskWalletState } from "../types.js";
import { createDuskWallet, type DuskWallet, type DuskWalletOptions } from "../wallet.js";
import { createDuskConnectModal, type DuskConnectModal, type DuskConnectModalOptions } from "./modal.js";

/** Options for {@link createDuskConnectKit}. */
export type DuskConnectKitOptions = {
  wallet?: DuskWalletOptions;
  modal?: DuskConnectModalOptions;
};

/** Bundled wallet + modal controller. */
export type DuskConnectKit = Readonly<{
  wallet: DuskWallet;
  modal: DuskConnectModal;
  open: () => void;
  close: () => void;
  destroy: () => void;
  subscribe: (fn: (state: DuskWalletState) => void) => () => void;
}>;

/** Create a bundled wallet session controller and connect modal. */
export function createDuskConnectKit(options: DuskConnectKitOptions = {}): DuskConnectKit {
  const wallet = createDuskWallet(options.wallet);
  const modal = createDuskConnectModal(wallet, options.modal);
  return Object.freeze({
    wallet,
    modal,
    open: () => modal.open(),
    close: () => modal.close(),
    destroy: () => {
      modal.destroy();
      wallet.destroy();
    },
    subscribe: (fn) => wallet.subscribe(fn),
  });
}
