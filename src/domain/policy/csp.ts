/**
 * The Content-Security-Policy for an artifact document, derived from the same Limits the validator
 * uses. This is the enforcement half of the page contract.
 */

import type { Limits } from './contract.ts';

export interface CspOptions {
  readonly limits: Limits;
  /** Origins allowed to frame the document. Empty means `'none'`. */
  readonly frameAncestors?: readonly string[];
  /** A partner embed can run its own script without opening popups, forms, or downloads. */
  readonly readOnlyEmbed?: boolean;
  /**
   * The page declares `assets`: let it load what it uploaded from `/_blob/<id>` on this origin, as
   * images, media, fonts, stylesheets and scripts. `connect-src` stays `'none'` (the contract does not
   * move): a page that wants an asset's bytes asks the chrome (`assets.read`), it never fetches.
   */
  readonly assetsSelf?: boolean;
}

export function artifactCsp(options: CspOptions): string {
  const { limits } = options;
  const https = (hosts: readonly string[]) => hosts.map((h) => `https://${h}`).join(' ');
  const frameAncestors = options.frameAncestors?.length ? options.frameAncestors.join(' ') : "'none'";
  const self = options.assetsSelf ? " 'self'" : '';
  return [
    "default-src 'none'",
    // Every script on the page is the author's own; the boundary is the sandbox plus connect-src.
    `script-src 'unsafe-inline' 'unsafe-eval' ${https(limits.scriptHosts)}${self}`,
    `style-src 'unsafe-inline' ${https(limits.styleHosts)}${self}`,
    `font-src data: ${https(limits.fontHosts)}${self}`,
    `img-src data: blob:${self}`,
    `media-src data: blob:${self}`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors}`,
    options.readOnlyEmbed ? 'sandbox allow-scripts' : 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads',
  ].join('; ');
}

/** Error pages get nothing at all: no script, no frame, no navigation. */
export const ERROR_PAGE_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox";
