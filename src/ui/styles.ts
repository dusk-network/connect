/**
 * Shared UI stylesheet for the connect button + modal.
 *
 * We keep this readable (not minified) and reuse it across UI components
 * to avoid duplicating tokens (fonts, colors, radii) and small resets.
 */
const DCONNECT_LIGHT_THEME_CSS = `
  color-scheme: light;
  --dconnect-foreground: #101010;
  --dconnect-card: #FFFFFF;
  --dconnect-primary: #71B1FF;
  --dconnect-muted: #EDEAF3;
  --dconnect-muted-foreground: #636167;
  --dconnect-accent: rgba(113, 177, 255, 0.14);
  --dconnect-destructive: #C95050;
  --dconnect-border: rgba(16, 16, 16, 0.12);
  --dconnect-border-strong: rgba(16, 16, 16, 0.24);
  --dconnect-shadow: 0 18px 48px rgba(16, 16, 16, 0.16);
  --dconnect-shadow-focus: 0 0 0 4px rgba(47, 134, 232, 0.20);
  --dconnect-overlay-bg: rgba(16, 16, 16, 0.36);
  --dconnect-button-bg: #FFFFFF;
  --dconnect-button-border: rgba(16, 16, 16, 0.14);
  --dconnect-button-hover: #F1F0F4;
  --dconnect-control-primary-bg: #101010;
  --dconnect-control-primary-fg: #E2DFE9;
  --dconnect-control-primary-hover-bg: #1E1E22;
  --dconnect-provider-icon-bg: #EDEAF3;
  --dconnect-provider-icon-fg: #101010;
`;

export const DCONNECT_UI_BASE_CSS = `
  :host, .dconnect-overlay {
    /*
      Namespaced theme tokens to avoid collisions with host dApps.
      You can override these on :root or on <dusk-connect-button>.
    */

    --dconnect-font-sans: "Sohne", ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;
    --dconnect-font-mono: "Sohne Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;

    /* Dusk brand foundation */
    --dconnect-radius-sm: 4px;
    --dconnect-radius: 8px;
    --dconnect-radius-lg: 12px;

    --dconnect-foreground: #F2F0EB;
    --dconnect-card: #151518;
    --dconnect-primary: #71B1FF;

    --dconnect-muted: #27272A;
    --dconnect-muted-foreground: #A8A5AF;
    --dconnect-accent: rgba(113, 177, 255, 0.14);
    --dconnect-destructive: #E37A7A;

    --dconnect-border: rgba(242, 240, 235, 0.10);
    --dconnect-border-strong: rgba(242, 240, 235, 0.22);

    --dconnect-ok: #6FBF8E;
    --dconnect-warn: #E8B96A;

    --dconnect-shadow: 0 16px 40px rgba(0, 0, 0, 0.52);

    /* SDK-specific derived tokens */
    --dconnect-overlay-bg: rgba(16, 16, 16, 0.72);
    --dconnect-shadow-focus: 0 0 0 4px rgba(113, 177, 255, 0.24);

    --dconnect-button-bg: #151518;
    --dconnect-button-border: rgba(242, 240, 235, 0.15);
    --dconnect-button-hover: #1B1B1E;
    --dconnect-control-primary-bg: #E2DFE9;
    --dconnect-control-primary-fg: #101010;
    --dconnect-control-primary-hover-bg: #EDEAF3;

    --dconnect-provider-icon-bg: var(--dconnect-muted);
    --dconnect-provider-icon-fg: var(--dconnect-foreground);
  }

  :host([theme="light"]),
  .dconnect-overlay[data-theme="light"] {
    ${DCONNECT_LIGHT_THEME_CSS}
  }

  @media (prefers-color-scheme: light) {
    :host(:not([theme="dark"])),
    .dconnect-overlay:not([data-theme="dark"]) {
      ${DCONNECT_LIGHT_THEME_CSS}
    }
  }

  /* Lightweight box-sizing reset (scoped) */
  :host, :host * {
    box-sizing: border-box;
  }

  .dconnect-overlay, .dconnect-overlay * {
    box-sizing: border-box;
  }
`;
